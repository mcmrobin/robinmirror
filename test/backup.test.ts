import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Backups, openBundle, sealBundle } from "../src/server/backup.ts";
import { ConfigService } from "../src/server/config-service.ts";
import { Importer } from "../src/server/importer.ts";
import { StateStore } from "../src/updater/state.ts";

/** A tiny in-memory Google Drive, enough for the calls backups make. */
function fakeDrive() {
	const files = new Map<string, { name: string; parents?: string[]; mimeType?: string; appProperties?: Record<string, string>; data?: Buffer; createdTime: string }>();
	let n = 0;
	const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
	const handler = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (url.pathname.startsWith("/upload/drive/v3/files")) {
			const body = Buffer.from(init!.body as Buffer);
			const boundary = String((init!.headers as Record<string, string>)["content-type"]).split("boundary=")[1];
			const parts = body.toString("latin1").split(`--${boundary}`);
			const meta = JSON.parse(parts[1].split("\r\n\r\n")[1]);
			const start = body.indexOf("\r\n\r\n", body.indexOf(`--${boundary}`, body.indexOf(`--${boundary}`) + 1)) + 4;
			const end = body.lastIndexOf(`\r\n--${boundary}--`);
			const id = `f${++n}`;
			files.set(id, { ...meta, data: body.subarray(start, end), createdTime: new Date(Date.now() + n).toISOString() });
			return json({ id });
		}
		const m = url.pathname.match(/^\/drive\/v3\/files\/?([\w-]*)$/);
		if (!m) return json({ error: { message: "not found" } }, 404);
		const id = m[1];
		if (!id && method === "POST") {
			const meta = JSON.parse(String(init!.body));
			const nid = `f${++n}`;
			files.set(nid, { ...meta, createdTime: new Date().toISOString() });
			return json({ id: nid });
		}
		if (!id) {
			const q = url.searchParams.get("q") ?? "";
			const list = [...files.entries()]
				.filter(([, f]) => {
					const name = q.match(/name='([^']+)'/)?.[1];
					const parent = q.match(/'([\w-]+)' in parents/)?.[1];
					return (!name || f.name === name) && (!parent || f.parents?.includes(parent));
				})
				.sort((a, b) => b[1].createdTime.localeCompare(a[1].createdTime))
				.map(([fid, f]) => ({ id: fid, name: f.name, createdTime: f.createdTime, size: String(f.data?.length ?? 0), appProperties: f.appProperties }));
			return json({ files: list });
		}
		const f = files.get(id);
		if (!f) return json({ error: { message: "gone" } }, 404);
		if (method === "DELETE") {
			files.delete(id);
			return new Response(null, { status: 204 });
		}
		if (url.searchParams.get("alt") === "media") return new Response(f.data ? new Uint8Array(f.data) : null);
		return json({ id, trashed: false });
	};
	return { files, handler };
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });

describe("Google Drive backups", () => {
	let dir: string;
	const realFetch = globalThis.fetch;
	const drive = fakeDrive();
	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "rm-backup-"));
		globalThis.fetch = drive.handler as typeof fetch;
	});
	after(async () => {
		globalThis.fetch = realFetch;
		await rm(dir, { recursive: true, force: true });
	});

	async function mirror(name: string) {
		const stateDir = join(dir, name, "state");
		const mmDir = join(dir, name, "MagicMirror");
		await mkdir(join(mmDir, "config"), { recursive: true });
		await mkdir(join(mmDir, "modules"), { recursive: true });
		const svc = new ConfigService({ stateDir, mmDir });
		const googleFile = join(stateDir, "google.json");
		const restored: unknown[] = [];
		const google = {
			file: googleFile,
			status: async () => ({ clientConfigured: true, accounts: [], drive: { email: "me@example.com", connectedAt: "" } }),
			driveToken: async () => "token",
			restoreState: async (s: unknown) => void restored.push(s)
		};
		const backups = new Backups({ stateDir, mmDir, svc, google: google as never, importer: new Importer({ mmDir }), updateState: new StateStore(join(stateDir, "updates.json")) });
		return { stateDir, mmDir, svc, backups, restored };
	}

	it("encrypts with the password and refuses a wrong one", async () => {
		const bundle = { format: "robinmirror-backup", version: 1, createdAt: "x", device: "d", notes: [] } as never;
		const salt = Buffer.alloc(16, 1);
		const { scryptSync } = await import("node:crypto");
		const key = scryptSync("pw-1234", salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
		const sealed = sealBundle(bundle, key, salt);
		assert.ok(!sealed.toString().includes('"device":"d","notes"'), "contents are not readable");
		assert.equal((await openBundle(sealed, "pw-1234")).bundle.device, "d");
		await assert.rejects(openBundle(sealed, "nope"), /doesn't open this backup/);
	});

	it("backs up a mirror and restores it on another with the same password", async () => {
		const a = await mirror("a");
		await writeFile(join(a.mmDir, "config", "config.js"), `let config = { language: "en", modules: [{ module: "clock", position: "top_left" }, { module: "MMM-Thing", position: "top_right", config: { apiKey: "k" } }] }; if (typeof module !== "undefined") module.exports = config;`);
		await writeFile(join(a.mmDir, "config", "custom.css"), "body { color: red }");
		const thing = join(a.mmDir, "modules", "MMM-Thing");
		await mkdir(thing);
		await writeFile(join(thing, "MMM-Thing.js"), "// thing");
		await writeFile(join(thing, "token.json"), '{"t":1}');
		await a.svc.load();
		await a.svc.vault.set("SECRET_X", "private value", "x", "config");
		await a.backups.rememberPassword("pw-1234");
		assert.equal((await a.backups.backup()).uploaded, true);
		assert.equal((await a.backups.backup()).uploaded, false, "nothing changed, nothing uploaded");
		const stored = [...drive.files.values()].find((f) => f.appProperties?.robinmirror === "backup")!;
		assert.ok(!stored.data!.toString().includes("private value"));

		const b = await mirror("b");
		await b.backups.rememberPassword("pw-1234");
		const [latest] = await b.backups.list();
		assert.ok(latest);
		const bundle = await b.backups.open(latest.id);
		assert.equal(bundle.mirror.modules.length, 2);
		await b.backups.restoreParts(bundle, () => {});
		assert.equal(await readFile(join(b.mmDir, "modules", "MMM-Thing", "MMM-Thing.js"), "utf8"), "// thing");
		assert.ok(existsSync(join(b.mmDir, "modules", "MMM-Thing", "token.json")));
		assert.equal(await readFile(join(b.mmDir, "config", "custom.css"), "utf8"), "body { color: red }");
		assert.equal((await b.svc.vault.reveal()).SECRET_X, "private value");
	});

	it("keeps a git module as a link plus its local files", async () => {
		const c = await mirror("c");
		await writeFile(join(c.mmDir, "config", "config.js"), `let config = { modules: [] }; if (typeof module !== "undefined") module.exports = config;`);
		const mod = join(c.mmDir, "modules", "MMM-Git");
		await mkdir(mod);
		await writeFile(join(mod, "a.js"), "1");
		await writeFile(join(mod, ".gitignore"), "secret.json\n");
		git(mod, "init", "-q");
		git(mod, "add", ".");
		git(mod, "commit", "-qm", "1");
		git(mod, "remote", "add", "origin", "https://example.invalid/MMM-Git.git");
		await writeFile(join(mod, "a.js"), "2");
		await writeFile(join(mod, "secret.json"), "{}");
		const snap = (await c.backups.snapshot()).modules.find((m) => m.name === "MMM-Git")!;
		assert.equal(snap.url, "https://example.invalid/MMM-Git.git");
		assert.match(snap.patch ?? "", /\+2/);
		assert.deepEqual(Object.keys(snap.files), ["secret.json"]);
		assert.ok((await stat(join(mod, "a.js"))).isFile());
	});
});
