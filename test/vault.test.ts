import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { after, before, describe, it } from "node:test";
import { parseConfigJs } from "../src/server/mirror-config.ts";
import { extractSecrets, referencedSecrets } from "../src/server/secrets.ts";
import { renderEnvFile, Vault } from "../src/server/vault.ts";

describe("vault and secrets", () => {
	let dir: string;
	before(async () => (dir = await mkdtemp(join(tmpdir(), "rm-vault-"))));
	after(async () => rm(dir, { recursive: true, force: true }));

	it("encrypts values at rest and decrypts them back", async () => {
		const v = new Vault({ stateDir: dir });
		await v.set("SECRET_TEST", "https://calendar.example/private/abc.ics", "Test");
		const raw = await readFile(join(dir, "vault.json"), "utf8");
		assert.ok(!raw.includes("calendar.example"), "plaintext must not be on disk");
		assert.equal((await stat(join(dir, "vault.key"))).mode & 0o777, 0o600);
		assert.equal((await stat(join(dir, "vault.json"))).mode & 0o777, 0o600);
		assert.deepEqual(await new Vault({ stateDir: dir }).reveal(), { SECRET_TEST: "https://calendar.example/private/abc.ics" });
	});

	it("rejects tampered entries", async () => {
		const v = new Vault({ stateDir: dir });
		const file = join(dir, "vault.json");
		const data = JSON.parse(await readFile(file, "utf8"));
		data.entries.SECRET_OTHER = data.entries.SECRET_TEST; // copied ciphertext under another name
		await (await import("node:fs/promises")).writeFile(file, JSON.stringify(data));
		await assert.rejects(v.reveal());
		await v.delete("SECRET_OTHER");
	});

	it("moves calendar links and secret fields out of the config", async () => {
		const v = new Vault({ stateDir: dir });
		const cfg = parseConfigJs(`module.exports = { modules: [
			{ module: "calendar", config: { calendars: [{ name: "Family", url: "https://cal.example/a.ics" }, { url: "\${SECRET_TEST}" }] } },
			{ module: "weather", config: { apiKey: "k-123", lat: 1 } }
		] };`);
		const stored = await extractSecrets(cfg, v);
		assert.equal(stored.length, 2);
		assert.ok(!JSON.stringify(cfg).includes("cal.example"));
		assert.ok(!JSON.stringify(cfg).includes("k-123"));
		const refs = referencedSecrets(cfg);
		assert.ok(refs.has("SECRET_TEST"));
		const all = await v.reveal();
		for (const n of stored) assert.ok(n in all);
		assert.deepEqual(await v.prune("config", refs), [], "values still in use are kept");
		assert.deepEqual((await v.prune("config", new Set())).sort(), stored.sort(), "unused values are removed");
		assert.ok("SECRET_TEST" in (await v.reveal()), "values from other scopes are left alone");
	});

	it("writes an env file that Node reads back exactly", () => {
		const values = { SECRET_A: "https://x.example/?a=1&b='2'", SECRET_B: 'say "hi"', SECRET_C: "plain#hash value" };
		assert.deepEqual(parseEnv(renderEnvFile(values)), values);
	});
});
