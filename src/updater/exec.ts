import { spawn } from "node:child_process";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export class CommandError extends Error {
	readonly result: RunResult;
	constructor(cmd: string, result: RunResult) {
		super(`${cmd} failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
		this.result = result;
	}
}

/** Run a command without a shell. Rejects on non-zero exit unless allowFail is set. */
export function run(
	cmd: string,
	args: string[],
	opts: { cwd?: string; env?: NodeJS.ProcessEnv; allowFail?: boolean; timeoutMs?: number } = {}
): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			cwd: opts.cwd,
			env: { ...process.env, ...opts.env },
			stdio: ["ignore", "pipe", "pipe"],
			timeout: opts.timeoutMs ?? 15 * 60_000
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", reject);
		child.on("close", (code) => {
			const result = { code: code ?? -1, stdout, stderr };
			if (result.code !== 0 && !opts.allowFail) reject(new CommandError(`${cmd} ${args.join(" ")}`, result));
			else resolve(result);
		});
	});
}
