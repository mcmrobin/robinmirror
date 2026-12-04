import { existsSync } from "node:fs";
import { cp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { run } from "./exec.ts";
import * as git from "./git.ts";
import type { HealthCheck } from "./health.ts";
import type { MirrorProcess } from "./process.ts";
import type { HistoryEntry, StateStore } from "./state.ts";
import { discoverTargets, hasDependencies, isPlan, planTarget, type Plan, type Skip, type Target } from "./targets.ts";

export interface UpdaterOptions {
	mmDir: string;
	stateDir: string;
	store: StateStore;
	mirror: MirrorProcess;
	health: HealthCheck;
	/** Node binary that runs MagicMirror²; npm next to it is used for installs. */
	nodeBin?: string;
	coreNpmFlags?: string[];
	log?: (msg: string) => void;
}

export interface Outcome {
	target: string;
	result: HistoryEntry["result"] | "skipped" | "up-to-date";
	detail?: string;
}

export class Updater {
	readonly o: UpdaterOptions;
	readonly nodeBin: string;
	constructor(opts: UpdaterOptions) {
		this.o = opts;
		this.nodeBin = opts.nodeBin ?? process.execPath;
	}

	private log(msg: string) {
		(this.o.log ?? console.log)(msg);
	}

	private async nodeVersion(): Promise<string> {
		return (await run(this.nodeBin, ["--version"])).stdout.trim();
	}

	async targets(): Promise<Target[]> {
		return discoverTargets(this.o.mmDir, { coreNpmFlags: this.o.coreNpmFlags });
	}

	/** Look for updates without changing anything. */
	async check(only?: string[]): Promise<(Plan | Skip)[]> {
		const state = await this.o.store.load();
		const nodeVersion = await this.nodeVersion();
		const out: (Plan | Skip)[] = [];
		for (const t of await this.targets()) {
			if (only && !only.includes(t.id) && !only.includes(t.name)) continue;
			try {
				const p = await planTarget(t, { nodeVersion, bad: state.bad[t.id] ?? [], pinned: state.pinned.includes(t.id) });
				if (p) out.push(p);
			} catch (e) {
				out.push({ target: t, reason: `could not check: ${(e as Error).message}` });
			}
		}
		return out;
	}

	/** Check and apply every available update, one target at a time, rolling back any that fail. */
	async updateAll(only?: string[]): Promise<Outcome[]> {
		const outcomes: Outcome[] = [];
		for (const p of await this.check(only)) {
			if (!isPlan(p)) {
				outcomes.push({ target: p.target.id, result: "skipped", detail: p.reason });
				continue;
			}
			outcomes.push(await this.apply(p));
		}
		return outcomes;
	}

	private backupDir(t: Target) {
		return join(this.o.stateDir, "backup", t.id.replace(/[^\w.-]/g, "_"));
	}

	private async moveDir(from: string, to: string) {
		await mkdir(dirname(to), { recursive: true });
		await rm(to, { recursive: true, force: true });
		try {
			await rename(from, to);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
			await cp(from, to, { recursive: true, verbatimSymlinks: true });
			await rm(from, { recursive: true, force: true });
		}
	}

	private async install(t: Target) {
		if (!(await hasDependencies(t.dir))) return;
		const npm = join(dirname(this.nodeBin), "npm");
		const lock = existsSync(join(t.dir, "package-lock.json"));
		const args = [lock ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund", "--no-update-notifier", ...t.npmFlags];
		this.log(`  npm ${args.join(" ")}`);
		await run(existsSync(npm) ? npm : "npm", args, {
			cwd: t.dir,
			env: { PATH: `${dirname(this.nodeBin)}:${process.env.PATH}`, HUSKY: "0" }
		});
	}

	async apply(plan: Plan): Promise<Outcome> {
		const t = plan.target;
		const backup = this.backupDir(t);
		const nm = join(t.dir, "node_modules");
		const hadNodeModules = existsSync(nm);
		this.log(`Updating ${t.name} to ${plan.toLabel}`);

		const record = async (result: HistoryEntry["result"], detail?: string, markBad = false) => {
			const state = await this.o.store.load();
			state.history.push({ at: new Date().toISOString(), target: t.id, from: plan.from, to: plan.to, result, detail });
			if (markBad) state.bad[t.id] = [...new Set([...(state.bad[t.id] ?? []), plan.to])];
			await this.o.store.save(state);
		};

		// 1. Snapshot: the commit is in plan.from; set node_modules aside so rollback is instant.
		if (hadNodeModules) await this.moveDir(nm, join(backup, "node_modules"));

		let failure: string | undefined;
		try {
			// 2. Update code and dependencies.
			await git.moveTo(t.dir, plan.to);
			await this.install(t);
			// 3. Restart and check.
			await this.o.health.mark();
			await this.o.mirror.restart();
			const h = await this.o.health.check();
			if (!h.ok) failure = h.problems.join("; ");
		} catch (e) {
			failure = (e as Error).message;
		}

		if (!failure) {
			await rm(backup, { recursive: true, force: true });
			await record("updated", plan.changes.slice(0, 5).join(" | "));
			this.log(`  ok`);
			return { target: t.id, result: "updated", detail: plan.toLabel };
		}

		// 4. Roll back.
		this.log(`  failed: ${failure}`);
		this.log(`  rolling back ${t.name}`);
		try {
			await git.moveTo(t.dir, plan.from);
			await rm(nm, { recursive: true, force: true });
			if (hadNodeModules) await this.moveDir(join(backup, "node_modules"), nm);
			await rm(backup, { recursive: true, force: true });
			await this.o.health.mark();
			await this.o.mirror.restart();
			const h = await this.o.health.check();
			if (!h.ok) throw new Error(`still unhealthy after rollback: ${h.problems.join("; ")}`);
		} catch (e) {
			const detail = `${failure}. Rollback problem: ${(e as Error).message}`;
			await record("failed", detail, true);
			return { target: t.id, result: "failed", detail };
		}
		await record("rolled-back", failure, true);
		return { target: t.id, result: "rolled-back", detail: failure };
	}
}
