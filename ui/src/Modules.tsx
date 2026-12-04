import { useEffect, useState } from "react";
import { api, ApiError, type CatalogEntry, type InstalledModule } from "./api.ts";

export function ModulesPage() {
	const [installed, setInstalled] = useState<InstalledModule[]>();
	const [q, setQ] = useState("");
	const [results, setResults] = useState<{ total: number; modules: CatalogEntry[] }>();
	const [busy, setBusy] = useState<string>();
	const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string }>();
	const [customUrl, setCustomUrl] = useState("");

	const load = () => api<{ modules: InstalledModule[] }>("/modules/installed").then((r) => setInstalled(r.modules));
	useEffect(() => {
		load();
	}, []);
	useEffect(() => {
		const t = setTimeout(() => {
			api<{ total: number; modules: CatalogEntry[] }>(`/modules/catalog?q=${encodeURIComponent(q)}`)
				.then(setResults)
				.catch(() => setResults({ total: 0, modules: [] }));
		}, 250);
		return () => clearTimeout(t);
	}, [q]);

	async function install(url: string, name: string) {
		setBusy(name);
		setMsg(undefined);
		try {
			await api("/modules/install", { body: { url } });
			setMsg({ kind: "ok", text: `${name} is installed. Add it to the screen from the Layout page.` });
			await load();
		} catch (e) {
			setMsg({ kind: "error", text: `Couldn't install ${name}: ${(e as ApiError).message}` });
		} finally {
			setBusy(undefined);
		}
	}

	async function remove(name: string) {
		if (!confirm(`Remove ${name} from this mirror?`)) return;
		setBusy(name);
		try {
			await api(`/modules/${encodeURIComponent(name)}`, { method: "DELETE" });
			await load();
		} catch (e) {
			setMsg({ kind: "error", text: (e as ApiError).message });
		} finally {
			setBusy(undefined);
		}
	}

	const installedNames = new Set(installed?.map((m) => m.name.toLowerCase()));

	return (
		<div className="modules-page">
			<h2>Modules</h2>
			{msg && <div className={`banner ${msg.kind}`}>{msg.text}</div>}

			<section className="card">
				<h3>Installed</h3>
				{!installed && <p className="muted">Loading…</p>}
				<ul className="list">
					{installed?.map((m) => (
						<li key={m.name}>
							<div>
								<strong>{m.name}</strong> <span className="pill">{m.source === "default" ? "built in" : "add-on"}</span>
								{m.description && <p className="muted small">{m.description}</p>}
								{m.url && (
									<p className="muted small">
										<a href={m.url.replace(/\.git$/, "")} target="_blank" rel="noreferrer">
											{m.url.replace(/^https:\/\//, "").replace(/\.git$/, "")}
										</a>{" "}
										@ {m.commit}
									</p>
								)}
							</div>
							{m.source === "third-party" && (
								<button className="danger" disabled={busy === m.name} onClick={() => remove(m.name)}>
									Remove
								</button>
							)}
						</li>
					))}
				</ul>
			</section>

			<section className="card">
				<h3>Find more</h3>
				<p className="muted">From the MagicMirror² community module list.</p>
				<input className="search" placeholder="Search, e.g. calendar, transit, stocks" value={q} onChange={(e) => setQ(e.target.value)} />
				{results && <p className="muted small">{results.total} matches{results.total > results.modules.length ? `, showing the ${results.modules.length} most starred` : ""}</p>}
				<ul className="list">
					{results?.modules.map((m) => (
						<li key={m.id}>
							<div>
								<strong>{m.name}</strong> {m.category && <span className="pill">{m.category}</span>}
								<span className="muted small"> ★ {m.stars ?? 0} · by {m.maintainer ?? "unknown"}</span>
								<p className="small">{m.description}</p>
								<a className="small" href={m.url} target="_blank" rel="noreferrer">
									Read about it
								</a>
							</div>
							{installedNames.has(m.name.toLowerCase()) ? (
								<span className="muted">Installed</span>
							) : (
								<button disabled={!!busy} onClick={() => install(m.url, m.name)}>
									{busy === m.name ? "Installing…" : "Install"}
								</button>
							)}
						</li>
					))}
				</ul>
			</section>

			<section className="card">
				<h3>Install from a link</h3>
				<p className="muted">For modules that aren't in the list. Paste the module's GitHub link.</p>
				<div className="inline">
					<input placeholder="https://github.com/someone/MMM-Something" value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} />
					<button disabled={!customUrl || !!busy} onClick={() => install(customUrl, customUrl.split("/").pop() ?? "module")}>
						Install
					</button>
				</div>
			</section>
		</div>
	);
}
