import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { run } from "../updater/exec.ts";
import type { StateStore } from "../updater/state.ts";
import type { ConfigService } from "./config-service.ts";
import { DRIVE_ACCOUNT, GoogleError, type GoogleCalendars } from "./google.ts";
import type { Importer } from "./importer.ts";
import { HEALTH_MODULE, type MirrorConfig } from "./mirror-config.ts";

/**
 * Backups of everything that makes this mirror yours (layout, settings, custom.css, the add-on
 * modules with their versions, local changes and sign-in files, and the encrypted store), kept in
 * the owner's Google Drive. A backup is encrypted on this device with a key made from the
 * control-panel password before it is uploaded, so Google only ever holds unreadable data.
 */

export interface ModuleSnapshot {
	name: string;
	url?: string;
	branch?: string;
	commit?: string;
	/** `git diff` of local changes to the module's own files. */
	patch?: string;
	/** Files that aren't part of the module's repository (sign-ins, keys, caches), base64. */
	files: Record<string, string>;
}

export interface BackupBundle {
	format: "robinmirror-backup";
	version: 1;
	createdAt: string;
	device: string;
	mirror: MirrorConfig;
	vault: { name: string; value: string; label?: string; scope?: string }[];
	google: unknown;
	customCss?: string;
	modules: ModuleSnapshot[];
	pinned: string[];
	notes: string[];
}

interface Envelope {
	format: "robinmirror-backup";
	version: 1;
	createdAt: string;
	device: string;
	kdf: { name: "scrypt"; salt: string; N: number; r: number; p: number };
	iv: string;
	tag: string;
	data: string;
}

export interface DriveBackup {
	id: string;
	name: string;
	createdAt: string;
	device?: string;
	size?: number;
}

interface BackupState {
	salt?: string;
	lastHash?: string;
	lastBackupAt?: string;
	lastError?: string;
	folderId?: string;
}

const KEY_NAME = "SECRET_BACKUP_KEY";
/** Never put into a backup: this device's own backup key and Drive sign-in. */
const LOCAL_ONLY = new Set([KEY_NAME, `SECRET_GOOGLE_REFRESH_${DRIVE_ACCOUNT.toUpperCase()}`]);
const KDF = { N: 2 ** 15, r: 8, p: 1 };
const AAD = Buffer.from("robinmirror-backup-v1");
const FOLDER_NAME = "RobinMirror backups";
const KEEP = 20;
const MAX_FILE = 2 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024;
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,createdTime,size,appProperties";

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) =>
		scryptCb(password, salt, 32, { ...KDF, maxmem: 128 * KDF.N * KDF.r * 2 }, (e, k) => (e ? reject(e) : resolve(k)))
	);
}

export function sealBundle(bundle: BackupBundle, key: Buffer, salt: Buffer): Buffer {
	const iv = randomBytes(12);
	const c = createCipheriv("aes-256-gcm", key, iv);
	c.setAAD(AAD);
	const data = Buffer.concat([c.update(gzipSync(JSON.stringify(bundle))), c.final()]);
	const env: Envelope = {
		format: "robinmirror-backup",
		version: 1,
		createdAt: bundle.createdAt,
		device: bundle.device,
		kdf: { name: "scrypt", salt: salt.toString("base64"), ...KDF },
		iv: iv.toString("base64"),
		tag: c.getAuthTag().toString("base64"),
		data: data.toString("base64")
	};
	return Buffer.from(JSON.stringify(env));
}

export class WrongPasswordError extends Error {}

export async function openBundle(file: Buffer, password: string): Promise<{ bundle: BackupBundle; salt: Buffer }> {
	let env: Envelope;
	try {
		env = JSON.parse(file.toString("utf8"));
	} catch {
		throw new Error("That isn't a RobinMirror backup");
	}
	if (env.format !== "robinmirror-backup" || env.version !== 1 || env.kdf?.name !== "scrypt") throw new Error("That isn't a RobinMirror backup this version can read");
	const salt = Buffer.from(env.kdf.salt, "base64");
	const key = await new Promise<Buffer>((resolve, reject) =>
		scryptCb(password, salt, 32, { N: env.kdf.N, r: env.kdf.r, p: env.kdf.p, maxmem: 128 * env.kdf.N * env.kdf.r * 2 }, (e, k) => (e ? reject(e) : resolve(k)))
	);
	try {
		const d = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
		d.setAAD(AAD);
		d.setAuthTag(Buffer.from(env.tag, "base64"));
		const plain = Buffer.concat([d.update(Buffer.from(env.data, "base64")), d.final()]);
		return { bundle: JSON.parse(gunzipSync(plain).toString("utf8")), salt };
	} catch {
		throw new WrongPasswordError("That password doesn't open this backup. Use the control-panel password of the mirror that made it.");
	}
}

/** Snapshot one installed module: where it comes from, local changes and the files that are only here. */
export async function snapshotModule(dir: string, name: string, budget: { left: number; notes: string[] }): Promise<ModuleSnapshot> {
	const snap: ModuleSnapshot = { name, files: {} };
	let paths: string[];
	const remote = existsSync(join(dir, ".git"))
		? (await run("git", ["remote", "get-url", "origin"], { cwd: dir, allowFail: true })).stdout.trim()
		: "";
	// Only modules that can be downloaded again are stored as a link plus changes; others are stored whole.
	if (/^https:\/\//.test(remote)) {
		const git = (args: string[]) => run("git", args, { cwd: dir, allowFail: true }).then((r) => (r.code === 0 ? r.stdout : ""));
		snap.url = (await git(["remote", "get-url", "origin"])).trim() || undefined;
		snap.branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim() || undefined;
		snap.commit = (await git(["rev-parse", "HEAD"])).trim() || undefined;
		snap.patch = (await git(["diff", "HEAD", "--binary"])) || undefined;
		paths = (await git(["ls-files", "--others", "-z"])).split("\0").filter(Boolean);
	} else {
		paths = [];
		const walk = async (d: string) => {
			for (const e of await readdir(d, { withFileTypes: true })) {
				if (e.name === "node_modules" || e.name === ".git") continue;
				const p = join(d, e.name);
				if (e.isDirectory()) await walk(p);
				else if (e.isFile()) paths.push(relative(dir, p));
			}
		};
		await walk(dir);
	}
	for (const f of paths) {
		if (f.split("/").includes("node_modules")) continue;
		const full = join(dir, f);
		const st = await lstat(full).catch(() => undefined);
		if (!st?.isFile()) continue;
		if (st.size > MAX_FILE || st.size > budget.left) {
			budget.notes.push(`${name}/${f} is too large to back up (${Math.round(st.size / 1024)} KB)`);
			continue;
		}
		budget.left -= st.size;
		snap.files[f] = (await readFile(full)).toString("base64");
	}
	return snap;
}

export interface BackupDeps {
	stateDir: string;
	mmDir: string;
	svc: ConfigService;
	google: GoogleCalendars;
	importer: Importer;
	updateState: StateStore;
}

export class Backups {
	readonly file: string;
	private recent?: { password: string; until: number };
	private running?: Promise<unknown>;

	private o: BackupDeps;

	constructor(o: BackupDeps) {
		this.o = o;
		this.file = join(o.stateDir, "backup.json");
	}

	private async state(): Promise<BackupState> {
		try {
			return JSON.parse(await readFile(this.file, "utf8"));
		} catch {
			return {};
		}
	}

	private async saveState(patch: Partial<BackupState>) {
		const s = { ...(await this.state()), ...patch };
		await mkdir(dirname(this.file), { recursive: true });
		await writeFile(`${this.file}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
		await rename(`${this.file}.tmp`, this.file);
	}

	/**
	 * Called with the control-panel password when someone sets it or signs in. Makes the backup key
	 * the first time, and keeps the password in memory for a short while so a restore right after
	 * setting up a new mirror doesn't have to ask for it again.
	 */
	async rememberPassword(password: string) {
		this.recent = { password, until: Date.now() + 30 * 60_000 };
		const s = await this.state();
		if (s.salt && (await this.o.svc.vault.has(KEY_NAME))) return;
		const salt = s.salt ? Buffer.from(s.salt, "base64") : randomBytes(16);
		const key = await deriveKey(password, salt);
		await this.o.svc.vault.set(KEY_NAME, key.toString("base64"), "Backup encryption key (from the control-panel password)", "backup");
		await this.saveState({ salt: salt.toString("base64") });
	}

	private recentPassword() {
		return this.recent && this.recent.until > Date.now() ? this.recent.password : undefined;
	}

	async status() {
		const g = await this.o.google.status();
		const s = await this.state();
		return {
			clientConfigured: g.clientConfigured,
			drive: g.drive,
			keyReady: !!s.salt && (await this.o.svc.vault.has(KEY_NAME)),
			lastBackupAt: s.lastBackupAt,
			lastError: s.lastError
		};
	}

	async snapshot(): Promise<BackupBundle> {
		const notes: string[] = [];
		const budget = { left: MAX_TOTAL, notes };
		const modules: ModuleSnapshot[] = [];
		const modsDir = join(this.o.mmDir, "modules");
		for (const e of await readdir(modsDir, { withFileTypes: true }).catch(() => [])) {
			if (!e.isDirectory() || e.name === "default" || e.name === HEALTH_MODULE || e.name.startsWith(".")) continue;
			modules.push(await snapshotModule(join(modsDir, e.name), e.name, budget));
		}
		const vault = (await this.o.svc.vault.dump()).filter((x) => !LOCAL_ONLY.has(x.name));
		const google = JSON.parse(await readFile(this.o.google.file, "utf8").catch(() => "{}"));
		delete google.drive;
		return {
			format: "robinmirror-backup",
			version: 1,
			createdAt: new Date().toISOString(),
			device: hostname(),
			mirror: await this.o.svc.load(),
			vault,
			google,
			customCss: await readFile(join(this.o.mmDir, "config", "custom.css"), "utf8").catch(() => undefined),
			modules,
			pinned: (await this.o.updateState.load()).pinned,
			notes
		};
	}

	private static hash(b: BackupBundle) {
		const { createdAt: _c, ...rest } = b;
		return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
	}

	// ---- Google Drive ----

	private async drive(path: string, init: RequestInit & { raw?: boolean } = {}): Promise<Response> {
		const token = await this.o.google.driveToken();
		const res = await fetch(path.startsWith("https://") ? path : `${DRIVE}${path}`, {
			...init,
			headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(60_000)
		});
		if (res.ok) return res;
		const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] } };
		const reasons = [...(body.error?.errors ?? []), ...(body.error?.details ?? [])].map((e) => e.reason);
		if (reasons.includes("accessNotConfigured") || reasons.includes("SERVICE_DISABLED")) {
			const project = body.error?.message?.match(/project (\d+)/)?.[1];
			throw new GoogleError(
				`The Google Drive API is turned off for your Google project. Turn it on at https://console.cloud.google.com/apis/library/drive.googleapis.com${project ? `?project=${project}` : ""}, wait a minute, then try again.`
			);
		}
		if (res.status === 401) {
			await this.o.google.markDriveReconnect();
			throw new GoogleError("Google Drive sign-in expired. Connect Google Drive again.", true);
		}
		if (reasons.includes("insufficientPermissions") || reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || /insufficient authentication scopes/i.test(body.error?.message ?? "")) {
			await this.o.google.markDriveReconnect();
			throw new GoogleError("Google didn't give RobinMirror access to Drive. Connect again, and on Google's page tick the box for Google Drive files.", true);
		}
		throw new GoogleError(`Google Drive said: ${body.error?.message ?? res.status}`);
	}

	private async folder(create: boolean): Promise<string | undefined> {
		const s = await this.state();
		if (s.folderId) {
			const ok = await this.drive(`/files/${s.folderId}?fields=id,trashed`).then((r) => r.json()).catch(() => undefined);
			if (ok && !(ok as { trashed?: boolean }).trashed) return s.folderId;
		}
		const q = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
		const found = (await (await this.drive(`/files?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive`)).json()) as { files: { id: string }[] };
		let id = found.files[0]?.id;
		if (!id && create) {
			const r = await this.drive("/files?fields=id", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" })
			});
			id = ((await r.json()) as { id: string }).id;
		}
		if (id) await this.saveState({ folderId: id });
		return id;
	}

	async list(): Promise<DriveBackup[]> {
		const folder = await this.folder(false);
		if (!folder) return [];
		const q = `'${folder}' in parents and trashed=false`;
		const r = (await (
			await this.drive(`/files?q=${encodeURIComponent(q)}&orderBy=createdTime desc&pageSize=100&fields=files(id,name,createdTime,size,appProperties)`)
		).json()) as { files: { id: string; name: string; createdTime: string; size?: string; appProperties?: Record<string, string> }[] };
		return r.files
			.filter((f) => f.appProperties?.robinmirror === "backup")
			.map((f) => ({ id: f.id, name: f.name, createdAt: f.appProperties?.createdAt ?? f.createdTime, device: f.appProperties?.device, size: f.size ? Number(f.size) : undefined }));
	}

	/** Upload a backup if anything changed since the last one (or always, when forced). */
	async backup(force = false): Promise<{ uploaded: boolean; notes: string[] }> {
		if (this.running) await this.running.catch(() => {});
		const job = this.doBackup(force);
		this.running = job;
		try {
			return await job;
		} finally {
			this.running = undefined;
		}
	}

	private async doBackup(force: boolean) {
		const s = await this.state();
		const keyB64 = (await this.o.svc.vault.reveal())[KEY_NAME];
		if (!s.salt || !keyB64) throw new Error("Sign out and back in once so RobinMirror can make the backup key from your password");
		const bundle = await this.snapshot();
		const hash = Backups.hash(bundle);
		if (!force && hash === s.lastHash) return { uploaded: false, notes: [] };
		try {
			const sealed = sealBundle(bundle, Buffer.from(keyB64, "base64"), Buffer.from(s.salt, "base64"));
			const folder = (await this.folder(true))!;
			const name = `robinmirror-${bundle.device}-${bundle.createdAt.replace(/[:.]/g, "-")}.rmbackup`;
			const meta = {
				name,
				parents: [folder],
				mimeType: "application/octet-stream",
				appProperties: { robinmirror: "backup", device: bundle.device, createdAt: bundle.createdAt }
			};
			const boundary = `rm${randomBytes(12).toString("hex")}`;
			const body = Buffer.concat([
				Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: application/octet-stream\r\n\r\n`),
				sealed,
				Buffer.from(`\r\n--${boundary}--`)
			]);
			await this.drive(UPLOAD, { method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}` }, body });
			await this.saveState({ lastHash: hash, lastBackupAt: bundle.createdAt, lastError: undefined });
			// Keep the newest ones.
			const all = await this.list();
			for (const old of all.slice(KEEP)) await this.drive(`/files/${old.id}`, { method: "DELETE" }).catch(() => {});
			return { uploaded: true, notes: bundle.notes };
		} catch (e) {
			await this.saveState({ lastError: (e as Error).message });
			throw e;
		}
	}

	/** Background backups: quietly does nothing until Drive and the key are set up. */
	async auto() {
		const st = await this.status();
		if (!st.drive || st.drive.needsReconnect || !st.keyReady) return;
		await this.backup(false).catch(() => {});
	}

	/** Download and open a backup. Uses the given password, or the one entered at the last sign-in. */
	async open(id: string, password?: string): Promise<BackupBundle> {
		if (!/^[\w-]+$/.test(id)) throw new Error("Unknown backup");
		const file = Buffer.from(await (await this.drive(`/files/${id}?alt=media`)).arrayBuffer());
		const pw = password || this.recentPassword();
		if (!pw) throw new WrongPasswordError("Enter the control-panel password of the mirror that made this backup.");
		const { bundle, salt } = await openBundle(file, pw);
		// From now on this mirror's backups use the same password and salt, so either mirror can open them.
		const key = await deriveKey(pw, salt);
		await this.o.svc.vault.set(KEY_NAME, key.toString("base64"), "Backup encryption key (from the control-panel password)", "backup");
		await this.saveState({ salt: salt.toString("base64"), lastHash: undefined });
		return bundle;
	}

	/** Put back everything but the layout (the caller applies that with a health check). */
	async restoreParts(b: BackupBundle, log: (s: string) => void): Promise<string[]> {
		const notes = [...b.notes];
		for (const e of b.vault) if (!LOCAL_ONLY.has(e.name)) await this.o.svc.vault.set(e.name, e.value, e.label, e.scope);
		await this.o.google.restoreState(b.google);
		const us = await this.o.updateState.load();
		us.pinned = [...new Set([...us.pinned, ...b.pinned])];
		await this.o.updateState.save(us);
		for (const m of b.modules) {
			const isGit = !!(m.url && m.commit);
			const r = await this.o.importer.installModule(
				m.name,
				m,
				async (dir) => {
					if (m.patch && existsSync(join(dir, ".git"))) {
						const patchFile = join(dir, ".rm-restore.patch");
						await writeFile(patchFile, m.patch);
						const ok = await run("git", ["apply", "--whitespace=nowarn", patchFile], { cwd: dir, allowFail: true });
						await rm(patchFile, { force: true });
						if (ok.code !== 0) notes.push(`${m.name}: its local changes didn't apply to this version, so it runs without them`);
					}
					for (const [f, b64] of Object.entries(m.files)) {
						const target = join(dir, f);
						if (relative(dir, target).startsWith("..")) continue;
						await mkdir(dirname(target), { recursive: true });
						await writeFile(target, Buffer.from(b64, "base64"));
					}
				},
				isGit ? Object.keys(m.files) : [],
				log
			);
			notes.push(...r.notes);
		}
		if (b.customCss !== undefined) await writeFile(join(this.o.mmDir, "config", "custom.css"), b.customCss);
		return notes;
	}
}
