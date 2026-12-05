import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { run } from "../updater/exec.ts";
import { HEALTH_MODULE, parseConfigJs, type MirrorConfig } from "./mirror-config.ts";

/**
 * Brings an existing MagicMirror² setup over to this mirror: the layout and settings, custom.css,
 * and the third-party modules the layout uses, at the same version and with the same local files
 * (sign-in files such as MMM-GoogleCalendar's token.json included).
 *
 * The source is a folder on this device or on another device reached over SSH with the key of
 * the account RobinMirror runs as. Everything copied stays on this device: personal values in the
 * config go into the encrypted store, and module files are written readable only by this account.
 */

export type ImportSource = { kind: "local"; dir?: string } | { kind: "ssh"; host: string; dir?: string };

export interface SourceModule {
	name: string;
	url?: string;
	branch?: string;
	commit?: string;
	/** Tracked files changed on the source. */
	changed: number;
	/** Files on the source that aren't in the module's git repository (not counting node_modules). */
	localFiles: string[];
	/** The layout refers to it. Modules that are only installed aren't brought over by default. */
	used: boolean;
}

export interface SourceInventory {
	dir: string;
	version?: string;
	modules: SourceModule[];
	hasCustomCss: boolean;
	/** Paths in modules/ of Google "Desktop app" client files that RobinMirror can reuse. */
	googleClientFiles: string[];
}

export interface ImportPreview {
	id: string;
	source: string;
	dir: string;
	version?: string;
	layout: { module: string; position?: string; header?: string }[];
	settings: string[];
	modules: SourceModule[];
	hasCustomCss: boolean;
	googleClient: boolean;
	/** How many entries in config.env would move into the encrypted store. */
	envValues: number;
	problems: string[];
}

interface Pending {
	source: ImportSource;
	inventory: SourceInventory;
	configJs: string;
	configEnv?: string;
	customCss?: string;
	expires: number;
}

/** Settings that describe the machine rather than the display; this mirror keeps its own. */
export const MACHINE_SETTINGS = ["address", "port", "basePath", "ipWhitelist", "useHttps", "httpsPrivateKey", "httpsCertificate", "electronOptions", "electronSwitches"];

const SAFE_NAME = /^[A-Za-z0-9][\w.-]*$/;
const HOST = /^(?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9_][\w.-]*$/;
const DIR = /^(?:~\/|\/)?[\w ./+@-]*$/;

/** Runs on the source device (as `node -`). Finds the MagicMirror² folder and describes it as JSON. */
const INVENTORY = String.raw`
const fs = require("fs"), path = require("path"), os = require("os"), cp = require("child_process");
const git = (dir, args) => { try { return cp.execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return undefined; } };
const isMM = (d) => { try { return JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")).name === "magicmirror" && fs.existsSync(path.join(d, "config", "config.js")); } catch { return false; } };
let dir = process.argv[2] || "";
if (dir.startsWith("~/")) dir = path.join(os.homedir(), dir.slice(2));
if (!dir) {
	const seen = new Set(); const found = [];
	const look = (d, depth) => {
		if (seen.has(d) || depth < 0) return; seen.add(d);
		if (isMM(d)) { found.push(d); return; }
		let entries = []; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
		for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") look(path.join(d, e.name), depth - 1);
	};
	for (const d of ["/opt/robinmirror/MagicMirror", "/opt/MagicMirror", "/opt/magic_mirror"]) look(d, 0);
	look(os.homedir(), 3);
	if (!found.length) { console.log(JSON.stringify({ error: "No MagicMirror² folder found in the home folder. Enter its path." })); process.exit(0); }
	dir = found[0];
}
if (!isMM(dir)) { console.log(JSON.stringify({ error: dir + " isn't a MagicMirror² folder (it needs package.json and config/config.js)." })); process.exit(0); }
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return undefined; } };
const configJs = read("config/config.js");
const modulesDir = path.join(dir, "modules");
const modules = [];
const googleClientFiles = [];
for (const e of fs.readdirSync(modulesDir, { withFileTypes: true })) {
	if (!e.isDirectory() || e.name === "default" || e.name.startsWith(".") || e.name === "MMM-RobinMirror") continue;
	const d = path.join(modulesDir, e.name);
	const m = { name: e.name, changed: 0, localFiles: [], used: new RegExp("[\"'/]" + e.name.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&") + "[\"'/]").test(configJs) };
	if (fs.existsSync(path.join(d, ".git"))) {
		m.url = git(d, ["remote", "get-url", "origin"]);
		m.branch = git(d, ["rev-parse", "--abbrev-ref", "HEAD"]);
		m.commit = git(d, ["rev-parse", "HEAD"]);
		const st = (git(d, ["status", "--porcelain", "--ignored", "--untracked-files=all"]) || "").split("\n").filter(Boolean);
		for (const l of st) {
			const f = l.slice(3);
			if (f.startsWith("node_modules/") || f === "node_modules") continue;
			if (l.startsWith("??") || l.startsWith("!!")) m.localFiles.push(f); else m.changed++;
		}
	}
	for (const f of ["credentials.json", "client_secret.json"]) {
		try { const c = JSON.parse(fs.readFileSync(path.join(d, f), "utf8")); if (c.installed && c.installed.client_id && c.installed.client_secret) googleClientFiles.push(e.name + "/" + f); } catch {}
	}
	modules.push(m);
}
let version; try { version = JSON.parse(read("package.json")).version; } catch {}
console.log(JSON.stringify({ inventory: { dir, version, modules, hasCustomCss: read("config/custom.css") !== undefined, googleClientFiles }, configJs, configEnv: read("config/config.env"), customCss: read("config/custom.css") }));
`;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function describeSource(s: ImportSource) {
	return s.kind === "ssh" ? `${s.host}${s.dir ? `:${s.dir}` : ""}` : s.dir ? s.dir : "this device";
}

function validateSource(s: ImportSource) {
	if (s.kind === "ssh" && !HOST.test(s.host)) throw new Error("Enter the other device as a name or user@name, e.g. pi@raspberrypi.local");
	if (s.dir && !DIR.test(s.dir)) throw new Error("That folder path has characters RobinMirror doesn't accept");
}

/** Run a shell command on the source device: here directly, or over SSH without any prompts. */
function onSource(s: ImportSource, script: string, input?: string, stdoutTo?: NodeJS.WritableStream): Promise<{ code: number; stdout: string; stderr: string }> {
	const [cmd, args] =
		s.kind === "ssh"
			? ["ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=accept-new", s.host, script]]
			: ["sh", ["-c", script]];
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 15 * 60_000 });
		let stdout = "";
		let stderr = "";
		if (stdoutTo) child.stdout.pipe(stdoutTo);
		else child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
		child.stdin.end(input ?? "");
	});
}

function sshProblem(s: ImportSource, stderr: string): string {
	if (s.kind !== "ssh") return stderr.trim() || "The command failed";
	if (/Permission denied/i.test(stderr))
		return `${s.host} didn't accept this device's SSH key. Run ssh-copy-id ${s.host} once from the account RobinMirror runs as.`;
	if (/Could not resolve|Name or service not known|timed out|No route/i.test(stderr)) return `Couldn't reach ${s.host}. Check the name and that it's on the network.`;
	if (/Host key verification failed/i.test(stderr)) return `${s.host}'s identity changed since this device last connected, so RobinMirror stopped.`;
	return stderr.trim().split("\n").pop() || `Couldn't connect to ${s.host}`;
}

export class Importer {
	private pending = new Map<string, Pending>();
	readonly mmDir: string;
	readonly nodeBin: string;
	constructor(opts: { mmDir: string; nodeBin?: string }) {
		this.mmDir = opts.mmDir;
		this.nodeBin = opts.nodeBin ?? process.execPath;
	}

	/** Look at the source and describe what would be brought over. Nothing is changed yet. */
	async preview(source: ImportSource): Promise<ImportPreview> {
		validateSource(source);
		const nodeCmd =
			source.kind === "local"
				? shq(this.nodeBin)
				: // A login shell doesn't always put Node on PATH (nvm, /usr/local), so look in the usual places too.
					`PATH="$PATH:/usr/local/bin:/opt/robinmirror/node/bin"; [ -s "$HOME/.nvm/nvm.sh" ] && ! command -v node >/dev/null && . "$HOME/.nvm/nvm.sh"; node`;
		const r = await onSource(source, `${nodeCmd} - ${shq(source.dir ?? "")}`, INVENTORY);
		if (r.code !== 0) {
			if (/node: (command )?not found/.test(r.stderr)) throw new Error("Node.js wasn't found on that device, so it doesn't look like a MagicMirror².");
			throw new Error(sshProblem(source, r.stderr));
		}
		const out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as {
			error?: string;
			inventory: SourceInventory;
			configJs: string;
			configEnv?: string;
			customCss?: string;
		};
		if (out.error) throw new Error(out.error);
		const problems: string[] = [];
		let cfg: MirrorConfig | undefined;
		try {
			cfg = parseConfigJs(out.configJs);
		} catch (e) {
			problems.push((e as Error).message);
		}
		const inv = out.inventory;
		inv.modules = inv.modules.filter((m) => SAFE_NAME.test(m.name));
		for (const m of inv.modules) {
			if (m.used && !m.url) problems.push(`${m.name} isn't a git checkout, so it will be copied as-is and can't be updated automatically.`);
			else if (m.used && !/^https:\/\//.test(m.url ?? "")) problems.push(`${m.name} comes from ${m.url}, which isn't an https link; it will be copied as-is.`);
		}
		const id = randomBytes(12).toString("hex");
		for (const [k, p] of this.pending) if (p.expires < Date.now()) this.pending.delete(k);
		this.pending.set(id, { source, inventory: inv, configJs: out.configJs, configEnv: out.configEnv, customCss: out.customCss, expires: Date.now() + 30 * 60_000 });
		return {
			id,
			source: describeSource(source),
			dir: inv.dir,
			version: inv.version,
			layout: (cfg?.modules ?? []).map((m) => ({ module: m.module, position: m.position, header: m.header })),
			settings: Object.keys(cfg?.settings ?? {}).filter((k) => !MACHINE_SETTINGS.includes(k)),
			modules: inv.modules,
			hasCustomCss: inv.hasCustomCss,
			googleClient: inv.googleClientFiles.length > 0,
			envValues: out.configEnv ? Object.keys(parseEnvLoose(out.configEnv)).length : 0,
			problems
		};
	}

	take(id: string): Pending {
		const p = this.pending.get(id);
		if (!p || p.expires < Date.now()) throw new Error("That look at the other mirror has expired. Look again.");
		return p;
	}

	forget(id: string) {
		this.pending.delete(id);
	}

	/** The source's config, with this mirror's machine settings kept. */
	buildConfig(p: Pending, current: MirrorConfig): MirrorConfig {
		let text = p.configJs;
		// RobinMirror only fills in ${SECRET_*} placeholders, so rename the source's other config.env names.
		for (const k of Object.keys(p.configEnv ? parseEnvLoose(p.configEnv) : {})) {
			if (!k.startsWith("SECRET_")) text = text.split(`\${${k}}`).join(`\${${secretName(k)}}`);
		}
		const src = parseConfigJs(text);
		const settings = { ...src.settings };
		for (const k of MACHINE_SETTINGS) {
			if (k in current.settings) settings[k] = current.settings[k];
			else delete settings[k];
		}
		return { version: 1, settings, modules: src.modules.filter((m) => m.module !== HEALTH_MODULE) };
	}

	/** The source's config.env values, under the names buildConfig uses for them. */
	envValues(p: Pending): Record<string, string> {
		const env = p.configEnv ? parseEnvLoose(p.configEnv) : {};
		return Object.fromEntries(Object.entries(env).map(([k, v]) => [secretName(k), v]));
	}

	/**
	 * Copy one module from the source: clone its repository at the same commit, then lay the source's
	 * files over it (local changes and sign-in files included), install its dependencies, and swap it in.
	 * The module's previous copy here, if any, is put back if anything fails.
	 */
	async copyModule(p: Pending, name: string, log: (s: string) => void = () => {}): Promise<{ notes: string[] }> {
		const m = p.inventory.modules.find((x) => x.name === name);
		if (!m || !SAFE_NAME.test(name)) throw new Error(`${name} isn't on the other mirror`);
		return this.installModule(name, m, (dir) => this.copyFiles(p, name, dir), m.localFiles, log);
	}

	/**
	 * Install a module: clone its repository at a commit (when it has an https remote), lay files over
	 * it with `overlay` (local changes, sign-in files), install its dependencies, and swap it in.
	 * The module's previous copy here, if any, stays in place if anything fails.
	 */
	async installModule(
		name: string,
		spec: { url?: string; branch?: string; commit?: string },
		overlay: (dir: string) => Promise<void>,
		privateFiles: string[],
		log: (s: string) => void = () => {}
	): Promise<{ notes: string[] }> {
		if (!SAFE_NAME.test(name) || name === HEALTH_MODULE) throw new Error(`${name} can't be installed this way`);
		const modules = join(this.mmDir, "modules");
		const target = join(modules, name);
		const staging = join(modules, `.import-${name}`);
		const notes: string[] = [];
		await mkdir(modules, { recursive: true });
		await rm(staging, { recursive: true, force: true });
		try {
			if (spec.url && /^https:\/\//.test(spec.url) && spec.commit) {
				log(`${name}: getting ${spec.url}`);
				await run("git", ["clone", "--quiet", spec.url, staging], { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 5 * 60_000 });
				const ok = await run("git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", spec.commit], { cwd: staging, allowFail: true });
				if (ok.code !== 0) notes.push(`${name}: the exact version isn't published any more, so the latest version was used.`);
				else if (spec.branch && spec.branch !== "HEAD") await run("git", ["checkout", "--quiet", "-B", spec.branch, spec.commit], { cwd: staging });
			} else {
				await mkdir(staging, { recursive: true });
			}
			log(`${name}: copying its files`);
			await overlay(staging);
			// Files that aren't part of the module's code are usually sign-ins and keys: keep them to this account.
			for (const f of privateFiles) {
				const file = join(staging, f);
				if ((await stat(file).catch(() => undefined))?.isFile()) await chmod(file, 0o600);
			}
			const pkg = JSON.parse(await readFile(join(staging, "package.json"), "utf8").catch(() => "{}"));
			if (Object.keys(pkg.dependencies ?? {}).length) {
				log(`${name}: installing what it needs`);
				const npm = join(dirname(this.nodeBin), "npm");
				const lock = existsSync(join(staging, "package-lock.json"));
				await run(existsSync(npm) ? npm : "npm", [lock ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
					cwd: staging,
					env: { PATH: `${dirname(this.nodeBin)}:${process.env.PATH}` },
					timeoutMs: 10 * 60_000
				});
			}
		} catch (e) {
			await rm(staging, { recursive: true, force: true });
			throw new Error(`${name}: ${(e as Error).message}`);
		}
		const old = join(modules, `.previous-${name}`);
		await rm(old, { recursive: true, force: true });
		if (existsSync(target)) await rename(target, old);
		await rename(staging, target);
		await rm(old, { recursive: true, force: true });
		return { notes };
	}

	private async copyFiles(p: Pending, name: string, dest: string) {
		const src = `${p.inventory.dir}/modules/${name}`;
		const script = `tar -C ${shq(src)} --exclude=./node_modules --exclude=./.git -cf - .`;
		const untar = spawn("tar", ["-C", dest, "-xf", "-"], { stdio: ["pipe", "ignore", "pipe"] });
		let untarErr = "";
		untar.stderr.on("data", (d) => (untarErr += d));
		const untarDone = new Promise<number>((resolve) => untar.on("close", (c) => resolve(c ?? -1)));
		const r = await onSource(p.source, script, undefined, untar.stdin);
		const code = await untarDone;
		if (r.code !== 0) throw new Error(sshProblem(p.source, r.stderr));
		if (code !== 0) throw new Error(`couldn't unpack its files: ${untarErr.trim()}`);
	}

	/** Write the source's custom.css here. Returns a function that puts the previous one back. */
	async copyCustomCss(p: Pending): Promise<() => Promise<void>> {
		const file = join(this.mmDir, "config", "custom.css");
		if (p.customCss === undefined) return async () => {};
		const previous = await readFile(file, "utf8").catch(() => undefined);
		await writeFile(file, p.customCss);
		return async () => {
			if (previous === undefined) await rm(file, { force: true });
			else await writeFile(file, previous);
		};
	}

	/** A Google "Desktop app" client found in one of the copied modules, for RobinMirror's own sign-in. */
	async googleClient(p: Pending): Promise<{ clientId: string; clientSecret: string } | undefined> {
		for (const f of p.inventory.googleClientFiles) {
			const [mod] = f.split("/");
			const local = join(this.mmDir, "modules", f);
			if (!SAFE_NAME.test(mod) || !existsSync(local)) continue;
			try {
				const c = JSON.parse(await readFile(local, "utf8")).installed;
				if (c?.client_id && c?.client_secret) return { clientId: c.client_id, clientSecret: c.client_secret };
			} catch {}
		}
		return undefined;
	}
}

const secretName = (k: string) => (k.startsWith("SECRET_") ? k : `SECRET_${k.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`);

function parseEnvLoose(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
		if (!m) continue;
		let v = m[2];
		if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
		out[m[1]] = v;
	}
	return out;
}
