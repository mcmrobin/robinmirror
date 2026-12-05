import { useEffect, useState } from "react";
import { api, ApiError } from "./api.ts";

interface GoogleCalendar {
	id: string;
	summary: string;
	color?: string;
	primary?: boolean;
	feed?: string;
}
interface GoogleAccount {
	id: string;
	email: string;
	needsReconnect?: boolean;
	calendars: GoogleCalendar[];
}
interface Status {
	clientConfigured: boolean;
	clientId?: string;
	accounts: GoogleAccount[];
}

export function CalendarsPage() {
	const [status, setStatus] = useState<Status>();
	const [msg, setMsg] = useState<{ kind: "busy" | "ok" | "error"; text: string; problems?: string[] }>();
	const [editClient, setEditClient] = useState(false);
	const [pending, setPending] = useState(false);
	const [pasted, setPasted] = useState("");
	const [busyCal, setBusyCal] = useState<string>();

	const load = () => api<Status>("/google").then(setStatus);
	useEffect(() => {
		load();
	}, []);
	// While a sign-in is in progress, watch for it to finish in the other tab.
	useEffect(() => {
		if (!pending) return;
		const before = status?.accounts.length ?? 0;
		const t = setInterval(async () => {
			const s = await api<Status>("/google");
			if (s.accounts.length !== before || s.accounts.some((a, i) => a.needsReconnect !== status?.accounts[i]?.needsReconnect)) {
				setStatus(s);
				setPending(false);
				setMsg({ kind: "ok", text: "Google account connected. Tick the calendars to show on the mirror." });
			}
		}, 2000);
		return () => clearInterval(t);
	}, [pending]);

	const err = (e: unknown) => {
		const a = e as ApiError;
		setMsg({ kind: "error", text: a.message, problems: a.problems });
	};

	async function connect(reconnect?: string) {
		setMsg(undefined);
		try {
			const { url } = await api<{ url: string }>("/google/connect", { body: { reconnect } });
			window.open(url, "_blank", "noopener");
			setPending(true);
		} catch (e) {
			err(e);
		}
	}

	async function complete() {
		try {
			await api("/google/complete", { body: { url: pasted } });
			setPasted("");
			setPending(false);
			setMsg({ kind: "ok", text: "Google account connected. Tick the calendars to show on the mirror." });
			load();
		} catch (e) {
			err(e);
		}
	}

	async function toggle(account: GoogleAccount, cal: GoogleCalendar) {
		setBusyCal(cal.id);
		setMsg({ kind: "busy", text: `${cal.feed ? "Removing" : "Adding"} ${cal.summary}… the mirror restarts and is checked.` });
		try {
			await api(`/google/accounts/${account.id}/calendars`, { method: "PUT", body: { calendarId: cal.id, shown: !cal.feed } });
			setMsg({ kind: "ok", text: `${cal.summary} ${cal.feed ? "removed from" : "is now on"} the mirror.` });
			await load();
		} catch (e) {
			err(e);
		} finally {
			setBusyCal(undefined);
		}
	}

	async function refresh(account: GoogleAccount) {
		try {
			await api(`/google/accounts/${account.id}/refresh`, { body: {} });
			load();
		} catch (e) {
			err(e);
		}
	}

	async function remove(account: GoogleAccount) {
		if (!confirm(`Disconnect ${account.email}? Its calendars come off the mirror and RobinMirror's access is revoked.`)) return;
		setMsg({ kind: "busy", text: "Disconnecting…" });
		try {
			await api(`/google/accounts/${account.id}`, { method: "DELETE" });
			setMsg({ kind: "ok", text: `${account.email} disconnected.` });
			load();
		} catch (e) {
			err(e);
		}
	}

	if (!status) return <p className="muted">Loading…</p>;
	const showSetup = !status.clientConfigured || editClient;

	return (
		<div className="calendars-page">
			<h2>Calendars</h2>
			<p className="muted">
				Sign in with Google to show private calendars, including ones shared with you. Your sign-in is encrypted and kept on
				this mirror; events are fetched here and never stored anywhere else.
			</p>
			{msg && (
				<div className={`banner ${msg.kind}`}>
					{msg.text}
					{msg.problems && msg.problems.length > 0 && (
						<ul>
							{msg.problems.map((p, i) => (
								<li key={i}>{p}</li>
							))}
						</ul>
					)}
				</div>
			)}

			{showSetup ? (
				<ClientSetup
					onSaved={() => {
						setEditClient(false);
						load();
					}}
					canCancel={status.clientConfigured}
					onCancel={() => setEditClient(false)}
				/>
			) : (
				<section className="card">
					<div className="toolbar">
						<div>
							<h3>Google accounts</h3>
							<p className="muted small">
								Using your Google OAuth client {status.clientId?.slice(0, 12)}…{" "}
								<button className="link small" onClick={() => setEditClient(true)}>
									change
								</button>
							</p>
						</div>
						<button className="primary" onClick={() => connect()}>
							Connect a Google account
						</button>
					</div>

					{pending && (
						<div className="banner busy">
							Finish signing in in the Google tab that just opened.
							<p className="small" style={{ color: "var(--text)" }}>
								If you're not using a browser on the mirror itself, the last page will say it can't be reached. That's expected:
								copy that page's whole address from the address bar and paste it here.
							</p>
							<div className="inline">
								<input placeholder="http://127.0.0.1:8090/oauth/google/callback?state=…&code=…" value={pasted} onChange={(e) => setPasted(e.target.value)} />
								<button className="primary" disabled={!pasted} onClick={complete}>
									Finish
								</button>
								<button onClick={() => setPending(false)}>Cancel</button>
							</div>
						</div>
					)}

					{status.accounts.length === 0 && !pending && <p className="muted">No accounts connected yet.</p>}
					{status.accounts.map((a) => (
						<div key={a.id} className="account">
							<div className="account-head">
								<div>
									<strong>{a.email}</strong> {a.needsReconnect && <span className="pill warn">sign-in expired</span>}
								</div>
								<div className="actions">
									{a.needsReconnect ? (
										<button className="primary" onClick={() => connect(a.id)}>
											Reconnect
										</button>
									) : (
										<button onClick={() => refresh(a)}>Refresh list</button>
									)}
									<button className="danger" onClick={() => remove(a)}>
										Disconnect
									</button>
								</div>
							</div>
							<ul className="cal-list">
								{a.calendars.map((c) => (
									<li key={c.id}>
										<label className="check">
											<input type="checkbox" checked={!!c.feed} disabled={!!busyCal || a.needsReconnect} onChange={() => toggle(a, c)} />
											<span className="swatch" style={{ background: c.color ?? "#888" }} />
											{c.summary} {c.primary && <span className="pill">main</span>}
											{busyCal === c.id && <span className="muted small"> applying…</span>}
										</label>
									</li>
								))}
							</ul>
						</div>
					))}
				</section>
			)}

			<section className="card">
				<h3>Other ways to add a calendar</h3>
				<p className="muted">
					Any calendar with an iCal link (Google's "Secret address in iCal format", iCloud, Outlook, school or team calendars) can
					also be added from the Layout page: click the calendar module, then "Add a calendar". Those links are encrypted on the
					mirror too.
				</p>
			</section>
		</div>
	);
}

function ClientSetup({ onSaved, canCancel, onCancel }: { onSaved: () => void; canCancel: boolean; onCancel: () => void }) {
	const [clientId, setClientId] = useState("");
	const [secret, setSecret] = useState("");
	const [error, setError] = useState<string>();
	const port = location.port || "8090";

	async function fromFile(file: File | undefined) {
		if (!file) return;
		setError(undefined);
		try {
			const c = JSON.parse(await file.text());
			const k = c.installed ?? c.web;
			if (!c.installed) throw new Error(k ? "That file is for a Web application client. Create a Desktop app client instead." : "That isn't a Google client file.");
			await save(k.client_id, k.client_secret);
		} catch (e) {
			setError((e as Error).message);
		}
	}

	async function save(id = clientId, sec = secret) {
		setError(undefined);
		try {
			await api("/google/client", { method: "PUT", body: { clientId: id, clientSecret: sec } });
			onSaved();
		} catch (e) {
			setError((e as ApiError).message);
		}
	}

	return (
		<section className="card">
			<h3>One-time setup: your Google sign-in key</h3>
			<p className="muted">
				Google only lets apps read private calendars through a sign-in key ("OAuth client") that you create in your own Google
				account. It's free and takes about five minutes. RobinMirror never shares it.
			</p>
			<ol className="steps">
				<li>
					Open the{" "}
					<a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">
						Google Cloud console
					</a>{" "}
					and create a project named <b>RobinMirror</b>.
				</li>
				<li>
					Turn on the{" "}
					<a href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com" target="_blank" rel="noreferrer">
						Google Calendar API
					</a>{" "}
					for that project.
				</li>
				<li>
					Go to{" "}
					<a href="https://console.cloud.google.com/auth/branding" target="_blank" rel="noreferrer">
						Google Auth Platform
					</a>{" "}
					and fill in the app name (RobinMirror) and your email. Choose <b>External</b> as the audience.
				</li>
				<li>
					Under <b>Audience</b>, click <b>Publish app</b> if Google lets you. While an app is in "Testing", Google ends its
					sign-ins after 7 days; this page will then show "sign-in expired" with a Reconnect button. Google may call the app
					"unverified", which is normal for a personal app: when you sign in, click <i>Advanced → Go to RobinMirror</i>. If you
					don't want to reconnect weekly and can't publish, use a calendar's secret iCal link instead (see the bottom of this page).
				</li>
				<li>
					Under{" "}
					<a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer">
						Clients
					</a>
					, create a client with application type <b>Desktop app</b>. In the dialog that shows the new client, click{" "}
					<b>Download JSON</b> and choose that file below. (If you already have a MagicMirror² with MMM-GoogleCalendar, use
					"Bring over an existing MagicMirror²" in Settings instead: it reuses that client.)
				</li>
			</ol>
			<p className="muted small">
				Sign-ins come back to this mirror at http://127.0.0.1:{port}, which Google allows for desktop apps without any extra setup.
			</p>
			<label>
				Google client file (client_secret_….json or credentials.json)
				<input type="file" accept="application/json,.json" onChange={(e) => fromFile(e.target.files?.[0])} />
			</label>
			<details>
				<summary className="muted small">Or type the client ID and secret</summary>
			<label>
				Client ID
				<input placeholder="123456789-abc.apps.googleusercontent.com" value={clientId} onChange={(e) => setClientId(e.target.value)} />
			</label>
			<label>
				Client secret
				<input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} />
			</label>
				<button className="primary" disabled={!clientId || !secret} onClick={() => save()}>
					Save
				</button>
			</details>
			{error && <p className="error">{error}</p>}
			<div className="actions">
				{canCancel && <button onClick={onCancel}>Cancel</button>}
			</div>
		</section>
	);
}
