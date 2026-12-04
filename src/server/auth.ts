import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const SESSION_TTL_MS = 30 * 24 * 3600_000;

interface AuthFile {
	salt: string;
	hash: string;
}

const digest = (token: string) => createHash("sha256").update(token).digest("base64url");

/**
 * A single control-panel password, hashed with scrypt, plus sessions. Sessions are kept on disk
 * (only a hash of each token) so a restart or update doesn't sign everyone out.
 */
export class Auth {
	readonly file: string;
	readonly sessionsFile: string;
	private sessions = new Map<string, number>();
	constructor(stateDir: string) {
		this.file = join(stateDir, "auth.json");
		this.sessionsFile = join(stateDir, "sessions.json");
		try {
			const now = Date.now();
			for (const [k, exp] of Object.entries(JSON.parse(readFileSync(this.sessionsFile, "utf8")) as Record<string, number>)) {
				if (exp > now) this.sessions.set(k, exp);
			}
		} catch {}
	}

	private persist() {
		const tmp = `${this.sessionsFile}.tmp`;
		mkdir(dirname(this.sessionsFile), { recursive: true })
			.then(() => writeFile(tmp, JSON.stringify(Object.fromEntries(this.sessions)), { mode: 0o600 }))
			.then(() => rename(tmp, this.sessionsFile))
			.catch(() => {});
	}

	private async read(): Promise<AuthFile | undefined> {
		try {
			return JSON.parse(await readFile(this.file, "utf8"));
		} catch {
			return undefined;
		}
	}

	async isSetUp() {
		return (await this.read()) !== undefined;
	}

	async setPassword(password: string) {
		if (password.length < 8) throw new Error("Use at least 8 characters");
		const salt = randomBytes(16);
		const hash = await scrypt(password, salt, 64);
		await mkdir(dirname(this.file), { recursive: true });
		await writeFile(`${this.file}.tmp`, JSON.stringify({ salt: salt.toString("base64"), hash: hash.toString("base64") }), { mode: 0o600 });
		await rename(`${this.file}.tmp`, this.file);
		this.sessions.clear();
		this.persist();
	}

	async verify(password: string): Promise<boolean> {
		const a = await this.read();
		if (!a) return false;
		const hash = await scrypt(password, Buffer.from(a.salt, "base64"), 64);
		return timingSafeEqual(hash, Buffer.from(a.hash, "base64"));
	}

	createSession(): string {
		const token = randomBytes(32).toString("base64url");
		this.sessions.set(digest(token), Date.now() + SESSION_TTL_MS);
		this.persist();
		return token;
	}

	isValid(token: string | undefined): boolean {
		if (!token) return false;
		const exp = this.sessions.get(digest(token));
		if (!exp) return false;
		if (exp < Date.now()) {
			this.sessions.delete(digest(token));
			this.persist();
			return false;
		}
		return true;
	}

	endSession(token: string | undefined) {
		if (token && this.sessions.delete(digest(token))) this.persist();
	}
}
