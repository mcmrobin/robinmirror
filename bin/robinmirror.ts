#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createRuntime } from "../src/runtime.ts";
import { isPlan } from "../src/updater/targets.ts";
import { serve } from "../src/server/main.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEV = join(ROOT, ".dev");

const usage = `Usage: robinmirror <command> [options]

Commands:
  serve [--host H] [--port P]   Start the control panel (default localhost:8090)
  update check            List available updates for MagicMirror² core and modules
  update run [--only X]   Apply updates, health-check each one, roll back failures
  config adopt            Take over an existing config.js: move personal values into the encrypted
                          store and add RobinMirror's display health check (used by the installer)
  history                 Show recent update results
  pin <target>            Never auto-update a target (e.g. core, MMM-Foo)
  unpin <target>
  mirror start|stop|restart|status   (dev mode) run MagicMirror² in the background

Options:
  --mode dev|systemd      dev (default when .dev/ exists) uses a pid file; systemd manages robinmirror-mm.service
  --require-display       Fail health checks if no display reports in (use with a kiosk display)
  --mm-dir <path>         MagicMirror² folder
  --state-dir <path>      Where RobinMirror keeps update state and backups
  --url <url>             Page used for the health check (default http://localhost:8080/)
  --settle <seconds>      How long the mirror must stay healthy after a restart (default 10)
`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		mode: { type: "string" },
		"mm-dir": { type: "string" },
		"state-dir": { type: "string" },
		url: { type: "string", default: "http://localhost:8080/" },
		settle: { type: "string", default: "10" },
		only: { type: "string", multiple: true },
		host: { type: "string", default: "localhost" },
		port: { type: "string", default: "8090" },
		"require-display": { type: "boolean" },
		help: { type: "boolean", short: "h" }
	}
});

const mode = (values.mode ?? (existsSync(DEV) ? "dev" : "systemd")) as "dev" | "systemd";
const mmDir = resolve(values["mm-dir"] ?? (mode === "dev" ? join(DEV, "MagicMirror") : "/opt/robinmirror/MagicMirror"));
const stateDir = resolve(values["state-dir"] ?? (mode === "dev" ? join(DEV, "state") : "/var/lib/robinmirror"));
const nodeBin = mode === "dev" && existsSync(join(DEV, "node/bin/node")) ? join(DEV, "node/bin/node") : process.execPath;
const runtimeOptions = {
	mode,
	root: ROOT,
	mmDir,
	stateDir,
	mirrorUrl: values.url!,
	nodeBin,
	requireDisplay: values["require-display"] ?? false,
	settleMs: Number(values.settle) * 1000
};
const { devMirror, updater, updateState: store } = createRuntime(runtimeOptions);

const [cmd, sub, arg] = positionals;

async function main(): Promise<number> {
	if (values.help || !cmd) {
		console.log(usage);
		return cmd ? 0 : 1;
	}
	switch (cmd) {
		case "serve": {
			await serve({ ...runtimeOptions, settleMs: 5000, host: values.host!, port: Number(values.port) });
			return new Promise<number>(() => {});
		}
		case "update": {
			if (sub === "check") {
				const plans = await updater.check(values.only);
				if (plans.length === 0) console.log("Everything is up to date.");
				for (const p of plans) {
					if (isPlan(p)) {
						console.log(`${p.target.name}: update available → ${p.toLabel}`);
						for (const c of p.changes.slice(0, 5)) console.log(`    ${c}`);
					} else console.log(`${p.target.name}: skipped (${p.reason})`);
				}
				return 0;
			}
			if (sub === "run") {
				const outcomes = await updater.updateAll(values.only);
				if (outcomes.length === 0) console.log("Everything is up to date.");
				for (const o of outcomes) console.log(`${o.target}: ${o.result}${o.detail ? ` (${o.detail})` : ""}`);
				return outcomes.some((o) => o.result === "failed") ? 2 : 0;
			}
			break;
		}
		case "config": {
			if (sub !== "adopt") break;
			const { ConfigService } = await import("../src/server/config-service.ts");
			const cfg = await new ConfigService({ stateDir, mmDir }).adopt();
			console.log(`Adopted config with ${cfg.modules.length} modules.`);
			return 0;
		}
		case "history": {
			const s = await store.load();
			for (const h of s.history.slice(-20)) {
				console.log(`${h.at}  ${h.target}  ${h.result}  ${h.from.slice(0, 7)} → ${h.to.slice(0, 7)}${h.detail ? `  ${h.detail}` : ""}`);
			}
			return 0;
		}
		case "pin":
		case "unpin": {
			if (!sub) break;
			const id = sub === "core" || sub.startsWith("module:") ? sub : `module:${sub}`;
			const s = await store.load();
			s.pinned = cmd === "pin" ? [...new Set([...s.pinned, id])] : s.pinned.filter((p) => p !== id);
			await store.save(s);
			console.log(`${cmd === "pin" ? "Pinned" : "Unpinned"} ${id}`);
			return 0;
		}
		case "mirror": {
			if (!devMirror) {
				console.error("Use systemctl to control MagicMirror² outside dev mode.");
				return 1;
			}
			if (sub === "start") await devMirror.start();
			else if (sub === "stop") await devMirror.stop();
			else if (sub === "restart") await devMirror.restart();
			else if (sub !== "status") break;
			console.log((await devMirror.isRunning()) ? "running" : "stopped");
			return 0;
		}
	}
	console.error(usage);
	return 1;
}

main().then(
	(code) => process.exit(code),
	(e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	}
);
