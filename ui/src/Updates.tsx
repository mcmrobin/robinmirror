import { useEffect, useState } from "react";
import { api } from "./api.ts";

interface Item {
	target: string;
	name: string;
	available?: string;
	changes?: string[];
	skipped?: string;
}
interface HistoryEntry {
	at: string;
	target: string;
	from: string;
	to: string;
	result: string;
	detail?: string;
}
interface Outcome {
	target: string;
	result: string;
	detail?: string;
}

const RESULT_TEXT: Record<string, string> = {
	updated: "Updated",
	"rolled-back": "Broke the mirror, so it was undone",
	failed: "Failed and needs attention",
	skipped: "Skipped",
	"up-to-date": "Up to date"
};

export function UpdatesPage() {
	const [items, setItems] = useState<Item[]>();
	const [history, setHistory] = useState<HistoryEntry[]>([]);
	const [pinned, setPinned] = useState<string[]>([]);
	const [checking, setChecking] = useState(false);
	const [running, setRunning] = useState(false);
	const [outcomes, setOutcomes] = useState<Outcome[]>();

	const loadHistory = () =>
		api<{ history: HistoryEntry[]; pinned: string[] }>("/updates/history").then((r) => {
			setHistory(r.history);
			setPinned(r.pinned);
		});
	const check = async () => {
		setChecking(true);
		try {
			setItems((await api<{ items: Item[] }>("/updates/check")).items);
		} finally {
			setChecking(false);
		}
	};
	useEffect(() => {
		loadHistory();
		check();
	}, []);

	async function runAll() {
		setRunning(true);
		setOutcomes(undefined);
		try {
			setOutcomes((await api<{ outcomes: Outcome[] }>("/updates/run", { body: {} })).outcomes);
		} finally {
			setRunning(false);
			await Promise.all([loadHistory(), check()]);
		}
	}

	async function togglePin(target: string) {
		const r = await api<{ pinned: string[] }>("/updates/pin", { body: { target, pinned: !pinned.includes(target) } });
		setPinned(r.pinned);
		check();
	}

	const available = items?.filter((i) => i.available) ?? [];

	return (
		<div className="updates-page">
			<div className="toolbar">
				<div>
					<h2>Updates</h2>
					<p className="muted">
						MagicMirror² and add-on modules update automatically every night. Each update is checked after it's applied and
						undone if the mirror doesn't come back healthy.
					</p>
				</div>
				<div className="actions">
					<button onClick={check} disabled={checking || running}>
						{checking ? "Checking…" : "Check now"}
					</button>
					<button className="primary" onClick={runAll} disabled={running || available.length === 0}>
						{running ? "Updating…" : `Update now${available.length ? ` (${available.length})` : ""}`}
					</button>
				</div>
			</div>

			{outcomes && (
				<div className="banner ok">
					{outcomes.length === 0 ? "Nothing to update." : outcomes.map((o) => <div key={o.target}>{`${o.target}: ${RESULT_TEXT[o.result] ?? o.result}${o.detail ? ` (${o.detail})` : ""}`}</div>)}
				</div>
			)}

			<section className="card">
				<h3>Available</h3>
				{!items && <p className="muted">Checking…</p>}
				{items && items.length === 0 && <p className="muted">Everything is up to date.</p>}
				<ul className="list">
					{items?.map((i) => (
						<li key={i.target}>
							<div>
								<strong>{i.name}</strong>{" "}
								{i.available ? <span className="pill accent">→ {i.available}</span> : <span className="muted small">{i.skipped}</span>}
								{i.changes && i.changes.length > 0 && (
									<ul className="changes">
										{i.changes.slice(0, 5).map((c, n) => (
											<li key={n}>{c}</li>
										))}
									</ul>
								)}
							</div>
							<button className="link" onClick={() => togglePin(i.target)}>
								{pinned.includes(i.target) ? "Unpin" : "Pin this version"}
							</button>
						</li>
					))}
				</ul>
				{pinned.length > 0 && (
					<p className="muted small">
						Pinned (not updated automatically):{" "}
						{pinned.map((p) => (
							<button key={p} className="link small" onClick={() => togglePin(p)}>
								{p.replace(/^module:/, "")} ✕
							</button>
						))}
					</p>
				)}
			</section>

			<section className="card">
				<h3>History</h3>
				{history.length === 0 && <p className="muted">No updates yet.</p>}
				<table className="history">
					<tbody>
						{history.map((h, i) => (
							<tr key={i}>
								<td className="muted small">{new Date(h.at).toLocaleString()}</td>
								<td>{h.target.replace(/^module:/, "")}</td>
								<td className={`result ${h.result}`}>{RESULT_TEXT[h.result] ?? h.result}</td>
								<td className="muted small">{h.detail}</td>
							</tr>
						))}
					</tbody>
				</table>
			</section>
		</div>
	);
}
