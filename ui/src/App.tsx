import { useEffect, useState } from "react";
import { api, ApiError } from "./api.ts";
import { Welcome } from "./Backup.tsx";
import { CalendarsPage } from "./Calendars.tsx";
import { LayoutPage } from "./Layout.tsx";
import { ModulesPage } from "./Modules.tsx";
import { SettingsPage } from "./Settings.tsx";
import { UpdatesPage } from "./Updates.tsx";

type Tab = "layout" | "calendars" | "modules" | "updates" | "settings";
const TABS: { id: Tab; label: string }[] = [
	{ id: "layout", label: "Layout" },
	{ id: "calendars", label: "Calendars" },
	{ id: "modules", label: "Modules" },
	{ id: "updates", label: "Updates" },
	{ id: "settings", label: "Settings" }
];

export function App() {
	const [session, setSession] = useState<{ setUp: boolean; signedIn: boolean }>();
	const [tab, setTab] = useState<Tab>(() => (location.hash.slice(1) as Tab) || "layout");

	const [welcomeDone, setWelcomeDone] = useState<boolean>();
	const refresh = () =>
		api<{ setUp: boolean; signedIn: boolean }>("/auth/session").then(async (s) => {
			if (s.signedIn) setWelcomeDone((await api<{ done: boolean }>("/welcome")).done);
			setSession(s);
		});
	useEffect(() => {
		refresh();
	}, []);
	useEffect(() => {
		location.hash = tab;
	}, [tab]);

	if (!session) return <div className="center muted">Loading…</div>;
	if (!session.signedIn) return <SignIn firstRun={!session.setUp} onDone={refresh} />;
	if (welcomeDone === false)
		return (
			<div className="app">
				<main>
					<Welcome onDone={() => setWelcomeDone(true)} />
				</main>
			</div>
		);

	return (
		<div className="app">
			<header className="topbar">
				<div className="brand">
					<span className="logo" aria-hidden>◐</span> RobinMirror
				</div>
				<nav>
					{TABS.map((t) => (
						<button key={t.id} className={t.id === tab ? "tab active" : "tab"} onClick={() => setTab(t.id)}>
							{t.label}
						</button>
					))}
				</nav>
				<button className="link" onClick={() => api("/auth/logout", { body: {} }).then(refresh)}>
					Sign out
				</button>
			</header>
			<main>
				{tab === "layout" && <LayoutPage />}
				{tab === "calendars" && <CalendarsPage />}
				{tab === "modules" && <ModulesPage />}
				{tab === "updates" && <UpdatesPage />}
				{tab === "settings" && <SettingsPage />}
			</main>
		</div>
	);
}

function SignIn({ firstRun, onDone }: { firstRun: boolean; onDone: () => void }) {
	const [password, setPassword] = useState("");
	const [confirm, setConfirm] = useState("");
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	async function submit(e: React.FormEvent) {
		e.preventDefault();
		setError(undefined);
		if (firstRun && password !== confirm) return setError("The passwords don't match");
		setBusy(true);
		try {
			await api(firstRun ? "/auth/setup" : "/auth/login", { body: { password } });
			onDone();
		} catch (err) {
			setError(err instanceof ApiError ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<form className="card signin" onSubmit={submit}>
			<h1>
				<span className="logo" aria-hidden>◐</span> RobinMirror
			</h1>
			<p className="muted">
				{firstRun
					? "Choose a password for this mirror's control panel. It also locks your backups, so if you're setting up a mirror again, use the same password as before."
					: "Sign in to manage your mirror."}
			</p>
			<label>
				Password
				<input type="password" autoFocus autoComplete={firstRun ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
			</label>
			{firstRun && (
				<label>
					Confirm password
					<input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
				</label>
			)}
			{error && <p className="error">{error}</p>}
			<button className="primary" disabled={busy || !password}>
				{firstRun ? "Set password" : "Sign in"}
			</button>
		</form>
	);
}
