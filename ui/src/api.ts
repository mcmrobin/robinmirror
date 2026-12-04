export interface ModuleEntry {
	uid: string;
	module: string;
	position?: string;
	header?: string;
	classes?: string;
	disabled?: boolean;
	config: Record<string, unknown>;
	extra?: Record<string, unknown>;
}

export interface MirrorConfig {
	version: 1;
	settings: Record<string, unknown>;
	modules: ModuleEntry[];
}

export interface InstalledModule {
	name: string;
	source: "default" | "third-party";
	url?: string;
	commit?: string;
	description?: string;
}

export interface CatalogEntry {
	id: string;
	name: string;
	url: string;
	description: string;
	category?: string;
	maintainer?: string;
	stars?: number;
	lastCommit?: string;
}

export interface FieldHint {
	title?: string;
	description?: string;
	enum?: (string | number)[];
	secret?: boolean;
}

export class ApiError extends Error {
	status: number;
	problems: string[];
	constructor(status: number, message: string, problems: string[] = []) {
		super(message);
		this.status = status;
		this.problems = problems;
	}
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
	const res = await fetch(`/api${path}`, {
		method: init.method ?? (init.body ? "POST" : "GET"),
		headers: init.body ? { "content-type": "application/json" } : undefined,
		body: init.body ? JSON.stringify(init.body) : undefined,
		credentials: "same-origin"
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText, data.problems);
	return data as T;
}

export const REGION_LABELS: Record<string, string> = {
	top_bar: "Top bar",
	top_left: "Top left",
	top_center: "Top center",
	top_right: "Top right",
	upper_third: "Upper third",
	middle_center: "Middle",
	lower_third: "Lower third",
	bottom_left: "Bottom left",
	bottom_center: "Bottom center",
	bottom_right: "Bottom right",
	bottom_bar: "Bottom bar",
	fullscreen_above: "Full screen (above)",
	fullscreen_below: "Full screen (behind)",
	hidden: "Not on screen"
};
