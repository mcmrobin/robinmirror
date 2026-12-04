import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface HistoryEntry {
	at: string;
	target: string;
	from: string;
	to: string;
	result: "updated" | "rolled-back" | "failed";
	detail?: string;
}

export interface UpdaterState {
	/** Commits that failed the health check, per target. They are skipped until a newer one appears. */
	bad: Record<string, string[]>;
	/** Targets the user pinned: never updated automatically. */
	pinned: string[];
	history: HistoryEntry[];
}

const empty = (): UpdaterState => ({ bad: {}, pinned: [], history: [] });

export class StateStore {
	readonly file: string;
	constructor(file: string) {
		this.file = file;
	}

	async load(): Promise<UpdaterState> {
		try {
			return { ...empty(), ...JSON.parse(await readFile(this.file, "utf8")) };
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty();
			throw e;
		}
	}

	/** Atomic write: temp file then rename. */
	async save(state: UpdaterState): Promise<void> {
		state.history = state.history.slice(-500);
		await mkdir(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		await writeFile(tmp, JSON.stringify(state, null, 2));
		await rename(tmp, this.file);
	}
}
