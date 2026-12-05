import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Encrypted store for personal values (calendar links, API keys, bank tokens).
 * Values are encrypted with AES-256-GCM; the key lives in a separate file readable only by the
 * service user. Nothing here ever leaves the device.
 */

export const SECRET_NAME = /^SECRET_[A-Z0-9_]{1,80}$/;

interface Sealed {
	iv: string;
	tag: string;
	data: string;
	label?: string;
	/** What created it, e.g. "config" for values pulled out of module settings. */
	scope?: string;
	updatedAt: string;
}

interface VaultFile {
	version: 1;
	entries: Record<string, Sealed>;
}

export interface SecretInfo {
	name: string;
	label?: string;
	scope?: string;
	updatedAt: string;
}

export class Vault {
	readonly file: string;
	readonly keyFile: string;
	private key?: Buffer;

	constructor(opts: { stateDir: string; keyFile?: string }) {
		this.file = join(opts.stateDir, "vault.json");
		this.keyFile = opts.keyFile ?? join(opts.stateDir, "vault.key");
	}

	private async getKey(): Promise<Buffer> {
		if (this.key) return this.key;
		try {
			const k = Buffer.from((await readFile(this.keyFile, "utf8")).trim(), "base64");
			if (k.length !== 32) throw new Error(`${this.keyFile} is not a valid key`);
			return (this.key = k);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
		const k = randomBytes(32);
		await mkdir(dirname(this.keyFile), { recursive: true, mode: 0o700 });
		await writeFile(this.keyFile, k.toString("base64"), { mode: 0o600, flag: "wx" });
		return (this.key = k);
	}

	private async read(): Promise<VaultFile> {
		try {
			return JSON.parse(await readFile(this.file, "utf8"));
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: {} };
			throw e;
		}
	}

	private async write(v: VaultFile) {
		await mkdir(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		await writeFile(tmp, JSON.stringify(v, null, 2), { mode: 0o600 });
		await rename(tmp, this.file);
		await chmod(this.file, 0o600);
	}

	async list(): Promise<SecretInfo[]> {
		const v = await this.read();
		return Object.entries(v.entries)
			.map(([name, e]) => ({ name, label: e.label, scope: e.scope, updatedAt: e.updatedAt }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	async has(name: string) {
		return name in (await this.read()).entries;
	}

	async set(name: string, value: string, label?: string, scope?: string) {
		if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name: ${name}`);
		if (/[\r\n]/.test(value)) throw new Error("Values can't contain line breaks");
		const key = await this.getKey();
		const iv = randomBytes(12);
		const c = createCipheriv("aes-256-gcm", key, iv);
		c.setAAD(Buffer.from(name));
		const data = Buffer.concat([c.update(value, "utf8"), c.final()]);
		const v = await this.read();
		v.entries[name] = {
			iv: iv.toString("base64"),
			tag: c.getAuthTag().toString("base64"),
			data: data.toString("base64"),
			label: label ?? v.entries[name]?.label,
			scope: scope ?? v.entries[name]?.scope,
			updatedAt: new Date().toISOString()
		};
		await this.write(v);
	}

	/** Remove entries of a scope that are no longer used. */
	async prune(scope: string, keep: Set<string>): Promise<string[]> {
		const v = await this.read();
		const gone = Object.keys(v.entries).filter((n) => v.entries[n].scope === scope && !keep.has(n));
		if (gone.length === 0) return [];
		for (const n of gone) delete v.entries[n];
		await this.write(v);
		return gone;
	}

	async delete(name: string) {
		const v = await this.read();
		delete v.entries[name];
		await this.write(v);
	}

	/** Every entry with its value, for an encrypted backup. */
	async dump(): Promise<{ name: string; value: string; label?: string; scope?: string }[]> {
		const v = await this.read();
		const values = await this.reveal();
		return Object.entries(v.entries).map(([name, e]) => ({ name, value: values[name], label: e.label, scope: e.scope }));
	}

	/** Decrypt everything. Used to write MagicMirror²'s config.env and for backups. */
	async reveal(): Promise<Record<string, string>> {
		const v = await this.read();
		if (Object.keys(v.entries).length === 0) return {};
		const key = await this.getKey();
		const out: Record<string, string> = {};
		for (const [name, e] of Object.entries(v.entries)) {
			const d = createDecipheriv("aes-256-gcm", key, Buffer.from(e.iv, "base64"));
			d.setAAD(Buffer.from(name));
			d.setAuthTag(Buffer.from(e.tag, "base64"));
			out[name] = Buffer.concat([d.update(Buffer.from(e.data, "base64")), d.final()]).toString("utf8");
		}
		return out;
	}
}

/** Render a dotenv file that Node's process.loadEnvFile (used by MagicMirror²) reads back exactly. */
export function renderEnvFile(values: Record<string, string>, extra: Record<string, string> = {}): string {
	const lines = ["# Generated by RobinMirror from its encrypted store. Do not edit or share this file."];
	for (const [k, v] of Object.entries({ ...extra, ...values })) {
		const q = !v.includes("'") ? "'" : !v.includes('"') ? '"' : !v.includes("`") ? "`" : undefined;
		if (!q) throw new Error(`${k} contains every kind of quote and can't be written safely`);
		lines.push(`${k}=${q}${v}${q}`);
	}
	return `${lines.join("\n")}\n`;
}

export async function writeEnvFile(path: string, content: string) {
	const tmp = `${path}.tmp`;
	await writeFile(tmp, content, { mode: 0o600 });
	await rename(tmp, path);
	await chmod(path, 0o600);
}
