import { existsSync } from "node:fs";
import { join } from "node:path";
import { HttpHealthCheck } from "../updater/health.ts";
import { PidfileMirror, SystemdMirror, type MirrorProcess } from "../updater/process.ts";
import { StateStore } from "../updater/state.ts";
import { Updater } from "../updater/updater.ts";
import { buildApp } from "./app.ts";
import { ModuleManager } from "./modules.ts";

export interface ServeOptions {
	root: string;
	mode: "dev" | "systemd";
	mmDir: string;
	stateDir: string;
	host: string;
	port: number;
	mirrorUrl: string;
	nodeBin: string;
}

export async function serve(o: ServeOptions) {
	const dev = join(o.root, ".dev");
	const logFile = o.mode === "dev" ? join(dev, "mm.log") : undefined;
	const mirror: MirrorProcess =
		o.mode === "dev"
			? new PidfileMirror({ mmDir: o.mmDir, pidFile: join(dev, "mm.pid"), logFile: join(dev, "mm.log"), nodeBin: o.nodeBin })
			: new SystemdMirror();
	const health = new HttpHealthCheck({
		url: o.mirrorUrl,
		mirror,
		logFile,
		settleMs: 5000,
		clientReportUrl: new URL("robinmirror/health", o.mirrorUrl).toString(),
		// On a real mirror the kiosk display always reloads; in dev a browser tab may not be open.
		requireClient: o.mode !== "dev",
		clientTimeoutMs: o.mode === "dev" ? 20_000 : 60_000
	});
	const updateState = new StateStore(join(o.stateDir, "updates.json"));
	const updater = new Updater({
		mmDir: o.mmDir,
		stateDir: o.stateDir,
		store: updateState,
		mirror,
		health,
		nodeBin: o.nodeBin,
		coreNpmFlags: o.mode === "dev" ? ["--omit=optional"] : []
	});
	const modules = new ModuleManager({ mmDir: o.mmDir, stateDir: o.stateDir, nodeBin: o.nodeBin });
	const uiDir = join(o.root, "dist", "ui");
	const app = await buildApp({ stateDir: o.stateDir, mmDir: o.mmDir, mirror, health, updater, updateState, modules, uiDir });
	if (o.mode === "dev" && mirror instanceof PidfileMirror && !(await mirror.isRunning())) await mirror.start();
	await app.listen({ host: o.host, port: o.port });
	console.log(`RobinMirror control panel: http://${o.host === "0.0.0.0" ? "localhost" : o.host}:${o.port}/`);
	if (!existsSync(uiDir)) console.log("(UI not built yet: run npm run build:ui)");
	return app;
}
