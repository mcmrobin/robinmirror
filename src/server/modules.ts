import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { run } from "../updater/exec.ts";

export interface InstalledModule {
	name: string;
	source: "default" | "third-party";
	url?: string;
	commit?: string;
	description?: string;
}

export interface CatalogEntry {
	id: string;
	name: string;
	url: string;
	description: string;
	category?: string;
	maintainer?: string;
	stars?: number;
	lastCommit?: string;
	isArchived?: boolean;
	license?: string;
}

const CATALOG_URL = "https://modules.magicmirror.builders/data/modules.json";
const CATALOG_TTL_MS = 24 * 3600_000;
const SAFE_NAME = /^[A-Za-z0-9][\w.-]*$/;

export class ModuleManager {
	readonly mmDir: string;
	readonly stateDir: string;
	readonly nodeBin: string;
	constructor(opts: { mmDir: string; stateDir: string; nodeBin?: string }) {
		this.mmDir = opts.mmDir;
		this.stateDir = opts.stateDir;
		this.nodeBin = opts.nodeBin ?? process.execPath;
	}

	private get defaultDir() {
		const d = join(this.mmDir, "defaultmodules");
		return existsSync(d) ? d : join(this.mmDir, "modules", "default");
	}

	async installed(): Promise<InstalledModule[]> {
		const out: InstalledModule[] = [];
		for (const e of await readdir(this.defaultDir, { withFileTypes: true }).catch(() => [])) {
			if (e.isDirectory() && SAFE_NAME.test(e.name)) out.push({ name: e.name, source: "default" });
		}
		const modsDir = join(this.mmDir, "modules");
		for (const e of await readdir(modsDir, { withFileTypes: true }).catch(() => [])) {
			if (!(e.isDirectory() || e.isSymbolicLink()) || !SAFE_NAME.test(e.name) || e.name === "default" || e.name === "MMM-RobinMirror") continue;
			const dir = join(modsDir, e.name);
			const m: InstalledModule = { name: e.name, source: "third-party" };
			if (existsSync(join(dir, ".git"))) {
				m.url = (await run("git", ["remote", "get-url", "origin"], { cwd: dir, allowFail: true })).stdout.trim() || undefined;
				m.commit = (await run("git", ["rev-parse", "--short", "HEAD"], { cwd: dir, allowFail: true })).stdout.trim() || undefined;
			}
			try {
				m.description = JSON.parse(await readFile(join(dir, "package.json"), "utf8")).description;
			} catch {}
			out.push(m);
		}
		return out.sort((a, b) => (a.source === b.source ? a.name.localeCompare(b.name) : a.source === "default" ? -1 : 1));
	}

	moduleDir(name: string): string | undefined {
		if (!SAFE_NAME.test(name)) return undefined;
		for (const d of [join(this.defaultDir, name), join(this.mmDir, "modules", name)]) if (existsSync(d)) return d;
		return undefined;
	}

	/**
	 * Read a module's `defaults` by evaluating its front-end file with stubbed MagicMirror² globals.
	 * Used to build a settings form for modules that have no curated schema. The module code runs in a
	 * separate Node process with the permission model on and no file, network or child-process access.
	 */
	async defaults(name: string): Promise<Record<string, unknown> | undefined> {
		const dir = this.moduleDir(name);
		if (!dir) return undefined;
		const file = join(dir, `${name}.js`);
		if (!existsSync(file)) return undefined;
		const source = await readFile(file, "utf8");
		const r = await runWithInput(this.nodeBin, ["--permission", "-e", EXTRACT_DEFAULTS], source, 5000);
		if (r.code !== 0) return undefined;
		try {
			const parsed = JSON.parse(r.stdout);
			return parsed && typeof parsed === "object" ? parsed : undefined;
		} catch {
			return undefined;
		}
	}

	async catalog(): Promise<CatalogEntry[]> {
		const cache = join(this.stateDir, "cache", "modules.json");
		const fresh = await stat(cache).then((s) => Date.now() - s.mtimeMs < CATALOG_TTL_MS).catch(() => false);
		let data: { modules: CatalogEntry[] } | undefined;
		if (!fresh) {
			try {
				const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(20_000) });
				if (res.ok) {
					data = (await res.json()) as { modules: CatalogEntry[] };
					await mkdir(dirname(cache), { recursive: true });
					await writeFile(cache, JSON.stringify(data));
				}
			} catch {}
		}
		if (!data) data = JSON.parse(await readFile(cache, "utf8"));
		return data!.modules.map(({ id, name, url, description, category, maintainer, stars, lastCommit, isArchived, license }) => ({
			id, name, url, description, category, maintainer, stars, lastCommit, isArchived, license
		}));
	}

	/** Clone a module from a public git URL into modules/ and install its dependencies. */
	async install(url: string): Promise<InstalledModule> {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new Error("That isn't a valid URL");
		}
		if (parsed.protocol !== "https:") throw new Error("Only https:// git URLs are supported");
		const name = parsed.pathname.split("/").filter(Boolean).pop()?.replace(/\.git$/, "");
		if (!name || !SAFE_NAME.test(name)) throw new Error("Could not work out the module name from the URL");
		const dir = join(this.mmDir, "modules", name);
		if (existsSync(dir)) throw new Error(`${name} is already installed`);
		await run("git", ["clone", "--quiet", parsed.toString(), dir], { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 5 * 60_000 });
		try {
			const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8").catch(() => "{}"));
			if (Object.keys(pkg.dependencies ?? {}).length) {
				const npm = join(dirname(this.nodeBin), "npm");
				const lock = existsSync(join(dir, "package-lock.json"));
				await run(existsSync(npm) ? npm : "npm", [lock ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund"], {
					cwd: dir,
					env: { PATH: `${dirname(this.nodeBin)}:${process.env.PATH}` }
				});
			}
		} catch (e) {
			await rm(dir, { recursive: true, force: true });
			throw e;
		}
		return (await this.installed()).find((m) => m.name === name)!;
	}

	async remove(name: string) {
		if (!SAFE_NAME.test(name) || name === "MMM-RobinMirror") throw new Error("This module can't be removed");
		const dir = join(this.mmDir, "modules", name);
		if (!existsSync(dir)) throw new Error(`${name} is not an installed third-party module`);
		await rm(dir, { recursive: true, force: true });
	}
}

/** Runs in the sandboxed child: reads module source on stdin, prints its defaults as JSON. */
const EXTRACT_DEFAULTS = `
const vm = require("node:vm");
let src = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (src += d));
process.stdin.on("end", () => {
	let captured;
	const noop = () => {};
	const anything = new Proxy(function () {}, { get: () => anything, apply: () => anything, construct: () => anything });
	const sandbox = {
		Module: { register: (_n, def) => { captured = def && def.defaults; } },
		Log: { log: noop, info: noop, warn: noop, error: noop, debug: noop },
		config: { language: "en", locale: "en-US", units: "metric", timeFormat: 24 },
		moment: anything, window: {}, document: anything
	};
	try { vm.runInNewContext(src, sandbox, { timeout: 500 }); } catch {}
	process.stdout.write(JSON.stringify(captured ?? null, (_k, v) => (typeof v === "function" ? undefined : v)));
});
`;

function runWithInput(cmd: string, args: string[], input: string, timeoutMs: number): Promise<{ code: number; stdout: string }> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"], timeout: timeoutMs, env: {} });
		let stdout = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.on("error", () => resolve({ code: -1, stdout: "" }));
		child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
		child.stdin.end(input);
	});
}
