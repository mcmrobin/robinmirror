import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { GoogleCalendars, toIcs, type GoogleEvent } from "../src/server/google.ts";
import { Vault } from "../src/server/vault.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MM_MODULES = join(ROOT, ".dev/MagicMirror/node_modules");

const EVENTS: GoogleEvent[] = [
	{ id: "a1", summary: "Mom's birthday", start: { date: "2026-12-10" }, end: { date: "2026-12-11" } },
	{ id: "b2", summary: "Dentist, Dr. Lee; bring card", location: "12 Main St", start: { dateTime: "2026-12-12T15:30:00-05:00" }, end: { dateTime: "2026-12-12T16:00:00-05:00" } },
	{ id: "c3", status: "cancelled", summary: "Gone", start: { date: "2026-12-13" }, end: { date: "2026-12-14" } },
	{ id: "d4", summary: "Long " + "x".repeat(200), start: { date: "2026-12-20" }, end: { date: "2026-12-21" } }
];

describe("Google calendar feeds", () => {
	it("renders iCal that MagicMirror²'s parser reads back", { skip: !existsSync(MM_MODULES) && "run scripts/dev/setup.sh" }, () => {
		const ics = toIcs("Family", EVENTS);
		assert.ok(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75), "lines are folded");
		const ical = createRequire(join(MM_MODULES, "x.js"))("node-ical");
		const parsed = Object.values(ical.sync.parseICS(ics)).filter((e: any) => e.type === "VEVENT") as any[];
		assert.equal(parsed.length, 3, "cancelled events are left out");
		const dentist = parsed.find((e) => e.uid.startsWith("b2"));
		assert.equal(dentist.summary, "Dentist, Dr. Lee; bring card");
		assert.equal(dentist.start.toISOString(), "2026-12-12T20:30:00.000Z");
		const bday = parsed.find((e) => e.uid.startsWith("a1"));
		assert.equal(bday.datetype, "date", "all-day events stay all-day");
		assert.ok(parsed.find((e) => e.uid.startsWith("d4")).summary.endsWith("x".repeat(10)));
	});
});

describe("Google sign-in", () => {
	let dir: string;
	const realFetch = globalThis.fetch;
	const calls: { url: string; body?: string }[] = [];
	let refreshFails = false;

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "rm-google-"));
		const idToken = ["x", Buffer.from(JSON.stringify({ email: "someone@example.com", sub: "123" })).toString("base64url"), "y"].join(".");
		globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
			const url = String(input);
			const body = init?.body ? String(init.body) : undefined;
			calls.push({ url, body });
			const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
			if (url.startsWith("https://oauth2.googleapis.com/token")) {
				if (body?.includes("grant_type=refresh_token") && refreshFails) return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
				return json({ access_token: "at", expires_in: 3600, refresh_token: "rt-secret", id_token: idToken });
			}
			if (url.includes("/users/me/calendarList")) return json({ items: [{ id: "primary@example.com", summary: "Me", primary: true, backgroundColor: "#123456" }, { id: "family#shared", summary: "Family" }] });
			if (url.includes("/events")) return json({ items: EVENTS });
			if (url.startsWith("https://oauth2.googleapis.com/revoke")) return json({});
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;
	});
	after(async () => {
		globalThis.fetch = realFetch;
		await rm(dir, { recursive: true, force: true });
	});

	it("signs in with PKCE, keeps the token encrypted, and lists calendars", async () => {
		const vault = new Vault({ stateDir: dir });
		const g = new GoogleCalendars({ stateDir: dir, vault });
		await assert.rejects(g.startSignIn(8090), /OAuth client first/);
		await g.setClient("123-abc.apps.googleusercontent.com", "client-secret-value");

		const url = new URL(await g.startSignIn(8090));
		assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:8090/oauth/google/callback");
		assert.equal(url.searchParams.get("code_challenge_method"), "S256");
		assert.match(url.searchParams.get("scope")!, /calendar\.readonly/);
		const state = url.searchParams.get("state")!;

		await assert.rejects(g.finishSignIn(`http://127.0.0.1:8090/oauth/google/callback?state=wrong&code=c`), /expired or was already used/);
		const account = await g.finishSignIn(`http://127.0.0.1:8090/oauth/google/callback?state=${state}&code=the-code`);
		assert.equal(account.email, "someone@example.com");
		assert.deepEqual(account.calendars.map((c) => c.summary), ["Me", "Family"]);
		const tokenCall = calls.find((c) => c.body?.includes("authorization_code"))!;
		assert.match(tokenCall.body!, /code_verifier=/);
		await assert.rejects(g.finishSignIn(`http://127.0.0.1:8090/oauth/google/callback?state=${state}&code=the-code`), /already used/);

		const { readFile } = await import("node:fs/promises");
		assert.ok(!(await readFile(join(dir, "google.json"), "utf8")).includes("rt-secret"));
		assert.ok(!(await readFile(join(dir, "vault.json"), "utf8")).includes("rt-secret"));
	});

	it("serves a feed for a shown calendar", async () => {
		const g = new GoogleCalendars({ stateDir: dir, vault: new Vault({ stateDir: dir }) });
		const [a] = (await g.status()).accounts;
		const { feed } = await g.setShown(a.id, "family#shared", true);
		assert.match(feed!, /^[a-f0-9]{32}$/);
		const ics = await g.feed(feed!);
		assert.match(ics!, /SUMMARY:Mom's birthday/);
		assert.equal(await g.feed("0".repeat(32)), undefined);
	});

	it("flags the account for reconnecting when Google rejects the saved sign-in", async () => {
		refreshFails = true;
		const g = new GoogleCalendars({ stateDir: dir, vault: new Vault({ stateDir: dir }) }); // fresh instance: no cached access token
		const [a] = (await g.status()).accounts;
		await assert.rejects(g.refreshCalendarList(a.id), /expired or revoked/);
		assert.equal((await g.status()).accounts[0].needsReconnect, true);
		refreshFails = false;
	});

	it("disconnecting revokes access and deletes the token", async () => {
		const vault = new Vault({ stateDir: dir });
		const g = new GoogleCalendars({ stateDir: dir, vault });
		const [a] = (await g.status()).accounts;
		await g.removeAccount(a.id);
		assert.ok(calls.some((c) => c.url.includes("/revoke")));
		assert.equal((await g.status()).accounts.length, 0);
		assert.ok(!(await vault.list()).some((s) => s.name.startsWith("SECRET_GOOGLE_REFRESH_")));
	});
});
