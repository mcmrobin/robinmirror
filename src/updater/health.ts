import { open, stat } from "node:fs/promises";
import type { MirrorProcess } from "./process.ts";

export interface HealthResult {
	ok: boolean;
	problems: string[];
}

export interface HealthCheck {
	/** Called just before the restart, so the check only looks at what happens after it. */
	mark(): Promise<void>;
	check(): Promise<HealthResult>;
}

export interface HttpHealthOptions {
	url: string;
	mirror: MirrorProcess;
	/** MagicMirror²'s log file, scanned for [ERROR] lines written after mark(). Optional. */
	logFile?: string;
	startTimeoutMs?: number;
	/** How long the mirror must stay up after it first answers. */
	settleMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Server-side health check: the page answers, the process stays up for a settle period,
 * and no errors appear in the log since the restart.
 */
export class HttpHealthCheck implements HealthCheck {
	readonly opts: Required<Omit<HttpHealthOptions, "logFile">> & { logFile?: string };
	private logOffset = 0;

	constructor(opts: HttpHealthOptions) {
		this.opts = { startTimeoutMs: 90_000, settleMs: 10_000, ...opts };
	}

	async mark() {
		if (!this.opts.logFile) return;
		try {
			this.logOffset = (await stat(this.opts.logFile)).size;
		} catch {
			this.logOffset = 0;
		}
	}

	private async answers(): Promise<boolean> {
		try {
			const res = await fetch(this.opts.url, { signal: AbortSignal.timeout(5000) });
			return res.ok;
		} catch {
			return false;
		}
	}

	private async newLogErrors(): Promise<string[]> {
		if (!this.opts.logFile) return [];
		const fh = await open(this.opts.logFile, "r").catch(() => undefined);
		if (!fh) return [];
		try {
			const { size } = await fh.stat();
			const len = Math.max(0, size - this.logOffset);
			const buf = Buffer.alloc(len);
			await fh.read(buf, 0, len, this.logOffset);
			return buf.toString("utf8").split("\n").filter((l) => /\[ERROR\]/.test(l)).slice(0, 10);
		} finally {
			await fh.close();
		}
	}

	async check(): Promise<HealthResult> {
		const problems: string[] = [];
		const deadline = Date.now() + this.opts.startTimeoutMs;
		let up = false;
		while (Date.now() < deadline) {
			if (await this.answers()) {
				up = true;
				break;
			}
			if (!(await this.opts.mirror.isRunning())) break;
			await sleep(1000);
		}
		if (!up) problems.push(`MagicMirror² did not answer at ${this.opts.url}`);
		else {
			await sleep(this.opts.settleMs);
			if (!(await this.opts.mirror.isRunning())) problems.push("MagicMirror² stopped after starting");
			else if (!(await this.answers())) problems.push("MagicMirror² stopped answering after starting");
		}
		problems.push(...(await this.newLogErrors()).map((l) => `log: ${l.trim()}`));
		return { ok: problems.length === 0, problems };
	}
}
