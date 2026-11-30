// The sidebar: workspace pages, a search box (⌘K), and services by category,
// each expandable into its resources (buckets, tables, functions…), like
// Notion's nested pages. A service's resources are fetched only while it is
// expanded and the emulator runs, and again after activity.

import { h, mount } from "./dom.ts";
import { CATEGORIES, SERVICES, type ServiceMeta } from "./catalog.ts";
import { state, subscribe, onActivity } from "./store.ts";

interface Route { page: string; parts: string[] }
interface TreeNode { label: string; parts: string[]; icon?: string }
interface Tree { status: "loading" | "ok" | "error"; groups: { title?: string; kind?: string; nodes: TreeNode[] }[]; error?: string }

export interface SidebarOptions {
	route: () => Route;
	href: (page: string, ...parts: string[]) => string;
	header: () => Node;
	local: { id: string; icon: string; title: string }[];
	tools: { id: string; icon: string; title: string }[];
	closeUi: () => void;
	onNavigate: () => void;
}

const EXPANDED_KEY = "aws-emulator-expanded";
const SHOW = 12;

export function createSidebar(nav: HTMLElement, o: SidebarOptions) {
	let expanded = new Set<string>();
	try { expanded = new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "[]")); } catch {}
	const saveExpanded = () => { try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded])); } catch {} };
	const trees = new Map<string, Tree>();
	const showAll = new Set<string>();
	let query = "";

	const search = h("input", { class: "nav-search", type: "search", placeholder: "Search services…  ⌘K", "aria-label": "Search services" });
	search.addEventListener("input", () => { query = search.value.trim().toLowerCase(); renderList(); });
	search.addEventListener("keydown", (e) => {
		if (e.key === "Escape") { search.value = ""; query = ""; renderList(); search.blur(); }
		if (e.key === "Enter") { const first = list.querySelector<HTMLAnchorElement>("a.svc-link"); if (first) { location.hash = first.getAttribute("href")!; search.blur(); } }
	});
	const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); search.focus(); search.select(); } };
	window.addEventListener("keydown", onKey);

	const head = h("div");
	const list = h("div", { class: "nav-list" });
	mount(nav, head, search, list, h("div", { class: "nav-foot" }, h("button", { class: "nav-item", type: "button", on: { click: o.closeUi } }, h("span", { class: "ni" }, "⤫"), "Close UI")));

	async function load(id: string) {
		if (state.phase !== "running") return;
		const had = trees.get(id);
		if (!had) { trees.set(id, { status: "loading", groups: [] }); renderList(); }
		try {
			const views = await import("./console/views.ts");
			const t = await views.serviceTree(id);
			trees.set(id, t ? { status: "ok", groups: t.groups } : { status: "loading", groups: [] });
		} catch (e) {
			trees.set(id, { status: "error", groups: [], error: (e as Error).message });
		}
		renderList();
	}
	const toggle = (id: string, open = !expanded.has(id)) => {
		if (open) { expanded.add(id); void load(id); } else expanded.delete(id);
		saveExpanded();
		renderList();
	};

	function renderList() {
		const r = o.route();
		const match = (s: ServiceMeta) => !query || s.title.toLowerCase().includes(query) || s.blurb.toLowerCase().includes(query) || s.id.includes(query);
		const sections: Node[] = [];
		if (!query) sections.push(...o.local.map((p) => item(p.icon, p.title, o.href(p.id), r.page === p.id && !r.parts.length)));
		for (const cat of CATEGORIES) {
			const svcs = SERVICES.filter((s) => s.category === cat && match(s));
			if (!svcs.length) continue;
			sections.push(h("div", { class: "nav-label" }, cat), ...svcs.map((s) => service(s, r)));
		}
		const tools = o.tools.filter((t) => !query || t.title.toLowerCase().includes(query));
		if (tools.length) sections.push(h("div", { class: "nav-label" }, "Tools"), ...tools.map((p) => item(p.icon, p.title, o.href(p.id), r.page === p.id)));
		if (!sections.length) sections.push(h("div", { class: "nav-empty" }, "No service matches."));
		mount(list, ...sections);
	}

	function item(icon: string, title: string, to: string, active: boolean, cls = "") {
		return h("a", { class: `nav-item ${cls}${active ? " active" : ""}`, href: to, on: { click: o.onNavigate } }, h("span", { class: "ni" }, icon), h("span", { class: "nl" }, title));
	}

	function service(s: ServiceMeta, r: Route): Node {
		const open = expanded.has(s.id) && !query;
		const row = h("div", { class: `nav-item svc${r.page === s.id && !r.parts.length ? " active" : ""}` },
			h("button", { class: `chev${open ? " open" : ""}`, type: "button", "aria-label": open ? `Collapse ${s.title}` : `Expand ${s.title}`, "aria-expanded": String(open), on: { click: (e) => { e.preventDefault(); toggle(s.id); } } }, "›"),
			h("a", { class: "svc-link", href: o.href(s.id), on: { click: () => { if (!expanded.has(s.id)) toggle(s.id, true); o.onNavigate(); } } }, h("span", { class: "ni" }, s.icon), h("span", { class: "nl" }, s.title)),
			trees.get(s.id)?.status === "ok" ? h("span", { class: "nav-count" }, String(trees.get(s.id)!.groups.reduce((n, g) => n + g.nodes.length, 0))) : null);
		if (!open) return row;
		const t = trees.get(s.id);
		const kids: Node[] = [];
		if (state.phase !== "running") kids.push(h("div", { class: "nav-note" }, "Starts with the emulator"));
		else if (!t || t.status === "loading") kids.push(h("div", { class: "nav-note" }, "Loading…"));
		else if (t.status === "error") kids.push(h("div", { class: "nav-note" }, "Couldn't list resources"));
		else {
			for (const g of t.groups) {
				if (g.title) kids.push(h("a", { class: "nav-item sub kind", href: o.href(s.id, g.kind!), on: { click: o.onNavigate } }, h("span", { class: "nl" }, g.title), h("span", { class: "nav-count" }, String(g.nodes.length))));
				const key = `${s.id}/${g.kind ?? ""}`;
				const nodes = showAll.has(key) ? g.nodes : g.nodes.slice(0, SHOW);
				for (const n of nodes) kids.push(item(n.icon ?? "•", n.label, o.href(s.id, ...n.parts), r.page === s.id && r.parts.join("/") === n.parts.join("/"), `sub${g.title ? " deep" : ""}`));
				if (g.nodes.length > SHOW && !showAll.has(key)) kids.push(h("button", { class: `nav-item sub more${g.title ? " deep" : ""}`, type: "button", on: { click: () => { showAll.add(key); renderList(); } } }, `${g.nodes.length - SHOW} more…`));
				if (!g.nodes.length) kids.push(h("div", { class: `nav-note${g.title ? " deep" : ""}` }, "Empty"));
			}
		}
		return h("div", { class: "svc-group" }, row, h("div", { class: "svc-kids" }, ...kids));
	}

	// Opening a resource page expands its service, as Notion opens a page's parents.
	const syncRoute = () => {
		const r = o.route();
		if (SERVICES.some((s) => s.id === r.page) && r.parts.length && !expanded.has(r.page)) toggle(r.page, true);
		else renderList();
	};

	let wasRunning = state.phase === "running";
	const unsub = subscribe(() => {
		mount(head, o.header());
		if (!wasRunning && state.phase === "running") { wasRunning = true; for (const id of expanded) void load(id); }
	});
	let debounce = 0;
	const offActivity = onActivity(() => { clearTimeout(debounce); debounce = window.setTimeout(() => { for (const id of expanded) void load(id); }, 1500); });

	mount(head, o.header());
	renderList();
	for (const id of expanded) void load(id);

	return {
		render: syncRoute,
		destroy() { unsub(); offActivity(); clearTimeout(debounce); window.removeEventListener("keydown", onKey); },
	};
}
