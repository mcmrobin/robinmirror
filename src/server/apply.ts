import type { HealthCheck } from "../updater/health.ts";
import type { MirrorProcess } from "../updater/process.ts";
import type { ConfigService } from "./config-service.ts";
import type { GoogleCalendars } from "./google.ts";
import type { Importer, ImportPreview } from "./importer.ts";
import { validateConfig, type MirrorConfig } from "./mirror-config.ts";
import { extractSecrets } from "./secrets.ts";
import { SECRET_NAME } from "./vault.ts";

export interface MirrorDeps {
	svc: ConfigService;
	mirror: MirrorProcess;
	health: HealthCheck;
}

/** Write config files, restart the mirror and check it; put the old files back if it isn't healthy. */
export async function applyToMirror(d: MirrorDeps, cfg: MirrorConfig) {
	const w = await d.svc.write(cfg);
	if (!w.ok) return { ok: false as const, problems: w.problems };
	await d.health.mark();
	await d.mirror.restart();
	const h = await d.health.check();
	if (h.ok) return { ok: true as const, notes: h.notes ?? [] };
	await w.undo();
	await d.mirror.restart();
	return { ok: false as const, problems: h.problems, restored: true };
}

export type ImportResult = { ok: true; notes: string[]; config: MirrorConfig } | { ok: false; error: string; problems: string[] };

/**
 * Bring a previewed mirror over: copy the chosen modules and custom.css, store config.env values in
 * the vault, then switch to the other mirror's layout. If the mirror isn't healthy with it, the
 * previous layout and styles come back (copied modules stay installed, unused).
 */
export async function runImport(
	d: MirrorDeps & { importer: Importer; google: GoogleCalendars },
	previewId: string,
	modules: string[],
	log: (s: string) => void = () => {}
): Promise<ImportResult> {
	const pending = d.importer.take(previewId);
	const current = await d.svc.load();
	const notes: string[] = [];
	for (const name of modules) notes.push(...(await d.importer.copyModule(pending, name, log)).notes);
	log("Bringing over the layout and settings");
	const undoCss = await d.importer.copyCustomCss(pending);
	const from = pending.source.kind === "ssh" ? pending.source.host : "config.env";
	for (const [k, v] of Object.entries(d.importer.envValues(pending))) {
		if (SECRET_NAME.test(k) && v) await d.svc.vault.set(k, v, `Imported from ${from}`, "imported");
	}
	const cfg = d.importer.buildConfig(pending, current);
	const problems = validateConfig(cfg);
	if (problems.length) {
		await undoCss();
		return { ok: false, error: "The other mirror's layout can't be used here", problems };
	}
	await extractSecrets(cfg, d.svc.vault);
	log("Restarting the mirror and checking it");
	const r = await applyToMirror(d, cfg);
	if (!r.ok) {
		await undoCss();
		return { ok: false, error: "The mirror didn't start with the other mirror's layout, so this mirror's previous layout was restored", problems: r.problems };
	}
	await d.svc.commit(cfg);
	const g = await d.importer.googleClient(pending);
	if (g && !(await d.google.status()).clientConfigured) {
		await d.google.setClient(g.clientId, g.clientSecret);
		notes.push("Google sign-in is set up with the same Google client the other mirror uses, so connecting an account needs no keys.");
	}
	d.importer.forget(previewId);
	log("Done");
	return { ok: true, notes: [...notes, ...r.notes], config: cfg };
}

export type { ImportPreview };

/** Put a backup back: modules, sign-ins and styles first, then the layout with a health check. */
export async function runRestore(
	d: MirrorDeps & { backups: import("./backup.ts").Backups },
	bundle: import("./backup.ts").BackupBundle,
	log: (s: string) => void = () => {}
): Promise<ImportResult> {
	const notes = await d.backups.restoreParts(bundle, log);
	const cfg = bundle.mirror;
	const problems = validateConfig(cfg);
	if (problems.length) return { ok: false, error: "The backed-up layout can't be used here", problems };
	await extractSecrets(cfg, d.svc.vault);
	log("Restarting the mirror and checking it");
	const r = await applyToMirror(d, cfg);
	if (!r.ok) return { ok: false, error: "The mirror didn't start with the backed-up layout, so the previous layout was kept", problems: r.problems };
	await d.svc.commit(cfg);
	log("Done");
	return { ok: true, notes: [...notes, ...r.notes], config: cfg };
}
