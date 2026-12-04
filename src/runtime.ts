import { existsSync } from "node:fs";
import { join } from "node:path";
import { ModuleManager } from "./server/modules.ts";
import { HttpHealthCheck } from "./updater/health.ts";
import { PidfileMirror, SystemdMirror, type MirrorProcess } from "./updater/process.ts";
import { StateStore } from "./updater/state.ts";
import { Updater } from "./updater/updater.ts";

export interface RuntimeOptions {
	/** dev: sandbox in .dev/ with a pid file. systemd: installed, MagicMirror² runs as a user service. */
	mode: "dev" | "systemd";
	root: string;
	mmDir: string;
	stateDir: string;
	mirrorUrl: string;
	nodeBin: string;
	/** Fail health checks when no display reports in (set when a kiosk display is configured). */
	requireDisplay: boolean;
	settleMs?: number;
	log?: (msg: string) => void;
}

export const MM_UNIT = "robinmirror-mm.service";

/** Wires the pieces together the same way for the CLI and the control panel. */
export function createRuntime(o: RuntimeOptions) {
	const dev = join(o.root, ".dev");
	const devMirror =
		o.mode === "dev" ? new PidfileMirror({ mmDir: o.mmDir, pidFile: join(dev, "mm.pid"), logFile: join(dev, "mm.log"), nodeBin: o.nodeBin }) : undefined;
	const mirror: MirrorProcess = devMirror ?? new SystemdMirror(MM_UNIT, true);
	const health = new HttpHealthCheck({
		url: o.mirrorUrl,
		mirror,
		logFile: o.mode === "dev" ? join(dev, "mm.log") : undefined,
		settleMs: o.settleMs ?? 5000,
		clientReportUrl: new URL("robinmirror/health", o.mirrorUrl).toString(),
		requireClient: o.requireDisplay,
		clientTimeoutMs: o.requireDisplay ? 60_000 : 20_000
	});
	const updateState = new StateStore(join(o.stateDir, "updates.json"));
	const updater = new Updater({
		mmDir: o.mmDir,
		stateDir: o.stateDir,
		store: updateState,
		mirror,
		health,
		nodeBin: o.nodeBin,
		// RobinMirror runs MagicMirror² server-only and shows it in a browser, so Electron isn't needed.
		coreNpmFlags: ["--omit=optional"],
		log: o.log
	});
	const modules = new ModuleManager({ mmDir: o.mmDir, stateDir: o.stateDir, nodeBin: o.nodeBin });
	const uiDir = join(o.root, "dist", "ui");
	return { devMirror, mirror, health, updateState, updater, modules, uiDir, uiBuilt: existsSync(uiDir) };
}
