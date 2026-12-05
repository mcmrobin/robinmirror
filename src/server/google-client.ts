import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const NAMES = /^(credentials|client_secret.*)\.json$/;

/**
 * Find a Google "Desktop app" OAuth client file on this device: in MagicMirror² modules (such as
 * MMM-GoogleCalendar's credentials.json) or in the usual download folders.
 */
export async function findGoogleClient(mmDirs: string[]): Promise<{ clientId: string; clientSecret: string; from: string } | undefined> {
	const home = homedir();
	const dirs: string[] = [];
	const addModules = async (mm: string) => {
		for (const e of await readdir(join(mm, "modules"), { withFileTypes: true }).catch(() => [])) if (e.isDirectory()) dirs.push(join(mm, "modules", e.name));
	};
	for (const mm of mmDirs) await addModules(mm);
	// Other MagicMirror² folders in the home folder, e.g. the one RobinMirror replaced.
	const look = async (d: string, depth: number): Promise<void> => {
		if (depth < 0) return;
		for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
			if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
			const p = join(d, e.name);
			if (e.name === "modules") await addModules(d);
			else await look(p, depth - 1);
		}
	};
	await look(home, 3);
	dirs.push(join(home, "Downloads"), home);
	for (const d of [...new Set(dirs)]) {
		for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
			if (!e.isFile() || !NAMES.test(e.name)) continue;
			try {
				const c = JSON.parse(await readFile(join(d, e.name), "utf8")).installed;
				if (c?.client_id && c?.client_secret) return { clientId: c.client_id, clientSecret: c.client_secret, from: join(d, e.name) };
			} catch {}
		}
	}
	return undefined;
}
