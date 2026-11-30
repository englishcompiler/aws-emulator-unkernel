// The Notion-style interface: a sidebar of pages, a breadcrumb bar, and
// pages built from a few block types (callouts, toggles, tables, code).
//
// "Close UI" tears all of it down (no DOM, no listeners, no timers) and
// leaves a one-line status bar; the choice is remembered. Service pages
// (console/views.ts, with the TLS client) load only when first opened.

import { h, mount, copyText, confirmButton } from "./dom.ts";
import { state, subscribe, type StepId } from "./store.ts";
import { boot, fetchEmulatorLog, freshStart, saveState, getMachine, autosaveOn, setAutosave } from "./boot.ts";
import { chooser, conflictBlock, connectBody, dbsBlock, tabsBlock, envText, NPX } from "./connect.ts";
import { SERVICES, CATEGORIES } from "./catalog.ts";
import { createSidebar } from "./sidebar.ts";

const UI_KEY = "unaws-ui";

interface PageDef { id: string; icon: string; title: string; service?: boolean }
const LOCAL: PageDef[] = [
	{ id: "home", icon: "🏠", title: "Home" },
	{ id: "connect", icon: "🔌", title: "Connect" },
	{ id: "log", icon: "📜", title: "Log" },
	{ id: "settings", icon: "⚙️", title: "Settings" },
];
const TOOLS: PageDef[] = [{ id: "request", icon: "🧪", title: "API request", service: true }];
export const PAGES: PageDef[] = [...LOCAL, ...SERVICES.map((s) => ({ id: s.id, icon: s.icon, title: s.title, service: true })), ...TOOLS];

const store = {
	get closed() { try { return localStorage.getItem(UI_KEY) === "closed"; } catch { return false; } },
	set closed(v: boolean) { try { v ? localStorage.setItem(UI_KEY, "closed") : localStorage.removeItem(UI_KEY); } catch {} },
};

// ---------------------------------------------------------------- routing
export interface Route { page: string; parts: string[] }
const route = (): Route => {
	const m = /^#\/([^?]*)/.exec(location.hash);
	const parts = (m?.[1] ?? "").split("/").filter(Boolean).map(decodeURIComponent);
	const page = PAGES.some((p) => p.id === parts[0]) ? parts[0]! : "home";
	return { page, parts: parts.slice(1) };
};
export const go = (page: string, ...parts: string[]) => { location.hash = `#/${[page, ...parts].map(encodeURIComponent).join("/")}`; };
export const href = (page: string, ...parts: string[]) => `#/${[page, ...parts].map(encodeURIComponent).join("/")}`;

// ---------------------------------------------------------------- shell
let teardown: (() => void) | null = null;

export function startUi() {
	if (store.closed) showBar(); else openUi();
}

function openUi() {
	store.closed = false;
	document.body.classList.remove("ui-closed");
	const bar = document.getElementById("bar")!;
	bar.hidden = true; bar.replaceChildren();
	const app = document.getElementById("app")!;
	const nav = h("nav", { class: "sidebar", "aria-label": "Pages" });
	const crumbs = h("div", { class: "crumbs" });
	const status = h("span", { class: "top-status" });
	const page = h("main", { class: "page" });
	const menuBtn = h("button", { class: "icon-btn menu", type: "button", "aria-label": "Pages", on: { click: () => app.classList.toggle("nav-open") } }, "☰");
	const closeBtn = h("button", { class: "btn subtle", type: "button", title: "Remove the interface; the emulator keeps running", on: { click: closeUi } }, "Close UI");
	mount(app,
		nav,
		h("div", { class: "main" },
			h("header", { class: "topbar" }, menuBtn, crumbs, h("div", { class: "top-right" }, status, closeBtn)),
			h("div", { class: "scroller" }, page)));

	let current = "";
	let pageUpdate: (() => void) | null = null;
	let pageCleanup: (() => void) | null = null;
	const sidebar = createSidebar(nav, {
		route, href, local: LOCAL, tools: TOOLS, closeUi,
		onNavigate: () => app.classList.remove("nav-open"),
		header: () => h("div", { class: "ws" }, h("span", { class: "ws-icon" }, "◧"), h("span", { class: "ws-name" }, state.role === "db" ? "unaws · databases" : "unaws"), h("span", { class: `dot ${dotClass()}`, title: phaseText() })),
	});
	const renderNav = () => sidebar.render();
	const renderTop = () => { status.textContent = phaseText(); status.className = `top-status ${dotClass()}`; };
	const show = async () => {
		const r = route();
		const key = `${r.page}/${r.parts.join("/")}`;
		renderNav();
		if (key === current) return;
		current = key;
		pageCleanup?.(); pageCleanup = null; pageUpdate = null;
		const def = PAGES.find((p) => p.id === r.page)!;
		mount(crumbs, h("a", { href: href("home") }, state.role === "db" ? "unaws (databases tab)" : "unaws"), h("span", { class: "sep" }, "/"),
			h("a", { href: href(def.id) }, `${def.icon} ${def.title}`),
			...r.parts.flatMap((p, i) => [h("span", { class: "sep" }, "/"), h("a", { href: href(def.id, ...r.parts.slice(0, i + 1)) }, crumb(p, i, def.id))]));
		document.title = `${def.title} · ${state.role === "db" ? "unaws databases" : "unaws"}`;
		if (def.service) {
			mount(page, pageHead(def.icon, r.parts.at(-1) ?? def.title), h("p", { class: "muted" }, "Loading…"));
			const views = await import("./console/views.ts");
			if (current !== key) return;
			const res = views.renderService(r, page, { go, href });
			pageUpdate = res?.update ?? null;
			pageCleanup = res?.cleanup ?? null;
			return;
		}
		const built = LOCAL_PAGES[def.id]!(page);
		pageUpdate = built.update ?? null;
		pageCleanup = built.cleanup ?? null;
	};
	const onHash = () => void show();
	window.addEventListener("hashchange", onHash);
	const unsub = subscribe(() => { renderTop(); pageUpdate?.(); });
	renderTop();
	void show();
	teardown = () => { window.removeEventListener("hashchange", onHash); unsub(); sidebar.destroy(); pageCleanup?.(); app.replaceChildren(); app.className = ""; };
}

function closeUi() {
	teardown?.(); teardown = null;
	store.closed = true;
	showBar();
}

/** The one line left when the UI is closed. */
function showBar() {
	document.body.classList.add("ui-closed");
	const bar = document.getElementById("bar")!;
	bar.hidden = false;
	const dot = h("span", { class: "dot" });
	const text = h("span", { class: "bar-text" });
	mount(bar, dot, h("b", null, state.role === "db" ? "unaws · databases tab" : "unaws"), text, h("button", { class: "btn subtle", type: "button", on: { click: () => { unsub(); openUi(); } } }, "Open UI"));
	const render = () => {
		dot.className = `dot ${dotClass()}`;
		const conn = state.mode === "local" && state.bridge.wanted ? (state.bridge.connected ? " · helper paired" : " · helper not paired") : "";
		text.textContent = ` ${phaseText()}${state.endpoint ? ` · ${state.endpoint}` : ""}${conn}`;
		document.title = `${state.phase === "running" ? "● " : ""}unaws${state.role === "db" ? " databases" : ""}`;
	};
	const unsub = subscribe(render);
	render();
	// A closed UI still has to start the emulator when nothing else will.
	if (state.phase === "idle" && !state.conflict) void boot({ kind: "local", bridge: null });
}

/** A breadcrumb label: on spec-driven services the first part is a resource kind ("functions"), shown as a title. */
const HAND_PAGES = new Set(["s3", "dynamodb", "sqs", "sns", "secrets", "ssm", "cwlogs", "request"]);
const crumb = (p: string, i: number, page: string) =>
	i === 0 && !HAND_PAGES.has(page) ? p[0]!.toUpperCase() + p.slice(1) : p.includes("|") ? p.split("|").pop()! : p;

function phaseText(): string {
	switch (state.phase) {
		case "idle": return "Not started";
		case "starting": return "Starting…";
		case "running": return state.resumed ? "Running · resumed" : `Running · ready in ${state.readySeconds?.toFixed(1)} s`;
		case "failed": return `Failed: ${state.problem ?? ""}`;
		case "stopped": return "Stopped";
		case "unsupported": return "Unsupported browser";
	}
}
const dotClass = () => ({ idle: "", starting: "busy", running: "ok", failed: "bad", stopped: "bad", unsupported: "bad" })[state.phase];

// ---------------------------------------------------------------- blocks
export const pageHead = (icon: string, title: string, sub?: Node | string) =>
	h("div", { class: "page-head" }, h("div", { class: "page-icon" }, icon), h("h1", null, title), sub ? h("div", { class: "page-sub" }, sub) : null);
export const callout = (icon: string, ...body: (Node | string | null | false)[]) => h("div", { class: "callout" }, h("span", { class: "callout-icon" }, icon), h("div", null, ...body));
export function codeBlock(text: string) {
	const b = h("button", { class: "copy", type: "button" }, "Copy");
	b.addEventListener("click", () => copyText(b, text));
	return h("div", { class: "code" }, h("pre", null, h("code", null, text)), b);
}
export const toggle = (summary: string, ...body: (Node | string | null | false)[]) => h("details", { class: "toggle" }, h("summary", null, summary), h("div", { class: "toggle-body" }, ...body));

// ---------------------------------------------------------------- local pages
type Built = { update?: () => void; cleanup?: () => void };
const STEP_NAMES: Record<StepId, string> = { image: "Emulator image", kernel: "Linux kernel", ts: "Join the tailnet", emu: "AWS Emulator", conn: "Connection" };

const LOCAL_PAGES: Record<string, (el: HTMLElement) => Built> = {
	home(el) {
		const start = h("div");
		const steps = h("div", { class: "steps" });
		const use = h("div");
		const intro = state.role === "db"
			? "This tab runs the databases (RDS, ElastiCache) for the main unaws tab: its own emulator, CPU thread and memory. Keep it open; it can stay in the background."
			: "The real AWS Emulator, running in this tab on unkernel (Linux in WebAssembly). Nothing to install, no account, nothing leaves this device unless you connect it.";
		mount(el, pageHead(state.role === "db" ? "🗄️" : "🏠", state.role === "db" ? "Databases tab" : "unaws: AWS in your browser", intro), start, steps, use, directory());
		let usedFor = "", startFor = "";
		const update = () => {
			const sk = `${state.phase}|${state.conflict}`;
			if (sk !== startFor) {
				startFor = sk;
				start.hidden = state.phase !== "idle";
				if (!start.hidden) mount(start, state.conflict ? conflictBlock() : chooser());
			}
			steps.hidden = state.phase === "idle";
			mount(steps, h("h3", null, "Boot"), ...(Object.keys(STEP_NAMES) as StepId[]).filter((id) => state.steps[id].state).map((id) => {
				const st = state.steps[id];
				return h("div", { class: `step ${st.state}` }, h("span", { class: "dot" }), h("span", null, STEP_NAMES[id]), h("span", { class: "muted right" }, st.detail),
					st.state === "busy" && st.progress !== undefined ? h("progress", { max: 1, value: st.progress }) : null);
			}),
			state.tsLogin ? callout("🔐", "Tailscale needs you to log in: ", h("a", { href: state.tsLogin, target: "_blank", rel: "noopener" }, "open the login page")) : null);
			const key = JSON.stringify([state.phase, state.endpoint, state.role, state.dbs, state.routes, state.bridge.connected, state.bridge.listening, state.tailcat.state, state.tabs.map((t) => [t.role, t.info.phase, t.info.dbs?.length])]);
			if (state.phase === "running" && usedFor !== key) {
				usedFor = key;
				const how = state.role === "db"
					? callout("💡", "Your apps and the main tab's console reach these databases through the main tab. Nothing to set up here.")
					: state.mode === "tailscale"
						? callout("💡", h("span", null, "From any device in your tailnet: endpoint ", h("code", null, state.endpoint ?? ""), ". Details on the ", h("a", { href: href("connect") }, "Connect"), " page."))
						: state.bridge.connected
							? callout("✅", h("span", null, "Helper paired: ", h("code", null, "source ~/.aws/unaws/env.sh"), " in your app's shell and use AWS as usual."))
							: state.tailcat.state === "ready"
								? callout("🐈", h("span", null, "tailcat is on: the address and commands are on the ", h("a", { href: href("connect") }, "Connect"), " page."))
								: callout("💡", h("span", null, "Running in this tab. To let apps in, run the helper (", h("code", null, NPX), ") or start tailcat on the ", h("a", { href: href("connect") }, "Connect"), " page."));
				mount(use, h("h3", null, "Use it"), how, state.role !== "db" ? codeBlock(envText()) : null, dbsBlock(), state.role === "main" ? tabsBlock() : null);
			}
		};
		update();
		return { update };
	},

	connect(el) {
		const body = h("div");
		mount(el, pageHead("🔌", "Connect", "Four ways for apps to reach this emulator, and the ports and databases they get."), body);
		let shown = "";
		const update = () => {
			const key = JSON.stringify([state.phase, state.mode, state.endpoint, state.conflict, state.role, state.bridge.connected, state.bridge.error, state.bridge.listening, state.bridge.total, state.tailcat, state.routes, state.tabs.map((t) => [t.role, t.info.phase, t.info.caPem?.length])]);
			if (key === shown) return;
			shown = key;
			mount(body, connectBody());
		};
		update();
		return { update };
	},

	log(el) {
		const pre = h("pre", { class: "log" });
		const emu = h("pre", { class: "log" }, "Not loaded.");
		const refresh = h("button", { class: "btn", type: "button", on: { click: async () => { emu.textContent = (await fetchEmulatorLog()) || "(empty)"; } } }, "Load emulator log");
		mount(el, pageHead("📜", "Log"), h("h3", null, "This tab"), pre, h("div", { class: "head-row" }, h("h3", null, "Emulator"), refresh), emu);
		let n = 0;
		const update = () => {
			if (state.log.length === n) return;
			const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
			pre.textContent = state.log.join("\n");
			n = state.log.length;
			if (atEnd) pre.scrollTop = pre.scrollHeight;
		};
		update();
		return { update };
	},

	settings(el) {
		const savedLine = h("p", { class: "muted" });
		const update = () => { savedLine.textContent = state.saving ? "Saving…" : state.savedAt ? `Last saved ${new Date(state.savedAt).toLocaleTimeString()}.` : "Not saved yet in this session."; };
		update();
		mount(el, pageHead("⚙️", "Settings"),
			h("h3", null, "Interface"),
			h("div", { class: "setting" }, h("div", null, h("b", null, "Close the UI"), h("p", { class: "muted" }, "Removes the interface and leaves a one-line status bar, for the least work in this tab. Remembered on this browser.")),
				h("button", { class: "btn", type: "button", on: { click: closeUi } }, "Close UI")),
			h("h3", null, "Keep state across visits"),
			h("div", { class: "setting" }, h("div", null, h("b", null, "Auto-save"), h("p", { class: "muted" }, "After your apps or the console change something, save a snapshot once things are quiet for 5 s and when the tab is hidden. A reload then resumes with your resources in a second or two.")),
				h("label", { class: "inline" }, h("input", { type: "checkbox", checked: autosaveOn(), on: { change: (e) => setAutosave((e.target as HTMLInputElement).checked) } }), "On")),
			h("div", { class: "setting" }, h("div", null, h("b", null, "Save now"), savedLine),
				h("button", { class: "btn", type: "button", on: { click: () => void saveState() } }, "Save state")),
			h("div", { class: "setting" }, h("div", null, h("b", null, "Fresh start"), h("p", { class: "muted" }, "Forget the saved snapshot and boot from scratch (new certificate, no resources).")),
				confirmButton("Fresh start", freshStart)),
			h("h3", null, "About"),
			h("p", { class: "muted" }, `AWS Emulator ${state.version ?? ""}, telemetry off. AWS Emulator is © Amazon (CC0-1.0; vendored code Apache-2.0; `, h("a", { href: "./image/THIRD_PARTY_LICENSES" }, "third-party licences"),
				"). unkernel is MIT and GPL-2.0. glibc is LGPL-2.1, from Debian. subtls (TLS in the console) is MIT. Not affiliated with or endorsed by AWS. For testing only."),
			h("p", null, h("a", { href: "https://github.com/englishcompiler/unaws" }, "Source on GitHub")));
		return { update };
	},
};

/** Home's map of the console: every service by category, with what it is for. */
function directory(): Node {
	return h("div", null, h("h3", null, "Services"),
		h("p", { class: "muted" }, "Browse and change resources here, or call them from your app. The emulator implements about 450 services; ", h("a", { href: href("request") }, "API request"), " reaches any of them."),
		...CATEGORIES.map((cat) => h("div", { class: "dir-cat" }, h("div", { class: "nav-label" }, cat),
			h("div", { class: "dir" }, ...SERVICES.filter((s) => s.category === cat).map((s) =>
				h("a", { class: "dir-card", href: href(s.id) }, h("span", { class: "dir-icon" }, s.icon), h("span", null, h("b", null, s.title), h("span", { class: "muted" }, s.blurb))))))));
}

/** For console/views.ts: the running machine and what it needs to connect. */
export const consoleContext = () => ({ machine: getMachine(), started: state.started });
