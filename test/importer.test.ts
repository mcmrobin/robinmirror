import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Importer } from "../src/server/importer.ts";
import type { MirrorConfig } from "../src/server/mirror-config.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });

describe("Bringing over an existing MagicMirror²", () => {
	let dir: string;
	let src: string;
	let dest: string;
	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "rm-import-"));
		src = join(dir, "old", "MagicMirror");
		dest = join(dir, "new");
		await mkdir(join(src, "config"), { recursive: true });
		await mkdir(join(dest, "config"), { recursive: true });
		await mkdir(join(dest, "modules"), { recursive: true });
		await writeFile(join(src, "package.json"), JSON.stringify({ name: "magicmirror", version: "2.38.0" }));
		await writeFile(
			join(src, "config", "config.js"),
			`let config = { address: "0.0.0.0", port: 3000, ipWhitelist: [], language: "en", modules: [
				{ module: "clock", position: "top_left" },
				{ module: "MMM-Used", position: "top_right", config: { token: "\${TOKEN}" } },
				{ module: "weather", position: "top_right", config: { themeDir: "../../../modules/MMT-Theme/" } }
			] }; if (typeof module !== "undefined") module.exports = config;`
		);
		await writeFile(join(src, "config", "config.env"), "TOKEN=abc123\n");
		await writeFile(join(src, "config", "custom.css"), ".clock { color: red }");
		// A git checkout with an ignored sign-in file and a local edit.
		const used = join(src, "modules", "MMM-Used");
		await mkdir(used, { recursive: true });
		await writeFile(join(used, "MMM-Used.js"), "// v1\n");
		await writeFile(join(used, ".gitignore"), "token.json\nnode_modules\n");
		git(used, "init", "-q");
		git(used, "add", ".");
		git(used, "commit", "-qm", "v1");
		await writeFile(join(used, "MMM-Used.js"), "// v1 with a local edit\n");
		await writeFile(join(used, "token.json"), '{"refresh_token":"r"}');
		await writeFile(join(used, "credentials.json"), JSON.stringify({ installed: { client_id: "id.apps.googleusercontent.com", client_secret: "s" } }));
		await mkdir(join(src, "modules", "MMT-Theme"), { recursive: true });
		await writeFile(join(src, "modules", "MMT-Theme", "theme.css"), "x");
		await mkdir(join(src, "modules", "MMM-Unused"), { recursive: true });
	});
	after(() => rm(dir, { recursive: true, force: true }));

	it("finds the modules the display uses and copies them with their private files", async () => {
		const imp = new Importer({ mmDir: dest });
		const p = await imp.preview({ kind: "local", dir: src });
		assert.equal(p.version, "2.38.0");
		const used = p.modules.filter((m) => m.used).map((m) => m.name).sort();
		assert.deepEqual(used, ["MMM-Used", "MMT-Theme"]);
		const u = p.modules.find((m) => m.name === "MMM-Used")!;
		assert.equal(u.changed, 1);
		assert.deepEqual(u.localFiles.sort(), ["credentials.json", "token.json"]);
		assert.ok(p.googleClient);
		assert.equal(p.envValues, 1);

		const pending = imp.take(p.id);
		for (const m of used) await imp.copyModule(pending, m);
		const target = join(dest, "modules", "MMM-Used");
		assert.equal(await readFile(join(target, "MMM-Used.js"), "utf8"), "// v1 with a local edit\n");
		assert.equal((await stat(join(target, "token.json"))).mode & 0o777, 0o600);
		assert.ok(existsSync(join(dest, "modules", "MMT-Theme", "theme.css")));
		assert.ok(!existsSync(join(dest, "modules", "MMM-Unused")));
		assert.deepEqual(await imp.googleClient(pending), { clientId: "id.apps.googleusercontent.com", clientSecret: "s" });

		await imp.copyCustomCss(pending);
		assert.match(await readFile(join(dest, "config", "custom.css"), "utf8"), /red/);

		const current: MirrorConfig = { version: 1, settings: { address: "localhost", port: 8080, ipWhitelist: ["127.0.0.1"] }, modules: [] };
		const cfg = imp.buildConfig(pending, current);
		assert.equal(cfg.settings.port, 8080, "keeps this mirror's network settings");
		assert.deepEqual(cfg.settings.ipWhitelist, ["127.0.0.1"]);
		assert.equal(cfg.settings.language, "en");
		assert.equal(cfg.modules.length, 3);
		assert.deepEqual(cfg.modules[1].config, { token: "${SECRET_TOKEN}" });
		assert.deepEqual(imp.envValues(pending), { SECRET_TOKEN: "abc123" });
	});

	it("explains a folder that isn't a MagicMirror²", async () => {
		const imp = new Importer({ mmDir: dest });
		await assert.rejects(imp.preview({ kind: "local", dir }), /isn't a MagicMirror² folder/);
	});
});
