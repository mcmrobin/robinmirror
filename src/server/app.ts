import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { existsSync } from "node:fs";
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

	app.get("/api/config", async () => ({ config: await configs.load(), regions: REGIONS }));

	/** Save config, restart the mirror, and put the old config back if the mirror doesn't come up healthy. */
	app.put<{ Body: { config: MirrorConfig } }>("/api/config", async (req, reply) => {
		const cfg = req.body?.config;
		const problems = cfg ? validateConfig(cfg) : ["missing config"];
		if (problems.length) return fail(reply, 400, "The layout has problems", { problems });
		return lock.run(async () => {
			const previous = await configs.load();
			const backup = await configs.writeConfigJs(cfg);
			await deps.health.mark();
			await deps.mirror.restart();
			const h = await deps.health.check();
			if (h.ok) {
				await configs.saveState(cfg);
				return { ok: true, notes: h.notes ?? [] };
			}
			if (backup) await configs.restoreConfigJs(backup);
			else await configs.writeConfigJs(previous);
			await deps.mirror.restart();
			return fail(reply, 422, "The mirror didn't start with these settings, so the previous settings were restored", {
				problems: h.problems
			});
		});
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
		const cfg = await configs.load();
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
