import { useEffect, useState } from "react";
import { api, ApiError, type MirrorConfig } from "./api.ts";

const FIELDS: { key: string; label: string; options?: (string | number)[]; help?: string }[] = [
	{ key: "language", label: "Language", help: "Two-letter code, e.g. en, es, de" },
	{ key: "locale", label: "Locale", help: "Date and number format, e.g. en-US" },
	{ key: "timeFormat", label: "Clock", options: [12, 24] },
	{ key: "units", label: "Units", options: ["imperial", "metric"] }
];

export function SettingsPage() {
	const [cfg, setCfg] = useState<MirrorConfig>();
	const [draft, setDraft] = useState<Record<string, unknown>>({});
	const [status, setStatus] = useState<{ kind: "busy" | "ok" | "error"; text: string }>();

	useEffect(() => {
		api<{ config: MirrorConfig }>("/config").then((r) => {
			setCfg(r.config);
			setDraft(r.config.settings);
		});
	}, []);

	async function save() {
		if (!cfg) return;
		const next = { ...cfg, settings: draft };
		setStatus({ kind: "busy", text: "Applying to the mirror…" });
		try {
			await api("/config", { method: "PUT", body: { config: next } });
			setCfg(next);
			setStatus({ kind: "ok", text: "Saved." });
		} catch (e) {
			setStatus({ kind: "error", text: (e as ApiError).message });
		}
	}

	if (!cfg) return <p className="muted">Loading…</p>;
	return (
		<div className="settings-page">
			<h2>Settings</h2>
			{status && <div className={`banner ${status.kind}`}>{status.text}</div>}
			<section className="card form">
				{FIELDS.map((f) => (
					<label key={f.key}>
						{f.label}
						{f.options ? (
							<select
								value={String(draft[f.key] ?? "")}
								onChange={(e) => setDraft({ ...draft, [f.key]: typeof f.options![0] === "number" ? Number(e.target.value) : e.target.value })}
							>
								{f.options.map((o) => (
									<option key={o} value={String(o)}>
										{String(o)}
									</option>
								))}
							</select>
						) : (
							<input value={String(draft[f.key] ?? "")} onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })} />
						)}
						{f.help && <span className="hint">{f.help}</span>}
					</label>
				))}
				<button className="primary" onClick={save} disabled={status?.kind === "busy" || JSON.stringify(draft) === JSON.stringify(cfg.settings)}>
					Save to mirror
				</button>
			</section>
			<section className="card">
				<h3>Coming next</h3>
				<p className="muted">People and calendars, API keys, and bank connections, all stored encrypted on this device.</p>
			</section>
		</div>
	);
}
