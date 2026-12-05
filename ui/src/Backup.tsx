import { useEffect, useState } from "react";
import { api, ApiError } from "./api.ts";
import { ImportCard } from "./Import.tsx";

interface BackupStatus {
	clientConfigured: boolean;
	drive?: { email: string; connectedAt: string; needsReconnect?: boolean };
	keyReady: boolean;
	lastBackupAt?: string;
	lastError?: string;
}
interface DriveBackup {
	id: string;
	name: string;
	createdAt: string;
	device?: string;
	size?: number;
}
type Msg = { kind: "busy" | "ok" | "error"; text: string; list?: string[] };

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function Banner({ msg, progress }: { msg?: Msg; progress?: string }) {
	if (!msg) return null;
	return (
		<div className={`banner ${msg.kind}`}>
			{msg.text}
			{msg.list && msg.list.length > 0 && (
				<ul>
					{msg.list.map((p, i) => (
						<li key={i}>{p}</li>
					))}
				</ul>
			)}
			{msg.kind === "busy" && progress && <p className="small">{progress}</p>}
		</div>
	);
}

/** Choose or find the Google client file, so nobody has to type keys. */
export function GoogleClientStep({ onDone }: { onDone: () => void }) {
	const [msg, setMsg] = useState<Msg>();
	async function detect() {
		setMsg({ kind: "busy", text: "Looking on this device…" });
		try {
			await api("/google/client/detect", { body: {} });
			setMsg(undefined);
			onDone();
		} catch (e) {
			setMsg({ kind: "error", text: `${(e as ApiError).message}. Choose the file you downloaded from Google instead.` });
		}
	}
	async function fromFile(file: File | undefined) {
		if (!file) return;
		try {
			const c = JSON.parse(await file.text());
			if (!c.installed) throw new Error(c.web ? "That file is for a Web application client. Create a Desktop app client instead." : "That isn't a Google client file.");
			await api("/google/client", { method: "PUT", body: { clientId: c.installed.client_id, clientSecret: c.installed.client_secret } });
			onDone();
		} catch (e) {
			setMsg({ kind: "error", text: (e as Error).message });
		}
	}
	return (
		<div className="form">
			<p className="muted">
				RobinMirror signs in to Google with your own Google client. If this device already had MagicMirror² with
				MMM-GoogleCalendar, RobinMirror can reuse its file. Otherwise choose the client file you downloaded from the{" "}
				<a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer">
					Google Cloud console
				</a>{" "}
				(a Desktop app client; the Calendars page has step-by-step instructions).
			</p>
			<div className="actions">
				<button className="primary" onClick={detect}>
					Find it on this device
				</button>
			</div>
			<label>
				Or choose the file
				<input type="file" accept="application/json,.json" onChange={(e) => fromFile(e.target.files?.[0])} />
			</label>
			<Banner msg={msg} />
		</div>
	);
}

/** Connect Google Drive, waiting for the sign-in in the other tab (or a pasted address). */
function ConnectDrive({ onConnected, label = "Connect Google Drive" }: { onConnected: () => void; label?: string }) {
	const [pending, setPending] = useState(false);
	const [pasted, setPasted] = useState("");
	const [msg, setMsg] = useState<Msg>();
	useEffect(() => {
		if (!pending) return;
		const t = setInterval(async () => {
			const s = await api<BackupStatus>("/backup");
			if (s.drive && !s.drive.needsReconnect) {
				setPending(false);
				onConnected();
			}
		}, 2000);
		return () => clearInterval(t);
	}, [pending]);
	async function connect() {
		setMsg(undefined);
		try {
			const { url } = await api<{ url: string }>("/backup/connect", { body: {} });
			window.open(url, "_blank", "noopener");
			setPending(true);
		} catch (e) {
			setMsg({ kind: "error", text: (e as ApiError).message });
		}
	}
	async function complete() {
		try {
			await api("/google/complete", { body: { url: pasted } });
			setPending(false);
			onConnected();
		} catch (e) {
			setMsg({ kind: "error", text: (e as ApiError).message });
		}
	}
	return (
		<>
			<div className="actions">
				<button className="primary" onClick={connect}>
					{label}
				</button>
			</div>
			{pending && (
				<div className="banner busy">
					Finish signing in in the Google tab that just opened. RobinMirror only gets access to the backup files it makes itself.
					<p className="small" style={{ color: "var(--text)" }}>
						If you're not using a browser on the mirror itself, the last page will say it can't be reached. That's expected: copy
						that page's whole address and paste it here.
					</p>
					<div className="inline">
						<input placeholder="http://127.0.0.1:8090/oauth/google/callback?state=…&code=…" value={pasted} onChange={(e) => setPasted(e.target.value)} />
						<button className="primary" disabled={!pasted} onClick={complete}>
							Finish
						</button>
					</div>
				</div>
			)}
			<Banner msg={msg} />
		</>
	);
}

/** Pick a backup and put it back, asking for the old password only if it's different. */
function RestoreList({ backups, onRestored }: { backups: DriveBackup[]; onRestored: (notes: string[]) => void }) {
	const [msg, setMsg] = useState<Msg>();
	const [askPassword, setAskPassword] = useState<string>();
	const [password, setPassword] = useState("");
	const [progress, setProgress] = useState<string>();
	const busy = msg?.kind === "busy";
	useEffect(() => {
		if (!busy) return;
		const t = setInterval(() => api<{ lines: string[] }>("/import/progress").then((r) => setProgress(r.lines.at(-1))).catch(() => {}), 1500);
		return () => clearInterval(t);
	}, [busy]);

	async function restore(id: string) {
		setMsg({ kind: "busy", text: "Restoring. Modules are downloaded and installed again, so this can take a few minutes…" });
		try {
			const r = await api<{ notes: string[] }>("/backup/restore", { body: { id, password: askPassword === id ? password : undefined } });
			setMsg({ kind: "ok", text: "Restored. The mirror shows your backed-up layout.", list: r.notes });
			setAskPassword(undefined);
			onRestored(r.notes);
		} catch (e) {
			const a = e as ApiError & { status: number };
			if (a.status === 401) {
				setAskPassword(id);
				setMsg({ kind: "error", text: a.message });
			} else setMsg({ kind: "error", text: a.message, list: a.problems });
		}
	}

	return (
		<>
			<ul className="list">
				{backups.map((b, i) => (
					<li key={b.id}>
						<div>
							<strong>{when(b.createdAt)}</strong> {i === 0 && <span className="pill accent">latest</span>}
							<p className="muted small">
								From {b.device ?? "a mirror"}
								{b.size ? ` · ${Math.max(1, Math.round(b.size / 1024))} KB` : ""}
							</p>
							{askPassword === b.id && (
								<div className="inline">
									<input type="password" autoFocus placeholder="That mirror's control-panel password" value={password} onChange={(e) => setPassword(e.target.value)} />
								</div>
							)}
						</div>
						<div className="actions">
							<button className={i === 0 ? "primary" : ""} disabled={busy || (askPassword === b.id && !password)} onClick={() => restore(b.id)}>
								Restore
							</button>
						</div>
					</li>
				))}
			</ul>
			<Banner msg={msg} progress={progress} />
		</>
	);
}

/** Settings card: Drive connection, backups and restore. */
export function BackupCard() {
	const [status, setStatus] = useState<BackupStatus>();
	const [backups, setBackups] = useState<DriveBackup[]>();
	const [msg, setMsg] = useState<Msg>();
	const [showRestore, setShowRestore] = useState(false);
	const load = async () => {
		const s = await api<BackupStatus>("/backup");
		setStatus(s);
		if (s.drive && !s.drive.needsReconnect)
			api<{ backups: DriveBackup[] }>("/backup/list")
				.then((r) => setBackups(r.backups))
				.catch(async (e) => {
					setMsg({ kind: "error", text: e.message });
					setStatus(await api<BackupStatus>("/backup"));
				});
	};
	useEffect(() => {
		load();
	}, []);

	async function backupNow() {
		setMsg({ kind: "busy", text: "Backing up…" });
		try {
			const r = await api<{ notes: string[] }>("/backup/run", { body: {} });
			setMsg({ kind: "ok", text: "Backed up to Google Drive.", list: r.notes });
			load();
		} catch (e) {
			setMsg({ kind: "error", text: (e as ApiError).message });
		}
	}
	async function disconnect() {
		if (!confirm("Stop backing up to Google Drive? Backups already there stay in your Drive.")) return;
		await api("/backup/drive", { method: "DELETE" });
		setBackups(undefined);
		load();
	}

	if (!status) return null;
	return (
		<section className="card">
			<h3>Backup to Google Drive</h3>
			<p className="muted">
				Keeps a copy of this mirror (layout, settings, styles, add-on modules and their sign-ins, and your private values) in a
				"RobinMirror backups" folder in your Google Drive. Backups are locked with this control panel's password before they
				leave the device, so Google can't read them. A new mirror can restore one during its first setup.
			</p>
			{!status.clientConfigured ? (
				<GoogleClientStep onDone={load} />
			) : !status.drive || status.drive.needsReconnect ? (
				<ConnectDrive onConnected={load} label={status.drive ? "Reconnect Google Drive" : "Connect Google Drive"} />
			) : (
				<>
					<p>
						Backing up to <b>{status.drive.email}</b>'s Drive{" "}
						{status.lastBackupAt ? <>· last backup {when(status.lastBackupAt)}</> : <>· no backup yet</>}. RobinMirror checks
						every 10 minutes and backs up when something changed.
					</p>
					{status.lastError && <div className="banner error">Last backup failed: {status.lastError}</div>}
					{!status.keyReady && <div className="banner busy">Sign out and back in once to turn on backups (the backup key is made from your password).</div>}
					<div className="actions">
						<button className="primary" disabled={msg?.kind === "busy" || !status.keyReady} onClick={backupNow}>
							Back up now
						</button>
						<button onClick={() => setShowRestore(!showRestore)}>{showRestore ? "Hide backups" : `Backups (${backups?.length ?? "…"})`}</button>
						<button className="danger" onClick={disconnect}>
							Disconnect
						</button>
					</div>
					<Banner msg={msg} />
					{showRestore && backups && (backups.length ? <RestoreList backups={backups} onRestored={() => load()} /> : <p className="muted">No backups yet.</p>)}
				</>
			)}
		</section>
	);
}

/** First run on a new mirror: Google, then Drive, then restore the latest backup or start fresh. */
export function Welcome({ onDone }: { onDone: () => void }) {
	const [status, setStatus] = useState<BackupStatus>();
	const [backups, setBackups] = useState<DriveBackup[]>();
	const [error, setError] = useState<string>();
	const [mode, setMode] = useState<"restore" | "import">("restore");
	const [restored, setRestored] = useState(false);
	const load = async () => {
		const s = await api<BackupStatus>("/backup");
		setStatus(s);
		if (s.drive && !s.drive.needsReconnect) {
			setBackups(undefined);
			api<{ backups: DriveBackup[] }>("/backup/list")
				.then((r) => setBackups(r.backups))
				.catch(async (e) => {
					setError(e.message);
					// A sign-in Drive can't use sends the setup back to the Connect step.
					setStatus(await api<BackupStatus>("/backup"));
				});
		}
	};
	useEffect(() => {
		load();
	}, []);
	const finish = (how: string) => api("/welcome/done", { body: { how } }).then(onDone);

	if (!status) return <p className="muted">Loading…</p>;
	const step = !status.clientConfigured ? 1 : !status.drive || status.drive.needsReconnect ? 2 : 3;
	return (
		<div className="welcome">
			<h2>Welcome to RobinMirror</h2>
			<p className="muted">Three quick steps. Your settings stay on this mirror, with an encrypted copy in your own Google Drive.</p>
			<ol className="steps">
				<li className={step > 1 ? "done" : ""}>Google sign-in {step > 1 && "✓"}</li>
				<li className={step > 2 ? "done" : ""}>Google Drive {step > 2 && `✓ ${status.drive?.email}`}</li>
				<li>Restore a backup or start fresh</li>
			</ol>
			<section className="card">
				{step === 1 && (
					<>
						<h3>1. Google sign-in</h3>
						<GoogleClientStep onDone={load} />
					</>
				)}
				{step === 2 && (
					<>
						<h3>2. Connect Google Drive</h3>
						<p className="muted">RobinMirror looks there for a backup of your mirror, and keeps backing up to it from now on.</p>
						{error && <div className="banner error">{error}</div>}
						<ConnectDrive onConnected={load} />
					</>
				)}
				{step === 3 && !restored && (
					<>
						<h3>3. Restore or start fresh</h3>
						{error && <div className="banner error">{error}</div>}
						{!backups && !error && <p className="muted">Looking for backups…</p>}
						{backups && backups.length > 0 && mode === "restore" && (
							<>
								<p>Found {backups.length === 1 ? "a backup" : `${backups.length} backups`} in your Google Drive. Restore the latest to get your mirror back as it was.</p>
								<RestoreList backups={backups.slice(0, 5)} onRestored={() => setRestored(true)} />
							</>
						)}
						{backups && backups.length === 0 && mode === "restore" && <p>No backups in your Google Drive yet. Continue, and RobinMirror backs up this mirror from now on.</p>}
						{mode === "import" && <ImportCard onImported={() => finish("imported")} />}
						<div className="actions">
							{backups && backups.length === 0 && mode === "restore" && (
								<button className="primary" onClick={() => finish("fresh")}>
									Continue
								</button>
							)}
							{backups && backups.length > 0 && mode === "restore" && <button onClick={() => finish("fresh")}>Continue without restoring</button>}
							{mode === "restore" ? (
								<button onClick={() => setMode("import")}>Bring over an existing MagicMirror² instead</button>
							) : (
								<button onClick={() => setMode("restore")}>Back</button>
							)}
						</div>
					</>
				)}
				{restored && (
					<>
						<h3>All set</h3>
						<p>Your mirror is restored and backups to Google Drive are on.</p>
						<button className="primary" onClick={() => finish("restored")}>
							Open the control panel
						</button>
					</>
				)}
			</section>
			<button className="link small" onClick={() => finish("skipped")}>
				Skip setup for now
			</button>
		</div>
	);
}
