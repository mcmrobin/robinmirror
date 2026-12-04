import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { HealthCheck } from "../updater/health.ts";
import type { MirrorProcess } from "../updater/process.ts";
import type { StateStore } from "../updater/state.ts";
import { isPlan } from "../updater/targets.ts";
import type { Updater } from "../updater/updater.ts";
import { Auth } from "./auth.ts";
import { MirrorConfigStore, validateConfig, type MirrorConfig } from "./mirror-config.ts";
import type { ModuleManager } from "./modules.ts";
import { REGIONS } from "./regions.ts";
import { FIELD_HINTS } from "./hints.ts";
import { extractSecrets, referencedSecrets } from "./secrets.ts";
import { renderEnvFile, SECRET_NAME, Vault, writeEnvFile } from "./vault.ts";

export interface AppDeps {
	stateDir: string;
	mmDir: string;
	mirror: MirrorProcess;
	health: HealthCheck;
	updater: Updater;
	updateState: StateStore;
	modules: ModuleManager;
	uiDir?: string;
	secureCookies?: boolean;
	vault?: Vault;
}

const COOKIE = "rm_session";

/** Runs one mirror-changing job at a time (saving config, installing, updating). */
class Lock {
	private tail: Promise<unknown> = Promise.resolve();
	run<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.tail.then(fn, fn);
		this.tail = next.catch(() => {});
		return next;
	}
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
	const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
	const auth = new Auth(deps.stateDir);
	const configs = new MirrorConfigStore({ stateDir: deps.stateDir, mmDir: deps.mmDir });
	const vault = deps.vault ?? new Vault({ stateDir: deps.stateDir });
	const lock = new Lock();

	await app.register(fastifyCookie);
	if (deps.uiDir && existsSync(deps.uiDir)) {
		await app.register(fastifyStatic, { root: deps.uiDir, prefix: "/" });
		app.setNotFoundHandler((req, reply) =>
			req.url.startsWith("/api/") ? reply.code(404).send({ error: "Not found" }) : reply.sendFile("index.html")
		);
	}

	const fail = (reply: FastifyReply, code: number, error: string, extra: object = {}) => reply.code(code).send({ error, ...extra });

	// Everything under /api needs a session, except the auth endpoints.
	app.addHook("preHandler", async (req, reply) => {
		if (!req.url.startsWith("/api/") || req.url.startsWith("/api/auth/")) return;
		if (!auth.isValid(req.cookies[COOKIE])) return fail(reply, 401, "Sign in first");
	});

	const startSession = (reply: FastifyReply) =>
		reply.setCookie(COOKIE, auth.createSession(), {
			path: "/",
			httpOnly: true,
			sameSite: "strict",
			secure: deps.secureCookies ?? false,
			maxAge: 30 * 24 * 3600
		});

	app.get("/api/auth/session", async (req) => ({
		setUp: await auth.isSetUp(),
		signedIn: auth.isValid(req.cookies[COOKIE])
	}));

	app.post<{ Body: { password?: string } }>("/api/auth/setup", async (req, reply) => {
		if (await auth.isSetUp()) return fail(reply, 409, "A password is already set");
		try {
			await auth.setPassword(String(req.body?.password ?? ""));
		} catch (e) {
			return fail(reply, 400, (e as Error).message);
		}
		startSession(reply);
		return { ok: true };
	});

	app.post<{ Body: { password?: string } }>("/api/auth/login", async (req, reply) => {
		if (!(await auth.verify(String(req.body?.password ?? "")))) {
			await new Promise((r) => setTimeout(r, 1000));
			return fail(reply, 401, "Wrong password");
		}
		startSession(reply);
		return { ok: true };
	});

	app.post("/api/auth/logout", async (req, reply) => {
		auth.endSession(req.cookies[COOKIE]);
		reply.clearCookie(COOKIE, { path: "/" });
		return { ok: true };
	});

	// ---- Mirror config ----

	const envFile = join(deps.mmDir, "config", "config.env");

	/** Load the panel's config; on first run import config.js and move personal values into the vault. */
	async function loadConfig(): Promise<MirrorConfig> {
		const firstRun = !existsSync(configs.file);
		const cfg = await configs.load();
		if (firstRun) {
			// Values already in config.env (e.g. hand-made SECRET_* entries) move into the vault too.
			try {
				const env = parseEnv(await readFile(envFile, "utf8"));
				for (const [k, v] of Object.entries(env)) if (SECRET_NAME.test(k) && v) await vault.set(k, v, "Imported from config.env", "imported");
			} catch {}
			if ((await extractSecrets(cfg, vault)).length) await configs.saveState(cfg);
		}
		return cfg;
	}

	/**
	 * Write config.js and config.env, restart the mirror, and check it. If it isn't healthy,
	 * put both files back and restart again.
	 */
	async function applyToMirror(cfg: MirrorConfig) {
		const previousEnv = await readFile(envFile, "utf8").catch(() => undefined);
		const secrets = await vault.reveal();
		const wanted = referencedSecrets(cfg);
		const missing = [...wanted].filter((n) => !(n in secrets));
		if (missing.length) return { ok: false as const, problems: missing.map((n) => `${n} is used in the settings but has no saved value`) };
		const backup = await configs.writeConfigJs(cfg);
		await writeEnvFile(envFile, renderEnvFile(Object.fromEntries(Object.entries(secrets).filter(([k]) => wanted.has(k)))));
		await deps.health.mark();
		await deps.mirror.restart();
		const h = await deps.health.check();
		if (h.ok) return { ok: true as const, notes: h.notes ?? [] };
		if (backup) await configs.restoreConfigJs(backup);
		if (previousEnv !== undefined) await writeEnvFile(envFile, previousEnv);
		await deps.mirror.restart();
		return { ok: false as const, problems: h.problems, restored: true };
	}

	app.get("/api/config", async () => ({ config: await loadConfig(), regions: REGIONS }));

	/** Save config, restart the mirror, and put the old config back if the mirror doesn't come up healthy. */
	app.put<{ Body: { config: MirrorConfig } }>("/api/config", async (req, reply) => {
		const cfg = req.body?.config;
		const problems = cfg ? validateConfig(cfg) : ["missing config"];
		if (problems.length) return fail(reply, 400, "The layout has problems", { problems });
		return lock.run(async () => {
			await loadConfig();
			await extractSecrets(cfg, vault);
			const r = await applyToMirror(cfg);
			if (r.ok) {
				await configs.saveState(cfg);
				await vault.prune("config", referencedSecrets(cfg));
				return { ok: true, notes: r.notes, config: cfg };
			}
			return fail(
				reply,
				422,
				r.restored ? "The mirror didn't start with these settings, so the previous settings were restored" : "These settings can't be saved",
				{ problems: r.problems }
			);
		});
	});

	// ---- Personal values (encrypted on this device) ----

	app.get("/api/secrets", async () => {
		const cfg = await loadConfig();
		const used = referencedSecrets(cfg);
		return { secrets: (await vault.list()).map((s) => ({ ...s, inUse: used.has(s.name) })) };
	});

	/** Replace a saved value. The value is write-only: it is never sent back to the browser. */
	app.put<{ Params: { name: string }; Body: { value?: string } }>("/api/secrets/:name", async (req, reply) => {
		const { name } = req.params;
		const value = String(req.body?.value ?? "");
		if (!SECRET_NAME.test(name)) return fail(reply, 400, "Invalid name");
		if (!value) return fail(reply, 400, "Enter a value");
		return lock.run(async () => {
			const cfg = await loadConfig();
			const old = (await vault.reveal())[name];
			try {
				await vault.set(name, value);
			} catch (e) {
				return fail(reply, 400, (e as Error).message);
			}
			if (!referencedSecrets(cfg).has(name)) return { ok: true };
			const r = await applyToMirror(cfg);
			if (r.ok) return { ok: true, notes: r.notes };
			if (old !== undefined) await vault.set(name, old);
			return fail(reply, 422, "The mirror didn't work with the new value, so the old one was kept", { problems: r.problems });
		});
	});

	app.delete<{ Params: { name: string } }>("/api/secrets/:name", async (req, reply) => {
		const cfg = await loadConfig();
		if (referencedSecrets(cfg).has(req.params.name)) return fail(reply, 409, "It's still used in a module's settings");
		await vault.delete(req.params.name);
		return { ok: true };
	});

	// ---- Modules ----

	app.get("/api/modules/installed", async () => ({ modules: await deps.modules.installed() }));

	app.get<{ Params: { name: string } }>("/api/modules/:name/form", async (req, reply) => {
		const defaults = await deps.modules.defaults(req.params.name);
		if (defaults === undefined && !deps.modules.moduleDir(req.params.name)) return fail(reply, 404, "Module not installed");
		return { defaults: defaults ?? {}, hints: FIELD_HINTS[req.params.name] ?? {} };
	});

	app.get<{ Querystring: { q?: string } }>("/api/modules/catalog", async (req) => {
		const q = (req.query.q ?? "").toLowerCase().trim();
		const all = await deps.modules.catalog();
		const hits = all.filter(
			(m) => !m.isArchived && (!q || `${m.name} ${m.description} ${m.category} ${m.maintainer}`.toLowerCase().includes(q))
		);
		hits.sort((a, b) => (b.stars ?? 0) - (a.stars ?? 0));
		return { total: hits.length, modules: hits.slice(0, 60) };
	});

	app.post<{ Body: { url?: string } }>("/api/modules/install", async (req, reply) => {
		try {
			const mod = await lock.run(() => deps.modules.install(String(req.body?.url ?? "")));
			return { module: mod };
		} catch (e) {
			return fail(reply, 400, (e as Error).message);
		}
	});

	app.delete<{ Params: { name: string } }>("/api/modules/:name", async (req, reply) => {
		const cfg = await loadConfig();
		if (cfg.modules.some((m) => m.module === req.params.name)) {
			return fail(reply, 409, "Remove it from the layout first");
		}
		try {
			await lock.run(() => deps.modules.remove(req.params.name));
			return { ok: true };
		} catch (e) {
			return fail(reply, 400, (e as Error).message);
		}
	});

	// ---- Updates ----

	app.get("/api/updates/check", async () => {
		const plans = await deps.updater.check();
		return {
			items: plans.map((p) =>
				isPlan(p)
					? { target: p.target.id, name: p.target.name, available: p.toLabel, changes: p.changes.slice(0, 10) }
					: { target: p.target.id, name: p.target.name, skipped: p.reason }
			)
		};
	});

	app.post("/api/updates/run", async () => ({ outcomes: await lock.run(() => deps.updater.updateAll()) }));

	app.get("/api/updates/history", async () => {
		const s = await deps.updateState.load();
		return { history: s.history.slice(-50).reverse(), pinned: s.pinned };
	});

	app.post<{ Body: { target?: string; pinned?: boolean } }>("/api/updates/pin", async (req, reply) => {
		const target = String(req.body?.target ?? "");
		if (!target) return fail(reply, 400, "Missing target");
		const s = await deps.updateState.load();
		s.pinned = req.body?.pinned ? [...new Set([...s.pinned, target])] : s.pinned.filter((p) => p !== target);
		await deps.updateState.save(s);
		return { pinned: s.pinned };
	});

	app.get("/api/mirror/status", async () => ({ running: await deps.mirror.isRunning() }));

	return app;
}

export type { FastifyRequest };
