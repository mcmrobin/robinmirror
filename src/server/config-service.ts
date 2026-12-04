import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { MirrorConfigStore, type MirrorConfig } from "./mirror-config.ts";
import { extractSecrets, referencedSecrets } from "./secrets.ts";
import { renderEnvFile, SECRET_NAME, Vault, writeEnvFile } from "./vault.ts";

/** Owns the panel's copy of the mirror config, the vault, and the two files MagicMirror² reads. */
export class ConfigService {
	readonly configs: MirrorConfigStore;
	readonly vault: Vault;
	readonly envFile: string;

	constructor(opts: { stateDir: string; mmDir: string; vault?: Vault }) {
		this.configs = new MirrorConfigStore(opts);
		this.vault = opts.vault ?? new Vault({ stateDir: opts.stateDir });
		this.envFile = join(opts.mmDir, "config", "config.env");
	}

	/** Load the panel's config; on first run import config.js and move personal values into the vault. */
	async load(): Promise<MirrorConfig> {
		const firstRun = !existsSync(this.configs.file);
		const cfg = await this.configs.load();
		if (firstRun) {
			// Values already in config.env (e.g. hand-made SECRET_* entries) move into the vault too.
			try {
				const env = parseEnv(await readFile(this.envFile, "utf8"));
				for (const [k, v] of Object.entries(env)) {
					if (SECRET_NAME.test(k) && v) await this.vault.set(k, v, "Imported from config.env", "imported");
				}
			} catch {}
			if ((await extractSecrets(cfg, this.vault)).length) await this.configs.saveState(cfg);
		}
		return cfg;
	}

	/**
	 * Write config.js and config.env for a config. Returns an undo function that puts the previous
	 * files back, or the problems that stopped it from writing anything.
	 */
	async write(
		cfg: MirrorConfig
	): Promise<{ ok: true; undo: () => Promise<void>; discardBackup: () => Promise<void> } | { ok: false; problems: string[] }> {
		const secrets = await this.vault.reveal();
		const wanted = referencedSecrets(cfg);
		const missing = [...wanted].filter((n) => !(n in secrets));
		if (missing.length) return { ok: false, problems: missing.map((n) => `${n} is used in the settings but has no saved value`) };
		const previousEnv = await readFile(this.envFile, "utf8").catch(() => undefined);
		const backup = await this.configs.writeConfigJs(cfg);
		await writeEnvFile(this.envFile, renderEnvFile(Object.fromEntries(Object.entries(secrets).filter(([k]) => wanted.has(k)))));
		return {
			ok: true,
			undo: async () => {
				if (backup) await this.configs.restoreConfigJs(backup);
				if (previousEnv !== undefined) await writeEnvFile(this.envFile, previousEnv);
			},
			discardBackup: async () => {
				if (backup) await rm(backup, { force: true });
			}
		};
	}

	/** Save a config the mirror accepted, and drop vault entries it no longer uses. */
	async commit(cfg: MirrorConfig) {
		await this.configs.saveState(cfg);
		await this.vault.prune("config", referencedSecrets(cfg));
	}

	/** First-run adoption of an existing MagicMirror² config (used by the installer). */
	async adopt(): Promise<MirrorConfig> {
		const cfg = await this.load();
		const r = await this.write(cfg);
		if (!r.ok) throw new Error(r.problems.join("; "));
		// The pre-adoption config.js has personal values in plain text; don't keep a copy of it.
		await r.discardBackup();
		await this.commit(cfg);
		return cfg;
	}
}
