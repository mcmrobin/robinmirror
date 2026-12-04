import { randomBytes } from "node:crypto";
import type { MirrorConfig } from "./mirror-config.ts";
import { FIELD_HINTS } from "./hints.ts";
import type { Vault } from "./vault.ts";

const PLACEHOLDER = /^\$\{(SECRET_[A-Z0-9_]+)\}$/;

export const isPlaceholder = (v: unknown): v is string => typeof v === "string" && PLACEHOLDER.test(v);

const slug = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 30);

/**
 * Move personal values out of the config and into the vault, leaving ${SECRET_*} placeholders.
 * Covers calendar links and any field marked secret in FIELD_HINTS. Returns the names stored.
 */
export async function extractSecrets(cfg: MirrorConfig, vault: Vault): Promise<string[]> {
	const stored: string[] = [];
	const used = referencedSecrets(cfg);
	const known = new Set((await vault.list()).map((e) => e.name));
	const fresh = (base: string) => {
		let name: string;
		do name = `${base}_${randomBytes(3).toString("hex").toUpperCase()}`;
		while (used.has(name) || known.has(name));
		used.add(name);
		return name;
	};
	for (const m of cfg.modules) {
		const hints = FIELD_HINTS[m.module] ?? {};
		for (const [field, hint] of Object.entries(hints)) {
			const v = m.config[field];
			if (!hint.secret || typeof v !== "string" || v === "" || isPlaceholder(v)) continue;
			const name = fresh(`SECRET_${slug(m.module)}_${slug(field)}`);
			await vault.set(name, v, `${m.header || m.module}: ${hint.title ?? field}`, "config");
			m.config[field] = `\${${name}}`;
			stored.push(name);
		}
		const cals = m.config.calendars;
		if (!Array.isArray(cals)) continue;
		for (const c of cals) {
			if (!c || typeof c !== "object") continue;
			const cal = c as Record<string, unknown>;
			if (typeof cal.url !== "string" || cal.url === "" || isPlaceholder(cal.url)) continue;
			const name = fresh("SECRET_CALENDAR");
			await vault.set(name, cal.url, `Calendar link${cal.name ? `: ${cal.name}` : ""}`, "config");
			cal.url = `\${${name}}`;
			stored.push(name);
		}
	}
	return stored;
}

/** Secret names a config refers to. */
export function referencedSecrets(cfg: MirrorConfig): Set<string> {
	const out = new Set<string>();
	for (const [, name] of JSON.stringify(cfg).matchAll(/\$\{(SECRET_[A-Z0-9_]+)\}/g)) out.add(name);
	return out;
}
