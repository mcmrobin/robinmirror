import { run } from "./exec.ts";

const git = (cwd: string, ...args: string[]) => run("git", ["-c", "advice.detachedHead=false", ...args], { cwd });

export async function head(cwd: string): Promise<string> {
	return (await git(cwd, "rev-parse", "HEAD")).stdout.trim();
}

export async function isRepo(cwd: string): Promise<boolean> {
	const r = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd, allowFail: true });
	return r.code === 0 && r.stdout.trim() === "true";
}

/** True when tracked files have local edits (untracked files are ignored). */
export async function isDirty(cwd: string): Promise<boolean> {
	const r = await git(cwd, "status", "--porcelain", "--untracked-files=no");
	return r.stdout.trim().length > 0;
}

/** Exact tag at HEAD, or undefined. */
export async function currentTag(cwd: string): Promise<string | undefined> {
	const r = await run("git", ["describe", "--tags", "--exact-match", "HEAD"], { cwd, allowFail: true });
	return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Tag names on the remote, e.g. ["v2.37.0", "v2.38.0"]. */
export async function remoteTags(cwd: string, remote = "origin"): Promise<string[]> {
	const r = await git(cwd, "ls-remote", "--tags", "--refs", remote);
	return r.stdout
		.split("\n")
		.map((l) => l.split("\t")[1])
		.filter(Boolean)
		.map((ref) => ref.replace(/^refs\/tags\//, ""));
}

/** The branch HEAD tracks, falling back to the remote's default branch. */
export async function trackedBranch(cwd: string, remote = "origin"): Promise<string> {
	const sym = await run("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd, allowFail: true });
	if (sym.code === 0 && sym.stdout.trim()) return sym.stdout.trim();
	const r = await git(cwd, "ls-remote", "--symref", remote, "HEAD");
	const m = r.stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m);
	if (!m) throw new Error(`Cannot determine the default branch of ${remote} in ${cwd}`);
	return m[1];
}

/** Fetch a branch or tag and return the commit it points to. */
export async function fetchRef(cwd: string, ref: string, remote = "origin"): Promise<string> {
	const shallow = (await git(cwd, "rev-parse", "--is-shallow-repository")).stdout.trim() === "true";
	const args = ["fetch", "--quiet", "--no-tags", remote, ref];
	if (shallow) args.splice(1, 0, "--depth", "1");
	await git(cwd, ...args);
	return (await git(cwd, "rev-parse", "FETCH_HEAD^{commit}")).stdout.trim();
}

/** True when `ancestor` is an ancestor of `descendant` (both must be present locally). */
export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
	const r = await run("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, allowFail: true });
	return r.code === 0;
}

export async function showFile(cwd: string, commit: string, path: string): Promise<string | undefined> {
	const r = await run("git", ["show", `${commit}:${path}`], { cwd, allowFail: true });
	return r.code === 0 ? r.stdout : undefined;
}

/** Move the work tree to a commit. Keeps the current branch if there is one (fast-forward or reset). */
export async function moveTo(cwd: string, commit: string): Promise<void> {
	const sym = await run("git", ["symbolic-ref", "-q", "HEAD"], { cwd, allowFail: true });
	if (sym.code === 0) await git(cwd, "reset", "--hard", "--quiet", commit);
	else await git(cwd, "checkout", "--quiet", "--detach", commit);
}

export async function logSubjects(cwd: string, from: string, to: string, max = 20): Promise<string[]> {
	const r = await run("git", ["log", "--format=%s", `-${max}`, `${from}..${to}`], { cwd, allowFail: true });
	return r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}
