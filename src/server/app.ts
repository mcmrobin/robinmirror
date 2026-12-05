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
import { randomUUID } from "node:crypto";
import { ConfigService } from "./config-service.ts";
import { GoogleCalendars, GoogleError } from "./google.ts";
import { Importer, type ImportSource } from "./importer.ts";
import { applyToMirror as applyConfig, runImport, runRestore } from "./apply.ts";
import { Backups, WrongPasswordError } from "./backup.ts";
import { findGoogleClient } from "./google-client.ts";
import { readFile as readFileP, writeFile as writeFileP } from "node:fs/promises";
import { join as joinPath } from "node:path";
import { validateConfig, type MirrorConfig } from "./mirror-config.ts";
import type { ModuleManager } from "./modules.ts";
import { REGIONS } from "./regions.ts";
import { FIELD_HINTS } from "./hints.ts";
import { extractSecrets, referencedSecrets } from "./secrets.ts";
import { SECRET_NAME, type Vault } from "./vault.ts";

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
	/** Node used to run MagicMirror² and module installs. */
	nodeBin?: string;
	/** The control panel's own port, used for Google's loopback redirect and local calendar feeds. */
	panelPort?: number;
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
	const svc = new ConfigService({ stateDir: deps.stateDir, mmDir: deps.mmDir, vault: deps.vault });
	const vault = svc.vault;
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
			await backups.rememberPassword(String(req.body?.password ?? ""));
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
		await backups.rememberPassword(String(req.body?.password ?? "")).catch(() => {});
		startSession(reply);
		return { ok: true };
	});

	app.post("/api/auth/logout", async (req, reply) => {
		auth.endSession(req.cookies[COOKIE]);
		reply.clearCookie(COOKIE, { path: "/" });
		return { ok: true };
	});

	// ---- Mirror config ----

	const loadConfig = () => svc.load();

	const applyToMirror = (cfg: MirrorConfig) => applyConfig({ svc, mirror: deps.mirror, health: deps.health }, cfg);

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
				await svc.commit(cfg);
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
		// Google sign-ins, calendar feeds and the backup key are managed on their own pages, so they always count as in use.
		const managed = new Set(["google", "google-feed", "backup"]);
		return { secrets: (await vault.list()).map((s) => ({ ...s, inUse: used.has(s.name) || managed.has(s.scope ?? "") })) };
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

	// ---- Google calendars ----

	const google = new GoogleCalendars({ stateDir: deps.stateDir, vault });
	const panelPort = deps.panelPort ?? 8090;
	const feedSecret = (feed: string) => `SECRET_GCAL_${feed.slice(0, 12).toUpperCase()}`;
	const isLoopback = (req: FastifyRequest) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
	const gfail = (reply: FastifyReply, e: unknown) =>
		e instanceof GoogleError ? fail(reply, 400, e.message, { reconnect: e.reconnect }) : fail(reply, 500, (e as Error).message);

	/** Add or remove a Google calendar's local feed in the mirror's calendar module, then apply. */
	async function syncCalendarEntry(feed: string, shown: boolean, info: { name: string; color?: string }) {
		const cfg = structuredClone(await loadConfig());
		const ref = `\${${feedSecret(feed)}}`;
		let cal = cfg.modules.find((m) => m.module === "calendar");
		if (!cal && shown) {
			cal = { uid: randomUUID(), module: "calendar", position: "top_left", header: "Calendar", config: { calendars: [] } };
			cfg.modules.push(cal);
		}
		if (!cal) return { ok: true as const, notes: [] as string[] };
		const list = (Array.isArray(cal.config.calendars) ? cal.config.calendars : []) as Record<string, unknown>[];
		const rest = list.filter((c) => c.url !== ref);
		cal.config.calendars = shown ? [...rest, { name: info.name, url: ref, ...(info.color && { color: info.color }) }] : rest;
		if (shown) await vault.set(feedSecret(feed), `http://127.0.0.1:${panelPort}/feeds/google/${feed}.ics`, `Google calendar feed: ${info.name}`, "google-feed");
		const r = await applyToMirror(cfg);
		if (r.ok) {
			await svc.commit(cfg);
			if (!shown) await vault.delete(feedSecret(feed));
		}
		return r;
	}

	app.get("/api/google", async () => google.status());

	app.put<{ Body: { clientId?: string; clientSecret?: string } }>("/api/google/client", async (req, reply) => {
		try {
			await google.setClient(String(req.body?.clientId ?? ""), String(req.body?.clientSecret ?? ""));
			return { ok: true };
		} catch (e) {
			return gfail(reply, e);
		}
	});

	app.post<{ Body: { reconnect?: string } }>("/api/google/connect", async (req, reply) => {
		try {
			return { url: await google.startSignIn(panelPort, req.body?.reconnect) };
		} catch (e) {
			return gfail(reply, e);
		}
	});

	app.post<{ Body: { url?: string } }>("/api/google/complete", async (req, reply) => {
		try {
			return { account: await google.finishSignIn(String(req.body?.url ?? "")) };
		} catch (e) {
			return gfail(reply, e);
		}
	});

	// Google redirects here when the browser is on this same device. The one-time state value authorizes it.
	app.get("/oauth/google/callback", async (req, reply) => {
		reply.type("text/html");
		const page = (title: string, text: string) =>
			`<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font-family:system-ui;background:#0d0f12;color:#e8eaed;display:grid;place-items:center;min-height:90vh"><div style="max-width:420px"><h2>${title}</h2><p>${text}</p></div>`;
		try {
			const a = await google.finishSignIn(req.url);
			return page("Google account connected", `${a.email.replace(/[<>&]/g, "")} is connected. You can close this tab and go back to the RobinMirror control panel.`);
		} catch (e) {
			return page("Couldn't connect", (e as Error).message.replace(/[<>&]/g, ""));
		}
	});

	app.post<{ Params: { id: string } }>("/api/google/accounts/:id/refresh", async (req, reply) => {
		try {
			return { account: await google.refreshCalendarList(req.params.id) };
		} catch (e) {
			return gfail(reply, e);
		}
	});

	app.put<{ Params: { id: string }; Body: { calendarId?: string; shown?: boolean } }>("/api/google/accounts/:id/calendars", async (req, reply) => {
		const calendarId = String(req.body?.calendarId ?? "");
		const shown = !!req.body?.shown;
		return lock.run(async () => {
			try {
				const before = (await google.load()).accounts.find((a) => a.id === req.params.id)?.calendars.find((c) => c.id === calendarId);
				const { feed, calendar } = await google.setShown(req.params.id, calendarId, shown);
				const key = feed ?? before?.feed;
				if (!key) return { ok: true };
				if (shown) {
					// Make sure Google answers before the mirror depends on it.
					await google.feed(key);
				}
				const r = await syncCalendarEntry(key, shown, { name: calendar.summary, color: calendar.color });
				if (r.ok) return { ok: true, notes: r.notes ?? [] };
				await google.setShown(req.params.id, calendarId, !shown);
				return fail(reply, 422, "The mirror didn't work with this change, so it was undone", { problems: r.problems });
			} catch (e) {
				return gfail(reply, e);
			}
		});
	});

	app.delete<{ Params: { id: string } }>("/api/google/accounts/:id", async (req, reply) =>
		lock.run(async () => {
			const a = (await google.load()).accounts.find((x) => x.id === req.params.id);
			if (!a) return fail(reply, 404, "Unknown account");
			for (const c of a.calendars) if (c.feed) await syncCalendarEntry(c.feed, false, { name: c.summary });
			await google.removeAccount(a.id);
			return { ok: true };
		})
	);

	// Local iCal feeds for MagicMirror²'s calendar module. Only answers on this device.
	app.get<{ Params: { key: string } }>("/feeds/google/:key", async (req, reply) => {
		if (!isLoopback(req)) return reply.code(403).send("Forbidden");
		const key = req.params.key.replace(/\.ics$/, "");
		if (!/^[a-f0-9]{32}$/.test(key)) return reply.code(404).send("Not found");
		try {
			const ics = await google.feed(key);
			if (!ics) return reply.code(404).send("Not found");
			return reply.type("text/calendar; charset=utf-8").send(ics);
		} catch (e) {
			return reply.code(502).send((e as Error).message);
		}
	});

	// ---- Bring over an existing MagicMirror² ----

	const importer = new Importer({ mmDir: deps.mmDir, nodeBin: deps.nodeBin });
	let importLog: { running: boolean; lines: string[] } = { running: false, lines: [] };

	app.post<{ Body: { kind?: string; host?: string; dir?: string } }>("/api/import/preview", async (req, reply) => {
		const b = req.body ?? {};
		const dir = b.dir?.trim() || undefined;
		const source: ImportSource = b.kind === "ssh" ? { kind: "ssh", host: String(b.host ?? "").trim(), dir } : { kind: "local", dir };
		try {
			return { preview: await importer.preview(source) };
		} catch (e) {
			return fail(reply, 400, (e as Error).message);
		}
	});

	app.get("/api/import/progress", async () => importLog);

	app.post<{ Body: { id?: string; modules?: string[] } }>("/api/import/apply", async (req, reply) => {
		if (importLog.running) return fail(reply, 409, "An import is already running");
		importLog = { running: true, lines: [] };
		const log = (s: string) => importLog.lines.push(s);
		try {
			const r = await lock.run(() =>
				runImport({ svc, mirror: deps.mirror, health: deps.health, importer, google }, String(req.body?.id ?? ""), (req.body?.modules ?? []).map(String), log)
			);
			if (r.ok) return r;
			return fail(reply, 422, r.error, { problems: r.problems });
		} catch (e) {
			log(`Stopped: ${(e as Error).message}`);
			return fail(reply, 400, (e as Error).message);
		} finally {
			importLog.running = false;
		}
	});

	// ---- Google Drive backups and first-run setup ----

	const backups = new Backups({ stateDir: deps.stateDir, mmDir: deps.mmDir, svc, google, importer, updateState: deps.updateState });
	const welcomeFile = joinPath(deps.stateDir, "welcome.json");
	// Mirrors whose control panel was set up before this screen existed don't need it.
	if (existsSync(joinPath(deps.stateDir, "auth.json")) && !existsSync(welcomeFile)) {
		await writeFileP(welcomeFile, JSON.stringify({ done: true, at: new Date().toISOString(), how: "existing" }));
	}

	app.get("/api/backup", async () => backups.status());

	app.post("/api/backup/connect", async (_req, reply) => {
		try {
			return { url: await google.startSignIn(panelPort, undefined, "drive") };
		} catch (e) {
			return gfail(reply, e);
		}
	});

	app.delete("/api/backup/drive", async () => {
		await google.disconnectDrive();
		return { ok: true };
	});

	app.get("/api/backup/list", async (_req, reply) => {
		try {
			return { backups: await backups.list() };
		} catch (e) {
			return gfail(reply, e);
		}
	});

	app.post("/api/backup/run", async (_req, reply) => {
		try {
			return await lock.run(() => backups.backup(true));
		} catch (e) {
			return gfail(reply, e);
		}
	});

	app.post<{ Body: { id?: string; password?: string } }>("/api/backup/restore", async (req, reply) => {
		if (importLog.running) return fail(reply, 409, "Something is already being brought over");
		let bundle;
		try {
			bundle = await backups.open(String(req.body?.id ?? ""), req.body?.password || undefined);
		} catch (e) {
			if (e instanceof WrongPasswordError) return fail(reply, 401, e.message, { needsPassword: true });
			return gfail(reply, e);
		}
		importLog = { running: true, lines: [] };
		const log = (l: string) => importLog.lines.push(l);
		try {
			const r = await lock.run(() => runRestore({ svc, mirror: deps.mirror, health: deps.health, backups }, bundle, log));
			if (!r.ok) return fail(reply, 422, r.error, { problems: r.problems });
			await writeFileP(welcomeFile, JSON.stringify({ done: true, at: new Date().toISOString(), how: "restored" }));
			return r;
		} catch (e) {
			log(`Stopped: ${(e as Error).message}`);
			return fail(reply, 400, (e as Error).message);
		} finally {
			importLog.running = false;
		}
	});

	app.get("/api/welcome", async () => {
		const done = await readFileP(welcomeFile, "utf8").then(() => true).catch(() => false);
		return { done };
	});

	app.post<{ Body: { how?: string } }>("/api/welcome/done", async (req) => {
		await writeFileP(welcomeFile, JSON.stringify({ done: true, at: new Date().toISOString(), how: String(req.body?.how ?? "fresh") }));
		return { ok: true };
	});

	/** Look for a Google "Desktop app" client file already on this device (e.g. MMM-GoogleCalendar's). */
	app.post("/api/google/client/detect", async (_req, reply) => {
		const found = await findGoogleClient([deps.mmDir]);
		if (!found) return fail(reply, 404, "No Google client file was found on this device");
		await google.setClient(found.clientId, found.clientSecret);
		return { ok: true, from: found.from };
	});

	// Background backups to Drive once it's connected; they only upload when something changed.
	const autoBackup = setInterval(() => lock.run(() => backups.auto()).catch(() => {}), 10 * 60_000);
	autoBackup.unref();
	app.addHook("onClose", async () => clearInterval(autoBackup));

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
