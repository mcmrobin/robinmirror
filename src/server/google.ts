import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Vault } from "./vault.ts";

/**
 * Google Calendar through the owner's own OAuth client ("Desktop app" type, loopback redirect).
 * Refresh tokens and the client secret live in the vault. Events are fetched on this device and
 * served to MagicMirror²'s calendar module as local iCal feeds that only answer on loopback.
 */

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";
const SCOPES = {
	calendar: ["openid", "email", "https://www.googleapis.com/auth/calendar.readonly"],
	// Only files RobinMirror itself creates: it can't see anything else in the Drive.
	drive: ["openid", "email", "https://www.googleapis.com/auth/drive.file"]
};
export type SignInPurpose = keyof typeof SCOPES;
/** The Drive sign-in is kept like an account with this id. */
export const DRIVE_ACCOUNT = "drive";
const CLIENT_SECRET = "SECRET_GOOGLE_CLIENT_SECRET";
const PENDING_TTL_MS = 15 * 60_000;
const FEED_CACHE_MS = 5 * 60_000;

export interface GoogleCalendar {
	id: string;
	summary: string;
	color?: string;
	primary?: boolean;
	accessRole?: string;
	/** Set when the calendar is shown on the mirror: the key of its local feed. */
	feed?: string;
}

export interface GoogleAccount {
	id: string;
	email: string;
	connectedAt: string;
	/** Set when Google rejected the saved sign-in (revoked, expired, password change). */
	needsReconnect?: boolean;
	calendars: GoogleCalendar[];
}

export interface DriveConnection {
	email: string;
	connectedAt: string;
	needsReconnect?: boolean;
}

interface GoogleState {
	clientId?: string;
	accounts: GoogleAccount[];
	drive?: DriveConnection;
}

interface Pending {
	verifier: string;
	redirectUri: string;
	expires: number;
	reconnect?: string;
	purpose: SignInPurpose;
}

export class GoogleError extends Error {
	readonly reconnect: boolean;
	constructor(message: string, reconnect = false) {
		super(message);
		this.reconnect = reconnect;
	}
}

const refreshName = (accountId: string) => `SECRET_GOOGLE_REFRESH_${accountId.toUpperCase()}`;
const b64url = (b: Buffer) => b.toString("base64url");

export class GoogleCalendars {
	readonly file: string;
	readonly vault: Vault;
	private pending = new Map<string, Pending>();
	private accessTokens = new Map<string, { token: string; expires: number }>();
	private feedCache = new Map<string, { at: number; ics: string }>();

	constructor(opts: { stateDir: string; vault: Vault }) {
		this.file = join(opts.stateDir, "google.json");
		this.vault = opts.vault;
	}

	async load(): Promise<GoogleState> {
		try {
			return { accounts: [], ...JSON.parse(await readFile(this.file, "utf8")) };
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return { accounts: [] };
			throw e;
		}
	}

	private async save(s: GoogleState) {
		await mkdir(dirname(this.file), { recursive: true });
		await writeFile(`${this.file}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
		await rename(`${this.file}.tmp`, this.file);
	}

	async status() {
		const s = await this.load();
		return { clientConfigured: !!s.clientId && (await this.vault.has(CLIENT_SECRET)), clientId: s.clientId, accounts: s.accounts, drive: s.drive };
	}

	async setClient(clientId: string, clientSecret: string) {
		clientId = clientId.trim();
		clientSecret = clientSecret.trim();
		if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new GoogleError("That doesn't look like a Google OAuth client ID (it ends in .apps.googleusercontent.com)");
		if (clientSecret.length < 10) throw new GoogleError("Paste the client secret too");
		const s = await this.load();
		s.clientId = clientId;
		await this.vault.set(CLIENT_SECRET, clientSecret, "Google OAuth client secret", "google");
		await this.save(s);
	}

	private async client() {
		const s = await this.load();
		const secret = (await this.vault.reveal())[CLIENT_SECRET];
		if (!s.clientId || !secret) throw new GoogleError("Set up the Google OAuth client first");
		return { clientId: s.clientId, clientSecret: secret };
	}

	/** Start a sign-in. The redirect goes to this device's loopback address, as Google requires for desktop clients. */
	async startSignIn(panelPort: number, reconnect?: string, purpose: SignInPurpose = "calendar"): Promise<string> {
		const { clientId } = await this.client();
		const state = b64url(randomBytes(24));
		const verifier = b64url(randomBytes(48));
		const redirectUri = `http://127.0.0.1:${panelPort}/oauth/google/callback`;
		const now = Date.now();
		for (const [k, p] of this.pending) if (p.expires < now) this.pending.delete(k);
		this.pending.set(state, { verifier, redirectUri, expires: now + PENDING_TTL_MS, reconnect, purpose });
		const url = new URL(AUTH_URL);
		url.search = new URLSearchParams({
			client_id: clientId,
			redirect_uri: redirectUri,
			response_type: "code",
			scope: SCOPES[purpose].join(" "),
			access_type: "offline",
			prompt: "consent select_account",
			include_granted_scopes: "true",
			state,
			code_challenge: b64url(createHash("sha256").update(verifier).digest()),
			code_challenge_method: "S256"
		}).toString();
		return url.toString();
	}

	/** Finish a sign-in from the redirect URL (or its query string). */
	async finishSignIn(redirected: string): Promise<GoogleAccount> {
		let params: URLSearchParams;
		try {
			params = redirected.includes("?") ? new URL(redirected).searchParams : new URLSearchParams(redirected);
		} catch {
			throw new GoogleError("Paste the whole address from the page Google sent you to");
		}
		if (params.get("error")) throw new GoogleError(`Google said: ${params.get("error")}`);
		const code = params.get("code");
		const state = params.get("state");
		const p = state ? this.pending.get(state) : undefined;
		if (!code || !state || !p || p.expires < Date.now()) throw new GoogleError("This sign-in link has expired or was already used. Start again.");
		this.pending.delete(state);

		const { clientId, clientSecret } = await this.client();
		const tok = await this.tokenRequest({
			grant_type: "authorization_code",
			code,
			redirect_uri: p.redirectUri,
			client_id: clientId,
			client_secret: clientSecret,
			code_verifier: p.verifier
		});
		// Google lets people untick individual permissions on its consent page.
		const granted = new Set((tok.scope ?? "").split(" "));
		const needed = SCOPES[p.purpose].filter((x) => x.startsWith("https://"));
		if (tok.scope && needed.some((x) => !granted.has(x))) {
			throw new GoogleError(
				p.purpose === "drive"
					? "Google didn't give RobinMirror access to Drive. Connect again, and on Google's page tick the box for Google Drive files (RobinMirror only sees the files it makes)."
					: "Google didn't give RobinMirror access to your calendars. Connect again, and on Google's page tick the box for viewing your calendars."
			);
		}
		if (!tok.refresh_token) throw new GoogleError("Google didn't grant offline access. Remove RobinMirror from your Google account's third-party access and try again.");
		const claims = tok.id_token ? JSON.parse(Buffer.from(tok.id_token.split(".")[1], "base64url").toString("utf8")) : {};
		const email: string = claims.email ?? "unknown";
		const sub: string = claims.sub ?? b64url(randomBytes(6));
		if (p.purpose === "drive") {
			await this.vault.set(refreshName(DRIVE_ACCOUNT), tok.refresh_token, `Google Drive backups: ${email}`, "google");
			this.accessTokens.set(DRIVE_ACCOUNT, { token: tok.access_token, expires: Date.now() + (tok.expires_in - 60) * 1000 });
			const s = await this.load();
			s.drive = { email, connectedAt: new Date().toISOString() };
			await this.save(s);
			return { id: DRIVE_ACCOUNT, email, connectedAt: s.drive.connectedAt, calendars: [] };
		}
		const id = createHash("sha256").update(sub).digest("hex").slice(0, 10);

		await this.vault.set(refreshName(id), tok.refresh_token, `Google sign-in: ${email}`, "google");
		this.accessTokens.set(id, { token: tok.access_token, expires: Date.now() + (tok.expires_in - 60) * 1000 });

		const s = await this.load();
		let account = s.accounts.find((a) => a.id === id);
		if (!account) {
			account = { id, email, connectedAt: new Date().toISOString(), calendars: [] };
			s.accounts.push(account);
		}
		account.email = email;
		account.needsReconnect = undefined;
		await this.save(s);
		await this.refreshCalendarList(id).catch(() => {});
		return (await this.load()).accounts.find((a) => a.id === id)!;
	}

	private async tokenRequest(body: Record<string, string>) {
		const res = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body),
			signal: AbortSignal.timeout(20_000)
		});
		const data = (await res.json().catch(() => ({}))) as {
			access_token: string;
			expires_in: number;
			refresh_token?: string;
			id_token?: string;
			scope?: string;
			error?: string;
			error_description?: string;
		};
		if (!res.ok) {
			const reconnect = data.error === "invalid_grant";
			throw new GoogleError(data.error_description ?? data.error ?? `Google sign-in failed (${res.status})`, reconnect);
		}
		return data;
	}

	private async accessToken(accountId: string): Promise<string> {
		const cached = this.accessTokens.get(accountId);
		if (cached && cached.expires > Date.now()) return cached.token;
		const refresh = (await this.vault.reveal())[refreshName(accountId)];
		if (!refresh) throw new GoogleError("This account's sign-in is missing; connect it again", true);
		const { clientId, clientSecret } = await this.client();
		try {
			const tok = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId, client_secret: clientSecret });
			this.accessTokens.set(accountId, { token: tok.access_token, expires: Date.now() + (tok.expires_in - 60) * 1000 });
			return tok.access_token;
		} catch (e) {
			if (e instanceof GoogleError && e.reconnect) {
				const s = await this.load();
				const a = accountId === DRIVE_ACCOUNT ? s.drive : s.accounts.find((x) => x.id === accountId);
				if (a) a.needsReconnect = true;
				await this.save(s);
			}
			throw e;
		}
	}

	private async api<T>(accountId: string, path: string, query: Record<string, string> = {}): Promise<T> {
		const url = new URL(`${API}${path}`);
		url.search = new URLSearchParams(query).toString();
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${await this.accessToken(accountId)}` },
			signal: AbortSignal.timeout(20_000)
		});
		if (!res.ok) throw new GoogleError(`Google Calendar returned ${res.status}`);
		return (await res.json()) as T;
	}

	/** An access token for the Drive backup sign-in. */
	async driveToken(): Promise<string> {
		if (!(await this.load()).drive) throw new GoogleError("Connect Google Drive first");
		return this.accessToken(DRIVE_ACCOUNT);
	}

	/** Drive answered that the saved sign-in can't be used for backups; ask for a new one. */
	async markDriveReconnect() {
		const s = await this.load();
		if (s.drive) s.drive.needsReconnect = true;
		this.accessTokens.delete(DRIVE_ACCOUNT);
		await this.save(s);
	}

	async disconnectDrive() {
		const s = await this.load();
		const refresh = (await this.vault.reveal())[refreshName(DRIVE_ACCOUNT)];
		if (refresh) await fetch(REVOKE_URL, { method: "POST", body: new URLSearchParams({ token: refresh }), signal: AbortSignal.timeout(10_000) }).catch(() => {});
		await this.vault.delete(refreshName(DRIVE_ACCOUNT));
		this.accessTokens.delete(DRIVE_ACCOUNT);
		s.drive = undefined;
		await this.save(s);
	}

	/** Put back Google state from a backup (sign-ins themselves come back with the vault). */
	async restoreState(state: unknown) {
		const s: GoogleState = { ...(state as GoogleState) };
		s.accounts ??= [];
		const current = await this.load();
		// Keep this device's own Drive connection: it's the one that found the backup.
		if (current.drive) s.drive = current.drive;
		await this.save(s);
		this.accessTokens.clear();
		this.feedCache.clear();
	}

	async refreshCalendarList(accountId: string): Promise<GoogleAccount> {
		const items: { id: string; summary: string; summaryOverride?: string; backgroundColor?: string; primary?: boolean; accessRole?: string }[] = [];
		let pageToken: string | undefined;
		do {
			const r = await this.api<{ items?: typeof items; nextPageToken?: string }>(accountId, "/users/me/calendarList", {
				maxResults: "250",
				...(pageToken && { pageToken })
			});
			items.push(...(r.items ?? []));
			pageToken = r.nextPageToken;
		} while (pageToken);
		const s = await this.load();
		const a = s.accounts.find((x) => x.id === accountId);
		if (!a) throw new GoogleError("Unknown account");
		const old = new Map(a.calendars.map((c) => [c.id, c]));
		a.calendars = items.map((c) => ({
			id: c.id,
			summary: c.summaryOverride ?? c.summary,
			color: c.backgroundColor,
			primary: c.primary,
			accessRole: c.accessRole,
			feed: old.get(c.id)?.feed
		}));
		// Calendars that disappeared from the account but are still on the mirror stay listed, so they can be turned off.
		for (const c of old.values()) if (c.feed && !a.calendars.some((x) => x.id === c.id)) a.calendars.push(c);
		await this.save(s);
		return a;
	}

	/** Mark a calendar as shown or hidden. Returns the feed key when shown. */
	async setShown(accountId: string, calendarId: string, shown: boolean): Promise<{ feed?: string; calendar: GoogleCalendar; account: GoogleAccount }> {
		const s = await this.load();
		const a = s.accounts.find((x) => x.id === accountId);
		const c = a?.calendars.find((x) => x.id === calendarId);
		if (!a || !c) throw new GoogleError("Unknown calendar");
		if (shown && !c.feed) c.feed = randomBytes(16).toString("hex");
		if (!shown) c.feed = undefined;
		await this.save(s);
		return { feed: c.feed, calendar: c, account: a };
	}

	async removeAccount(accountId: string): Promise<GoogleAccount | undefined> {
		const s = await this.load();
		const a = s.accounts.find((x) => x.id === accountId);
		if (!a) return undefined;
		const refresh = (await this.vault.reveal())[refreshName(accountId)];
		if (refresh) {
			// Best effort: also revoke RobinMirror's access on Google's side.
			await fetch(REVOKE_URL, { method: "POST", body: new URLSearchParams({ token: refresh }), signal: AbortSignal.timeout(10_000) }).catch(() => {});
		}
		await this.vault.delete(refreshName(accountId));
		this.accessTokens.delete(accountId);
		s.accounts = s.accounts.filter((x) => x.id !== accountId);
		await this.save(s);
		return a;
	}

	/** iCal text for a shown calendar: events from 30 days ago to a year ahead. */
	async feed(feedKey: string): Promise<string | undefined> {
		const cached = this.feedCache.get(feedKey);
		if (cached && Date.now() - cached.at < FEED_CACHE_MS) return cached.ics;
		try {
			return await this.fetchFeed(feedKey);
		} catch (e) {
			// Keep showing the last events we had rather than an empty calendar while Google is unreachable.
			if (cached) return cached.ics;
			throw e;
		}
	}

	private async fetchFeed(feedKey: string): Promise<string | undefined> {
		const s = await this.load();
		for (const a of s.accounts) {
			const c = a.calendars.find((x) => x.feed === feedKey);
			if (!c) continue;
			const now = Date.now();
			const events: GoogleEvent[] = [];
			let pageToken: string | undefined;
			do {
				const r = await this.api<{ items?: GoogleEvent[]; nextPageToken?: string; timeZone?: string }>(a.id, `/calendars/${encodeURIComponent(c.id)}/events`, {
					singleEvents: "true",
					orderBy: "startTime",
					timeMin: new Date(now - 30 * 86400_000).toISOString(),
					timeMax: new Date(now + 366 * 86400_000).toISOString(),
					maxResults: "2500",
					...(pageToken && { pageToken })
				});
				events.push(...(r.items ?? []));
				pageToken = r.nextPageToken;
			} while (pageToken && events.length < 10_000);
			const ics = toIcs(c.summary, events);
			this.feedCache.set(feedKey, { at: now, ics });
			return ics;
		}
		return undefined;
	}
}

export interface GoogleEvent {
	id: string;
	status?: string;
	summary?: string;
	description?: string;
	location?: string;
	start: { date?: string; dateTime?: string };
	end: { date?: string; dateTime?: string };
	updated?: string;
}

const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** Fold to 75 octets per RFC 5545. */
function fold(line: string): string {
	const out: string[] = [];
	let cur = "";
	for (const ch of line) {
		if (Buffer.byteLength(cur + ch) > (out.length ? 74 : 75)) {
			out.push(cur);
			cur = "";
		}
		cur += ch;
	}
	out.push(cur);
	return out.join("\r\n ");
}

const utc = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const day = (d: string) => d.replace(/-/g, "");

export function toIcs(name: string, events: GoogleEvent[]): string {
	const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//RobinMirror//Google Calendar feed//EN", "CALSCALE:GREGORIAN", `X-WR-CALNAME:${escapeText(name)}`];
	const stamp = utc(new Date().toISOString());
	for (const e of events) {
		if (e.status === "cancelled" || (!e.start?.date && !e.start?.dateTime)) continue;
		lines.push("BEGIN:VEVENT", `UID:${e.id}@google.robinmirror`, `DTSTAMP:${e.updated ? utc(e.updated) : stamp}`);
		if (e.start.date) {
			lines.push(`DTSTART;VALUE=DATE:${day(e.start.date)}`, `DTEND;VALUE=DATE:${day(e.end?.date ?? e.start.date)}`);
		} else {
			lines.push(`DTSTART:${utc(e.start.dateTime!)}`, `DTEND:${utc(e.end?.dateTime ?? e.start.dateTime!)}`);
		}
		lines.push(`SUMMARY:${escapeText(e.summary ?? "(busy)")}`);
		if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
		if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description.slice(0, 2000))}`);
		lines.push("END:VEVENT");
	}
	lines.push("END:VCALENDAR");
	return `${lines.map(fold).join("\r\n")}\r\n`;
}
