import { useEffect, useState } from "react";
import { api, ApiError, type MirrorConfig } from "./api.ts";
import { ImportCard } from "./Import.tsx";
import { BackupCard } from "./Backup.tsx";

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

	const load = () =>
		api<{ config: MirrorConfig }>("/config").then((r) => {
			setCfg(r.config);
			setDraft(r.config.settings);
		});
	useEffect(() => {
		load();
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
			<SecretsCard key={cfg.modules.length + JSON.stringify(cfg.settings)} />
			<BackupCard />
			<ImportCard onImported={load} />
		</div>
	);
}

interface SecretInfo {
	name: string;
	label?: string;
	updatedAt: string;
	inUse: boolean;
}

function SecretsCard() {
	const [secrets, setSecrets] = useState<SecretInfo[]>();
	const [editing, setEditing] = useState<string>();
	const [value, setValue] = useState("");
	const [msg, setMsg] = useState<{ kind: "busy" | "ok" | "error"; text: string }>();
	const load = () => api<{ secrets: SecretInfo[] }>("/secrets").then((r) => setSecrets(r.secrets));
	useEffect(() => {
		load();
	}, []);

	async function replace(name: string) {
		setMsg({ kind: "busy", text: "Saving and applying to the mirror…" });
		try {
			await api(`/secrets/${name}`, { method: "PUT", body: { value } });
			setMsg({ kind: "ok", text: "Updated." });
			setEditing(undefined);
			setValue("");
			load();
		} catch (e) {
			setMsg({ kind: "error", text: (e as ApiError).message });
		}
	}

	async function remove(name: string) {
		if (!confirm("Delete this saved value?")) return;
		try {
			await api(`/secrets/${name}`, { method: "DELETE" });
			load();
		} catch (e) {
			setMsg({ kind: "error", text: (e as ApiError).message });
		}
	}

	return (
		<section className="card">
			<h3>Personal information</h3>
			<p className="muted">
				Calendar links, API keys and other private values, encrypted on this mirror. They are never shown again here, never
				sent to the browser, and never leave the device except to the service they belong to.
			</p>
			{msg && <div className={`banner ${msg.kind}`}>{msg.text}</div>}
			{secrets?.length === 0 && <p className="muted">Nothing saved yet. Calendar links you add on the Layout page show up here.</p>}
			<ul className="list">
				{secrets?.map((s) => (
					<li key={s.name}>
						<div>
							<strong>{s.label ?? s.name}</strong> {!s.inUse && <span className="pill">not used</span>}
							<p className="muted small">
								Updated {new Date(s.updatedAt).toLocaleString()} · <code>{s.name}</code>
							</p>
							{editing === s.name && (
								<div className="inline">
									<input type="password" autoFocus placeholder="New value" value={value} onChange={(e) => setValue(e.target.value)} />
									<button className="primary" disabled={!value || msg?.kind === "busy"} onClick={() => replace(s.name)}>
										Save
									</button>
									<button onClick={() => setEditing(undefined)}>Cancel</button>
								</div>
							)}
						</div>
						{editing !== s.name && (
							<div className="actions">
								<button onClick={() => (setEditing(s.name), setValue(""))}>Replace</button>
								{!s.inUse && (
									<button className="danger" onClick={() => remove(s.name)}>
										Delete
									</button>
								)}
							</div>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}
