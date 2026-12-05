import { useEffect, useState } from "react";
import { api, ApiError } from "./api.ts";

interface SourceModule {
	name: string;
	url?: string;
	commit?: string;
	changed: number;
	localFiles: string[];
	used: boolean;
}
interface Preview {
	id: string;
	source: string;
	dir: string;
	version?: string;
	layout: { module: string; position?: string; header?: string }[];
	settings: string[];
	modules: SourceModule[];
	hasCustomCss: boolean;
	googleClient: boolean;
	envValues: number;
	problems: string[];
}

/** Bring the layout, settings and modules over from a MagicMirror² on this device or another one. */
export function ImportCard({ onImported }: { onImported?: () => void }) {
	const [kind, setKind] = useState<"ssh" | "local">("ssh");
	const [host, setHost] = useState("");
	const [dir, setDir] = useState("");
	const [preview, setPreview] = useState<Preview>();
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const [msg, setMsg] = useState<{ kind: "busy" | "ok" | "error"; text: string; list?: string[] }>();
	const [progress, setProgress] = useState<string[]>([]);
	const busy = msg?.kind === "busy";

	useEffect(() => {
		if (!busy || !preview) return;
		const t = setInterval(() => api<{ lines: string[] }>("/import/progress").then((r) => setProgress(r.lines)).catch(() => {}), 1500);
		return () => clearInterval(t);
	}, [busy, preview]);

	async function look() {
		setPreview(undefined);
		setMsg({ kind: "busy", text: kind === "ssh" ? `Connecting to ${host}…` : "Looking…" });
		try {
			const r = await api<{ preview: Preview }>("/import/preview", { body: { kind, host, dir } });
			setPreview(r.preview);
			setDir(r.preview.dir);
			setPicked(new Set(r.preview.modules.filter((m) => m.used).map((m) => m.name)));
			setMsg(undefined);
		} catch (e) {
			setMsg({ kind: "error", text: (e as ApiError).message });
		}
	}

	async function bringOver() {
		if (!preview) return;
		setProgress([]);
		setMsg({ kind: "busy", text: "Bringing it over. Modules are downloaded and installed, so this can take a few minutes…" });
		try {
			const r = await api<{ notes: string[] }>("/import/apply", { body: { id: preview.id, modules: [...picked] } });
			setMsg({ kind: "ok", text: "Done. This mirror now shows the same layout.", list: r.notes });
			setPreview(undefined);
			onImported?.();
		} catch (e) {
			const a = e as ApiError;
			setMsg({ kind: "error", text: a.message, list: a.problems });
		}
	}

	const toggle = (name: string) => {
		const next = new Set(picked);
		if (next.has(name)) next.delete(name);
		else next.add(name);
		setPicked(next);
	};
	const used = preview?.modules.filter((m) => m.used) ?? [];
	const unused = preview?.modules.filter((m) => !m.used) ?? [];

	return (
		<section className="card form">
			<h3>Bring over an existing MagicMirror²</h3>
			<p className="muted">
				Copies the layout, settings, custom styles and the add-on modules the display uses, at the same versions and with their
				saved sign-ins, so this mirror looks the same. Everything stays on this device: private values go into the encrypted
				store, and nothing is uploaded anywhere.
			</p>
			<div className="inline">
				<label className="check">
					<input type="radio" checked={kind === "ssh"} onChange={() => setKind("ssh")} /> Another device on the network
				</label>
				<label className="check">
					<input type="radio" checked={kind === "local"} onChange={() => setKind("local")} /> This device
				</label>
			</div>
			{kind === "ssh" && (
				<label>
					Device
					<input placeholder="pi@raspberrypi.local" value={host} onChange={(e) => setHost(e.target.value)} />
					<span className="hint">
						RobinMirror connects with this device's SSH key, so set that up once with <code>ssh-copy-id</code>. No password is
						asked for or stored.
					</span>
				</label>
			)}
			<label>
				MagicMirror² folder
				<input placeholder="Leave empty to find it" value={dir} onChange={(e) => setDir(e.target.value)} />
			</label>
			<div className="actions">
				<button className="primary" disabled={busy || (kind === "ssh" && !host)} onClick={look}>
					Look
				</button>
			</div>

			{msg && (
				<div className={`banner ${msg.kind}`}>
					{msg.text}
					{msg.list && msg.list.length > 0 && (
						<ul>
							{msg.list.map((p, i) => (
								<li key={i}>{p}</li>
							))}
						</ul>
					)}
					{busy && progress.length > 0 && <p className="small">{progress[progress.length - 1]}</p>}
				</div>
			)}

			{preview && (
				<div className="import-preview">
					<p>
						Found MagicMirror² {preview.version} at <code>{preview.dir}</code> on {preview.source}. Its display has{" "}
						<b>{preview.layout.length} modules</b>
						{preview.hasCustomCss && <> and custom styles</>}.
					</p>
					<h4>Add-on modules to bring over</h4>
					<ul className="list">
						{used.map((m) => (
							<li key={m.name}>
								<label className="check">
									<input type="checkbox" checked={picked.has(m.name)} onChange={() => toggle(m.name)} />
									<span>
										<strong>{m.name}</strong>
										<span className="muted small">
											{" "}
											{m.url ? `from ${m.url.replace(/^https:\/\//, "")}` : "copied as-is"}
											{m.changed > 0 && ` · ${m.changed} local change${m.changed > 1 ? "s" : ""} kept`}
											{m.localFiles.length > 0 && ` · ${m.localFiles.length} saved file${m.localFiles.length > 1 ? "s" : ""} (e.g. sign-ins) kept private`}
										</span>
									</span>
								</label>
							</li>
						))}
					</ul>
					{unused.length > 0 && (
						<details>
							<summary className="muted small">
								{unused.length} more installed but not on the display, so not brought over
							</summary>
							<ul className="list">
								{unused.map((m) => (
									<li key={m.name}>
										<label className="check">
											<input type="checkbox" checked={picked.has(m.name)} onChange={() => toggle(m.name)} />
											{m.name}
										</label>
									</li>
								))}
							</ul>
						</details>
					)}
					<ul className="small muted">
						<li>Built-in modules on the display: {[...new Set(preview.layout.map((l) => l.module))].filter((n) => !preview.modules.some((m) => m.name === n)).join(", ") || "none"}</li>
						{preview.envValues > 0 && <li>{preview.envValues} values from config.env go into the encrypted store.</li>}
						{preview.googleClient && <li>Its Google sign-in client is reused, so connecting Google here needs no keys.</li>}
						<li>This mirror keeps its own network settings (address, port, allowed devices).</li>
					</ul>
					{preview.problems.length > 0 && (
						<div className="banner busy">
							Worth knowing:
							<ul>
								{preview.problems.map((p, i) => (
									<li key={i}>{p}</li>
								))}
							</ul>
						</div>
					)}
					<div className="actions">
						<button className="primary" disabled={busy} onClick={bringOver}>
							Replace this mirror's layout with it
						</button>
						<button disabled={busy} onClick={() => setPreview(undefined)}>
							Cancel
						</button>
					</div>
				</div>
			)}
		</section>
	);
}
