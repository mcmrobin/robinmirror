import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { run } from "./exec.ts";

/** Starts and stops MagicMirror². The updater only needs restart(). */
export interface MirrorProcess {
	restart(): Promise<void>;
	isRunning(): Promise<boolean>;
}

/** Production: MagicMirror² runs as a systemd unit. */
export class SystemdMirror implements MirrorProcess {
	readonly unit: string;
	readonly user: boolean;
	constructor(unit = "magicmirror.service", user = false) {
		this.unit = unit;
		this.user = user;
	}
	private ctl(...args: string[]) {
		return run("systemctl", [...(this.user ? ["--user"] : []), ...args], { allowFail: true });
	}
	async restart() {
		const r = await this.ctl("restart", this.unit);
		if (r.code !== 0) throw new Error(`systemctl restart ${this.unit} failed: ${r.stderr.trim()}`);
	}
	async isRunning() {
		return (await this.ctl("is-active", "--quiet", this.unit)).code === 0;
	}
}

/** Development: a detached `node serveronly` process tracked by a pid file. */
export class PidfileMirror implements MirrorProcess {
	readonly mmDir: string;
	readonly pidFile: string;
	readonly logFile: string;
	readonly nodeBin: string;
	constructor(opts: { mmDir: string; pidFile: string; logFile: string; nodeBin?: string }) {
		this.mmDir = opts.mmDir;
		this.pidFile = opts.pidFile;
		this.logFile = opts.logFile;
		this.nodeBin = opts.nodeBin ?? process.execPath;
	}

	private async pid(): Promise<number | undefined> {
		try {
			const pid = Number((await readFile(this.pidFile, "utf8")).trim());
			process.kill(pid, 0);
			return pid;
		} catch {
			return undefined;
		}
	}

	async isRunning() {
		return (await this.pid()) !== undefined;
	}

	async start() {
		if (await this.isRunning()) return;
		const out = openSync(this.logFile, "a");
		const child = spawn(this.nodeBin, ["./serveronly"], { cwd: this.mmDir, detached: true, stdio: ["ignore", out, out] });
		closeSync(out);
		child.unref();
		await writeFile(this.pidFile, String(child.pid));
	}

	async stop() {
		const pid = await this.pid();
		if (pid === undefined) return;
		process.kill(pid, "SIGTERM");
		for (let i = 0; i < 50; i++) {
			await new Promise((r) => setTimeout(r, 100));
			try {
				process.kill(pid, 0);
			} catch {
				break;
			}
			if (i === 49) process.kill(pid, "SIGKILL");
		}
		await rm(this.pidFile, { force: true });
	}

	async restart() {
		await this.stop();
		await this.start();
	}
}
