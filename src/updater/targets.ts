import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import semver from "semver";
import * as git from "./git.ts";

/** Something the updater can move forward: MagicMirror² core or one module. */
export interface Target {
	id: string;
	name: string;
	dir: string;
	kind: "core" | "module";
	/** Extra npm flags for this target (e.g. --omit=optional for a headless core). */
	npmFlags: string[];
}

export interface Plan {
	target: Target;
	from: string;
	to: string;
	/** Human label for the new version: a tag for core, a short commit for modules. */
	toLabel: string;
	changes: string[];
}

export interface Skip {
	target: Target;
	reason: string;
}

export interface PlanOptions {
	/** Node version that runs MagicMirror², checked against core's engines field. */
	nodeVersion: string;
	bad: string[];
	pinned: boolean;
}

export async function discoverTargets(mmDir: string, opts: { coreNpmFlags?: string[] } = {}): Promise<Target[]> {
	const targets: Target[] = [
		{ id: "core", name: "MagicMirror²", dir: mmDir, kind: "core", npmFlags: opts.coreNpmFlags ?? [] }
	];
	const modulesDir = join(mmDir, "modules");
	const entries = existsSync(modulesDir) ? await readdir(modulesDir, { withFileTypes: true }) : [];
	for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!e.isDirectory() || e.name.startsWith(".")) continue;
		const dir = join(modulesDir, e.name);
		if (!existsSync(join(dir, ".git"))) continue;
		targets.push({ id: `module:${e.name}`, name: e.name, dir, kind: "module", npmFlags: [] });
	}
	return targets;
}

const stableTag = (t: string) => /^v\d+\.\d+\.\d+$/.test(t);

export async function planTarget(target: Target, opts: PlanOptions): Promise<Plan | Skip | undefined> {
	if (opts.pinned) return { target, reason: "pinned" };
	if (await git.isDirty(target.dir)) return { target, reason: "has local edits; not updating so they aren't lost" };
	const from = await git.head(target.dir);

	if (target.kind === "core") {
		const current = await git.currentTag(target.dir);
		if (!current || !semver.valid(current)) return { target, reason: "not on a release tag" };
		const newer = (await git.remoteTags(target.dir))
			.filter(stableTag)
			.filter((t) => semver.gt(t, current))
			.sort(semver.rcompare);
		for (const tag of newer) {
			const to = await git.fetchRef(target.dir, `refs/tags/${tag}`);
			if (opts.bad.includes(to)) continue;
			const pkg = await git.showFile(target.dir, to, "package.json");
			const range: string | undefined = pkg ? JSON.parse(pkg).engines?.node : undefined;
			if (range && !semver.satisfies(opts.nodeVersion, range)) {
				return { target, reason: `${tag} needs Node ${range}, this device has ${opts.nodeVersion}` };
			}
			return { target, from, to, toLabel: tag, changes: [`${current} → ${tag}`] };
		}
		return undefined;
	}

	const branch = await git.trackedBranch(target.dir);
	const to = await git.fetchRef(target.dir, branch);
	if (to === from || opts.bad.includes(to)) return undefined;
	if (!(await git.isAncestor(target.dir, from, to))) {
		return { target, reason: `local history differs from origin/${branch}; update it by hand` };
	}
	return { target, from, to, toLabel: to.slice(0, 7), changes: await git.logSubjects(target.dir, from, to) };
}

export function isPlan(p: Plan | Skip | undefined): p is Plan {
	return !!p && "to" in p;
}

export async function hasDependencies(dir: string): Promise<boolean> {
	try {
		const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
		return Object.keys(pkg.dependencies ?? {}).length > 0;
	} catch {
		return false;
	}
}
