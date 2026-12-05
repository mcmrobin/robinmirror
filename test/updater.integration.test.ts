/**
 * End-to-end check of the updater against a real MagicMirror² (the dev sandbox, copied to a temp dir).
 * A local git repo plays the part of a third-party module: one good update, one broken update.
 * Run scripts/dev/setup.sh first.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { HttpHealthCheck } from "../src/updater/health.ts";
import { PidfileMirror } from "../src/updater/process.ts";
import { StateStore } from "../src/updater/state.ts";
import { isPlan } from "../src/updater/targets.ts";
import { Updater } from "../src/updater/updater.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SANDBOX = join(ROOT, ".dev/MagicMirror");
const NODE = join(ROOT, ".dev/node/bin/node");
// Override with RM_TEST_PORT if this port is taken on your machine.
const PORT = Number(process.env.RM_TEST_PORT ?? 28_080);
const MOD = "MMM-RmTest";

const sh = (cwd: string, cmd: string, ...args: string[]) =>
	execFileSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim();

const frontend = (text: string) => `Module.register("${MOD}", { getDom() { const d = document.createElement("div"); d.innerText = ${JSON.stringify(text)}; return d; } });\n`;
const goodHelper = `const NodeHelper = require("node_helper");\nmodule.exports = NodeHelper.create({ start() { console.log("${MOD} helper started"); } });\n`;
const brokenHelper = `const NodeHelper = require("node_helper");\nmodule.exports = NodeHelper.create({ start() { require("a-package-that-does-not-exist"); } });\n`;

describe("updater against a real MagicMirror²", { skip: !existsSync(SANDBOX) && "run scripts/dev/setup.sh first" }, () => {
	let tmp: string, mm: string, upstream: string, work: string, mirror: PidfileMirror, updater: Updater, store: StateStore;

	async function publish(helper: string, text: string, msg: string): Promise<string> {
		await writeFile(join(work, `${MOD}.js`), frontend(text));
		await writeFile(join(work, "node_helper.js"), helper);
		sh(work, "git", "add", "-A");
		sh(work, "git", "commit", "-qm", msg);
		sh(work, "git", "push", "-q", "origin", "HEAD:main");
		return sh(work, "git", "rev-parse", "HEAD");
	}
	const moduleHead = () => sh(join(mm, "modules", MOD), "git", "rev-parse", "HEAD");

	before(async () => {
		tmp = await mkdtemp(join(tmpdir(), "robinmirror-it-"));
		mm = join(tmp, "MagicMirror");
		execFileSync("cp", ["-a", "--reflink=auto", SANDBOX, mm]);
		await rm(join(mm, "modules"), { recursive: true, force: true });
		await mkdir(join(mm, "modules"));

		upstream = join(tmp, "upstream.git");
		work = join(tmp, "work");
		sh(tmp, "git", "init", "-q", "--bare", "-b", "main", upstream);
		sh(tmp, "git", "clone", "-q", upstream, work);
		sh(work, "git", "checkout", "-q", "-b", "main");
		await publish(goodHelper, "version 1", "v1");
		sh(join(mm, "modules"), "git", "clone", "-q", upstream, MOD);

		const config = await readFile(join(mm, "config/config.js"), "utf8");
		await writeFile(
			join(mm, "config/config.js"),
			config
				.replace(/("?port"?):\s*8080/, `$1: ${PORT}`)
				.replace(/("?modules"?):\s*\[/, `$1: [\n\t\t{ module: "${MOD}", position: "middle_center" },`)
		);

		mirror = new PidfileMirror({ mmDir: mm, pidFile: join(tmp, "mm.pid"), logFile: join(tmp, "mm.log"), nodeBin: NODE });
		store = new StateStore(join(tmp, "state/updates.json"));
		const health = new HttpHealthCheck({ url: `http://localhost:${PORT}/`, mirror, logFile: join(tmp, "mm.log"), settleMs: 3000, startTimeoutMs: 60_000 });
		updater = new Updater({ mmDir: mm, stateDir: join(tmp, "state"), store, mirror, health, nodeBin: NODE, log: () => {} });

		await health.mark();
		await mirror.start();
		const h = await health.check();
		assert.ok(h.ok, `mirror should start cleanly: ${h.problems.join("; ")}`);
	});

	after(async () => {
		await mirror?.stop();
		if (tmp && !process.env.KEEP_TMP) await rm(tmp, { recursive: true, force: true });
	});

	it("reports nothing to do when the module is current", async () => {
		const plans = (await updater.check([MOD])).filter(isPlan);
		assert.equal(plans.length, 0);
	});

	it("rolls back a broken module update and keeps the mirror running", async () => {
		const good = moduleHead();
		const broken = await publish(brokenHelper, "version 2", "v2: broken helper");

		const [outcome] = await updater.updateAll([MOD]);
		assert.equal(outcome.result, "rolled-back", JSON.stringify(outcome));
		assert.equal(moduleHead(), good, "module is back on the last good commit");
		assert.ok(await mirror.isRunning(), "mirror is running after rollback");
		const res = await fetch(`http://localhost:${PORT}/`);
		assert.ok(res.ok);

		const state = await store.load();
		assert.deepEqual(state.bad[`module:${MOD}`], [broken]);
		assert.equal(state.history.at(-1)?.result, "rolled-back");
	});

	it("does not retry a commit that already failed", async () => {
		const plans = (await updater.check([MOD])).filter(isPlan);
		assert.equal(plans.length, 0);
	});

	it("applies the next good update", async () => {
		const fixed = await publish(goodHelper, "version 3", "v3: fixed");
		const [outcome] = await updater.updateAll([MOD]);
		assert.equal(outcome.result, "updated", JSON.stringify(outcome));
		assert.equal(moduleHead(), fixed);
		assert.equal((await store.load()).history.at(-1)?.result, "updated");
	});

	it("skips a module with local edits", async () => {
		await publish(goodHelper, "version 4", "v4");
		await writeFile(join(mm, "modules", MOD, `${MOD}.js`), frontend("edited on the device"));
		const [skip] = await updater.check([MOD]);
		assert.ok(skip && !isPlan(skip) && /local edits/.test(skip.reason));
	});

	it("respects pins", async () => {
		sh(join(mm, "modules", MOD), "git", "checkout", "-q", "--", ".");
		const s = await store.load();
		s.pinned.push(`module:${MOD}`);
		await store.save(s);
		const [skip] = await updater.check([MOD]);
		assert.ok(skip && !isPlan(skip) && skip.reason === "pinned");
	});
});
