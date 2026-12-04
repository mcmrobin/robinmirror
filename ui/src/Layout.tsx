import {
	closestCorners,
	DndContext,
	DragOverlay,
	KeyboardSensor,
	PointerSensor,
	useDroppable,
	useSensor,
	useSensors,
	type DragEndEvent,
	type DragOverEvent,
	type DragStartEvent
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy, arrayMove } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useEffect, useMemo, useState } from "react";
import { api, ApiError, REGION_LABELS, type InstalledModule, type MirrorConfig, type ModuleEntry } from "./api.ts";
import { ModuleEditor } from "./ModuleEditor.tsx";

const HIDDEN = "hidden";
type Containers = Record<string, string[]>;

/** Screen rows, top to bottom; each row holds one or three regions. */
const ROWS: string[][] = [
	["top_bar"],
	["top_left", "top_center", "top_right"],
	["upper_third"],
	["middle_center"],
	["lower_third"],
	["bottom_left", "bottom_center", "bottom_right"],
	["bottom_bar"]
];
const EXTRA = ["fullscreen_above", "fullscreen_below", HIDDEN];

function toContainers(cfg: MirrorConfig, regions: string[]): Containers {
	const c: Containers = Object.fromEntries([...regions, HIDDEN].map((r) => [r, [] as string[]]));
	for (const m of cfg.modules) (c[m.position && c[m.position] ? m.position : HIDDEN] ??= []).push(m.uid);
	return c;
}

function fromContainers(cfg: MirrorConfig, c: Containers, byUid: Map<string, ModuleEntry>): MirrorConfig {
	const modules: ModuleEntry[] = [];
	for (const [region, uids] of Object.entries(c)) {
		for (const uid of uids) {
			const m = byUid.get(uid);
			if (!m) continue;
			const { position: _p, ...rest } = m;
			modules.push(region === HIDDEN ? rest : { ...rest, position: region });
		}
	}
	return { ...cfg, modules };
}

export function LayoutPage() {
	const [saved, setSaved] = useState<MirrorConfig>();
	const [regions, setRegions] = useState<string[]>([]);
	const [containers, setContainers] = useState<Containers>({});
	const [entries, setEntries] = useState<Map<string, ModuleEntry>>(new Map());
	const [installed, setInstalled] = useState<InstalledModule[]>([]);
	const [activeId, setActiveId] = useState<string>();
	const [editing, setEditing] = useState<string>();
	const [adding, setAdding] = useState<string>();
	const [status, setStatus] = useState<{ kind: "busy" | "ok" | "error"; text: string; problems?: string[] }>();

	const load = async () => {
		const r = await api<{ config: MirrorConfig; regions: string[] }>("/config");
		setSaved(r.config);
		setRegions(r.regions);
		setContainers(toContainers(r.config, r.regions));
		setEntries(new Map(r.config.modules.map((m) => [m.uid, m])));
	};
	useEffect(() => {
		load();
		api<{ modules: InstalledModule[] }>("/modules/installed").then((r) => setInstalled(r.modules));
	}, []);

	const draft = useMemo(() => (saved ? fromContainers(saved, containers, entries) : undefined), [saved, containers, entries]);
	const dirty = useMemo(() => !!saved && !!draft && JSON.stringify(normalize(saved)) !== JSON.stringify(normalize(draft)), [saved, draft]);

	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
	);

	const findContainer = (id: string) => (id in containers ? id : Object.keys(containers).find((k) => containers[k].includes(id)));

	function onDragStart(e: DragStartEvent) {
		setActiveId(String(e.active.id));
	}

	function onDragOver(e: DragOverEvent) {
		const from = findContainer(String(e.active.id));
		const to = e.over ? findContainer(String(e.over.id)) : undefined;
		if (!from || !to || from === to) return;
		setContainers((c) => {
			const item = String(e.active.id);
			const overIndex = c[to].indexOf(String(e.over!.id));
			const next = { ...c, [from]: c[from].filter((x) => x !== item), [to]: [...c[to]] };
			next[to].splice(overIndex >= 0 ? overIndex : next[to].length, 0, item);
			return next;
		});
	}

	function onDragEnd(e: DragEndEvent) {
		setActiveId(undefined);
		const from = findContainer(String(e.active.id));
		const to = e.over ? findContainer(String(e.over.id)) : undefined;
		if (!from || !to || from !== to) return;
		const a = containers[from].indexOf(String(e.active.id));
		const b = containers[to].indexOf(String(e.over!.id));
		if (a !== b && b >= 0) setContainers((c) => ({ ...c, [to]: arrayMove(c[to], a, b) }));
	}

	function addModule(region: string, name: string) {
		const uid = crypto.randomUUID();
		setEntries((m) => new Map(m).set(uid, { uid, module: name, config: {} }));
		setContainers((c) => ({ ...c, [region]: [...(c[region] ?? []), uid] }));
		setAdding(undefined);
		setEditing(uid);
	}

	function removeEntry(uid: string) {
		setContainers((c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.filter((x) => x !== uid)])));
		setEntries((m) => {
			const n = new Map(m);
			n.delete(uid);
			return n;
		});
		setEditing(undefined);
	}

	async function save() {
		if (!draft) return;
		setStatus({ kind: "busy", text: "Applying to the mirror… it restarts and is checked, which takes about half a minute." });
		try {
			const r = await api<{ config: MirrorConfig; notes?: string[] }>("/config", { method: "PUT", body: { config: draft } });
			// The server swaps personal values for references to the encrypted store.
			setSaved(r.config);
			setEntries(new Map(r.config.modules.map((m) => [m.uid, m])));
			setStatus({ kind: "ok", text: "Saved. The mirror is showing the new layout." });
		} catch (e) {
			const err = e as ApiError;
			setStatus({ kind: "error", text: err.message, problems: err.problems });
		}
	}

	function discard() {
		if (!saved) return;
		setContainers(toContainers(saved, regions));
		setEntries(new Map(saved.modules.map((m) => [m.uid, m])));
		setStatus(undefined);
	}

	if (!saved) return <p className="muted">Loading layout…</p>;
	const editingEntry = editing ? entries.get(editing) : undefined;

	return (
		<div className="layout-page">
			<div className="toolbar">
				<div>
					<h2>Layout</h2>
					<p className="muted">Drag modules between areas of the screen. Click a module to change its settings.</p>
				</div>
				<div className="actions">
					{dirty && (
						<button onClick={discard} disabled={status?.kind === "busy"}>
							Discard changes
						</button>
					)}
					<button className="primary" onClick={save} disabled={!dirty || status?.kind === "busy"}>
						Save to mirror
					</button>
				</div>
			</div>
			{status && (
				<div className={`banner ${status.kind}`}>
					{status.text}
					{status.problems && status.problems.length > 0 && (
						<ul>
							{status.problems.map((p, i) => (
								<li key={i}>{p}</li>
							))}
						</ul>
					)}
				</div>
			)}

			<DndContext sensors={sensors} collisionDetection={closestCorners} onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd}>
				<div className="screen" aria-label="Mirror screen">
					{ROWS.map((row, i) => (
						<div key={i} className={`row cols-${row.length}`}>
							{row.map((r) => (
								<Region key={r} id={r} items={containers[r] ?? []} entries={entries} onEdit={setEditing} onAdd={() => setAdding(r)} />
							))}
						</div>
					))}
				</div>
				<div className="extra-regions">
					{EXTRA.map((r) => (
						<Region key={r} id={r} items={containers[r] ?? []} entries={entries} onEdit={setEditing} onAdd={() => setAdding(r)} />
					))}
				</div>
				<DragOverlay>{activeId && entries.get(activeId) ? <Card entry={entries.get(activeId)!} overlay /> : null}</DragOverlay>
			</DndContext>

			{adding && (
				<div className="modal-backdrop" onClick={() => setAdding(undefined)}>
					<div className="card modal" onClick={(e) => e.stopPropagation()}>
						<h3>Add to {REGION_LABELS[adding]}</h3>
						<p className="muted">Installed modules. Install more on the Modules page.</p>
						<div className="pick-list">
							{installed.map((m) => (
								<button key={m.name} onClick={() => addModule(adding, m.name)}>
									<strong>{m.name}</strong>
									<span className="muted">{m.source === "default" ? "built in" : m.description ?? ""}</span>
								</button>
							))}
						</div>
						<button onClick={() => setAdding(undefined)}>Cancel</button>
					</div>
				</div>
			)}

			{editingEntry && (
				<ModuleEditor
					key={editingEntry.uid}
					entry={editingEntry}
					onChange={(next) => setEntries((m) => new Map(m).set(next.uid, next))}
					onRemove={() => removeEntry(editingEntry.uid)}
					onClose={() => setEditing(undefined)}
				/>
			)}
		</div>
	);
}

/** Order-insensitive across regions, order-sensitive within a region. */
function normalize(cfg: MirrorConfig) {
	const byRegion: Record<string, unknown[]> = {};
	for (const m of cfg.modules) (byRegion[m.position ?? HIDDEN] ??= []).push([m.uid, m.module, m.header ?? "", JSON.stringify(m.config), m.disabled ?? false]);
	return Object.keys(byRegion).sort().map((k) => [k, byRegion[k]]);
}

function Region(props: { id: string; items: string[]; entries: Map<string, ModuleEntry>; onEdit: (uid: string) => void; onAdd: () => void }) {
	const { setNodeRef, isOver } = useDroppable({ id: props.id });
	return (
		<section ref={setNodeRef} className={`region ${isOver ? "over" : ""} ${props.items.length ? "" : "empty"}`}>
			<header>
				<span>{REGION_LABELS[props.id] ?? props.id}</span>
				<button className="icon" title={`Add a module to ${REGION_LABELS[props.id]}`} onClick={props.onAdd}>
					+
				</button>
			</header>
			<SortableContext id={props.id} items={props.items} strategy={verticalListSortingStrategy}>
				{props.items.map((uid) => {
					const e = props.entries.get(uid);
					return e ? <SortableCard key={uid} entry={e} onEdit={() => props.onEdit(uid)} /> : null;
				})}
			</SortableContext>
		</section>
	);
}

function SortableCard({ entry, onEdit }: { entry: ModuleEntry; onEdit: () => void }) {
	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: entry.uid });
	return (
		<div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.3 : 1 }}>
			<Card entry={entry} onEdit={onEdit} handle={{ ...attributes, ...listeners }} />
		</div>
	);
}

function Card({ entry, onEdit, handle, overlay }: { entry: ModuleEntry; onEdit?: () => void; handle?: object; overlay?: boolean }) {
	return (
		<div className={`module-card ${overlay ? "overlay" : ""} ${entry.disabled ? "disabled" : ""}`}>
			<span className="grip" {...handle} aria-label={`Move ${entry.module}`}>
				⋮⋮
			</span>
			<button className="module-name" onClick={onEdit}>
				<strong>{entry.header || entry.module}</strong>
				{entry.header && <span className="muted"> {entry.module}</span>}
				{entry.disabled && <span className="pill">off</span>}
			</button>
		</div>
	);
}
