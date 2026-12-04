import { useEffect, useState } from "react";
import { api, type FieldHint, type ModuleEntry } from "./api.ts";

interface FormInfo {
	defaults: Record<string, unknown>;
	hints: Record<string, FieldHint>;
}

export function ModuleEditor(props: { entry: ModuleEntry; onChange: (e: ModuleEntry) => void; onRemove: () => void; onClose: () => void }) {
	const { entry, onChange } = props;
	const [form, setForm] = useState<FormInfo>();
	const [showAll, setShowAll] = useState(false);

	useEffect(() => {
		api<FormInfo>(`/modules/${encodeURIComponent(entry.module)}/form`)
			.then(setForm)
			.catch(() => setForm({ defaults: {}, hints: {} }));
	}, [entry.module]);

	const setField = (key: string, value: unknown) => {
		const config = { ...entry.config };
		if (value === undefined) delete config[key];
		else config[key] = value;
		onChange({ ...entry, config });
	};

	const keys = form ? [...new Set([...Object.keys(form.hints), ...Object.keys(entry.config), ...Object.keys(form.defaults)])] : [];
	const primary = keys.filter((k) => form?.hints[k] || k in entry.config);
	const rest = keys.filter((k) => !primary.includes(k));

	return (
		<aside className="drawer" aria-label={`${entry.module} settings`}>
			<header>
				<h3>{entry.module}</h3>
				<button className="icon" onClick={props.onClose} aria-label="Close">
					×
				</button>
			</header>
			<div className="drawer-body">
				<label>
					Title shown above it
					<input value={entry.header ?? ""} placeholder="(none)" onChange={(e) => onChange({ ...entry, header: e.target.value || undefined })} />
				</label>
				<label className="check">
					<input type="checkbox" checked={!entry.disabled} onChange={(e) => onChange({ ...entry, disabled: e.target.checked ? undefined : true })} />
					Show this module
				</label>

				{!form && <p className="muted">Loading settings…</p>}
				{form && keys.length === 0 && <p className="muted">This module has no settings the panel could read. You can still add them as JSON below.</p>}
				{primary.map((k) => (
					<Field key={k} name={k} hint={form!.hints[k]} def={form!.defaults[k]} value={entry.config[k]} set={(v) => setField(k, v)} />
				))}
				{rest.length > 0 && (
					<button className="link" onClick={() => setShowAll(!showAll)}>
						{showAll ? "Hide" : "Show"} {rest.length} more settings
					</button>
				)}
				{showAll &&
					rest.map((k) => <Field key={k} name={k} hint={form!.hints[k]} def={form!.defaults[k]} value={entry.config[k]} set={(v) => setField(k, v)} />)}
				{form && keys.length === 0 && <JsonField label="Settings (JSON)" value={entry.config} onValid={(v) => onChange({ ...entry, config: v as Record<string, unknown> })} />}
			</div>
			<footer>
				<button className="danger" onClick={props.onRemove}>
					Remove from screen
				</button>
				<button className="primary" onClick={props.onClose}>
					Done
				</button>
			</footer>
		</aside>
	);
}

const isPlaceholder = (v: unknown) => typeof v === "string" && /^\$\{SECRET_[A-Z0-9_]+\}$/.test(v);

/** A value kept in the encrypted store: shown as locked, and can only be replaced, never read back. */
function Locked({ onReplace }: { onReplace: () => void }) {
	return (
		<div className="locked">
			<span>🔒 Saved securely on the mirror</span>
			<button className="link small" onClick={onReplace}>
				Replace
			</button>
		</div>
	);
}

function humanize(key: string) {
	return key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
}

function Field({ name, hint, def, value, set }: { name: string; hint?: FieldHint; def: unknown; value: unknown; set: (v: unknown) => void }) {
	const label = hint?.title ?? humanize(name);
	const current = value !== undefined ? value : def;
	const changed = value !== undefined;
	const kind = Array.isArray(current) || Array.isArray(def) ? "array" : typeof (current ?? def);
	const reset = changed ? (
		<button className="link small" onClick={() => set(undefined)} title="Use the module's default">
			reset
		</button>
	) : null;

	if (name === "calendars") return <CalendarsField label={label} hint={hint} value={(current as CalendarItem[]) ?? []} set={set} />;

	let input: React.ReactNode;
	if (hint?.enum) {
		input = (
			<select value={String(current ?? "")} onChange={(e) => set(typeof hint.enum![0] === "number" ? Number(e.target.value) : e.target.value)}>
				{hint.enum.map((o) => (
					<option key={String(o)} value={String(o)}>
						{String(o)}
					</option>
				))}
			</select>
		);
	} else if (kind === "boolean") {
		return (
			<div className="field">
				<label className="check">
					<input type="checkbox" checked={Boolean(current)} onChange={(e) => set(e.target.checked)} />
					{label} {reset}
				</label>
				{hint?.description && <p className="hint">{hint.description}</p>}
			</div>
		);
	} else if (kind === "number") {
		input = <input type="number" value={current === null || current === undefined ? "" : String(current)} onChange={(e) => set(e.target.value === "" ? undefined : Number(e.target.value))} />;
	} else if (kind === "object" || kind === "array") {
		return <JsonField label={label} hint={hint?.description} value={current} onValid={set} extra={reset} />;
	} else if (isPlaceholder(current)) {
		input = <Locked onReplace={() => set("")} />;
	} else {
		input = (
			<input
				type={hint?.secret ? "password" : "text"}
				value={current === null || current === undefined ? "" : String(current)}
				placeholder={def === null || def === undefined ? "" : String(def)}
				onChange={(e) => set(e.target.value)}
			/>
		);
	}
	return (
		<div className="field">
			<label>
				<span>
					{label} {reset}
				</span>
				{input}
			</label>
			{hint?.description && <p className="hint">{hint.description}</p>}
		</div>
	);
}

function JsonField({ label, hint, value, onValid, extra }: { label: string; hint?: string; value: unknown; onValid: (v: unknown) => void; extra?: React.ReactNode }) {
	const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2));
	const [err, setErr] = useState<string>();
	return (
		<div className="field">
			<label>
				<span>
					{label} {extra}
				</span>
				<textarea
					rows={Math.min(12, text.split("\n").length + 1)}
					value={text}
					spellCheck={false}
					onChange={(e) => {
						setText(e.target.value);
						try {
							onValid(JSON.parse(e.target.value));
							setErr(undefined);
						} catch {
							setErr("Not valid JSON yet");
						}
					}}
				/>
			</label>
			{hint && <p className="hint">{hint}</p>}
			{err && <p className="error small">{err}</p>}
		</div>
	);
}

interface CalendarItem {
	url?: string;
	name?: string;
	symbol?: string;
	color?: string;
	[k: string]: unknown;
}

function CalendarsField({ label, hint, value, set }: { label: string; hint?: FieldHint; value: CalendarItem[]; set: (v: unknown) => void }) {
	const update = (i: number, patch: Partial<CalendarItem>) => set(value.map((c, j) => (j === i ? { ...c, ...patch } : c)));
	return (
		<div className="field">
			<span className="field-label">{label}</span>
			{hint?.description && <p className="hint">{hint.description}</p>}
			<p className="hint">Links are encrypted on the mirror when you save, and never shown again here.</p>
			{value.map((c, i) => (
				<div key={i} className="calendar-item">
					<input placeholder="Name, e.g. Family" value={c.name ?? ""} onChange={(e) => update(i, { name: e.target.value || undefined })} />
					{isPlaceholder(c.url) ? (
						<Locked onReplace={() => update(i, { url: "" })} />
					) : (
						<input placeholder="iCal link (https://… .ics)" value={c.url ?? ""} onChange={(e) => update(i, { url: e.target.value })} type="url" />
					)}
					<div className="calendar-row">
						<input placeholder="Icon, e.g. cake-candles" value={c.symbol ?? ""} onChange={(e) => update(i, { symbol: e.target.value || undefined })} />
						<input type="color" value={c.color ?? "#ffffff"} onChange={(e) => update(i, { color: e.target.value })} aria-label="Color" />
						<button className="link small" onClick={() => set(value.filter((_, j) => j !== i))}>
							remove
						</button>
					</div>
				</div>
			))}
			<button onClick={() => set([...value, { url: "" }])}>Add a calendar</button>
		</div>
	);
}
