import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HEALTH_MODULE, parseConfigJs, renderConfigJs, validateConfig } from "../src/server/mirror-config.ts";

const SAMPLE = `let config = {
	port: 8080,
	units: "imperial",
	modules: [
		{ module: "${HEALTH_MODULE}" },
		{ module: "clock", position: "top_left" },
		{ module: "calendar", header: "Family", position: "top_left", config: { calendars: [{ url: "\${SECRET_FAMILY_ICS}" }] } },
		{ module: "MMM-Foo", position: "bottom_bar", classes: "small", animateIn: "fadeIn" }
	]
};
if (typeof module !== "undefined") { module.exports = config; }`;

describe("mirror config", () => {
	it("imports config.js, keeping ${VAR} placeholders and unknown entry keys", () => {
		const cfg = parseConfigJs(SAMPLE);
		assert.deepEqual(cfg.settings, { port: 8080, units: "imperial" });
		assert.deepEqual(cfg.modules.map((m) => m.module), ["clock", "calendar", "MMM-Foo"], "health module is managed, not imported");
		assert.equal((cfg.modules[1].config.calendars as { url: string }[])[0].url, "${SECRET_FAMILY_ICS}");
		assert.deepEqual(cfg.modules[2].extra, { animateIn: "fadeIn" });
		assert.deepEqual(validateConfig(cfg), []);
	});

	it("renders config.js that MagicMirror² can load and that imports back the same", () => {
		const cfg = parseConfigJs(SAMPLE);
		const js = renderConfigJs(cfg);
		assert.match(js, new RegExp(`"module": "${HEALTH_MODULE}"`));
		const again = parseConfigJs(js);
		assert.deepEqual(
			again.modules.map(({ uid: _u, ...m }) => m),
			cfg.modules.map(({ uid: _u, ...m }) => m)
		);
		assert.equal(again.settings.reloadAfterServerRestart, true);
	});

	it("refuses configs with functions rather than silently dropping them", () => {
		assert.throws(() => parseConfigJs(`module.exports = { modules: [{ module: "x", config: { fn: () => 1 } }] };`), /functions/);
	});

	it("flags unknown regions and bad module names", () => {
		const cfg = parseConfigJs(SAMPLE);
		cfg.modules[0].position = "somewhere";
		cfg.modules[1].module = "../evil";
		const problems = validateConfig(cfg);
		assert.equal(problems.length, 2);
	});
});
