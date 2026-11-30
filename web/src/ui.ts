// The Notion-style interface: a sidebar of pages, a breadcrumb bar, and
// pages built from a few block types (callouts, toggles, tables, code).
//
// "Close UI" tears all of it down (no DOM, no listeners, no timers) and
// leaves a one-line status bar; the choice is remembered. Service pages
// (console/views.ts, with the TLS client) load only when first opened.

import { h, mount, copyText, confirmButton } from "./dom.ts";
import { state, subscribe, type StepId } from "./store.ts";
import { boot, fetchEmulatorLog, freshStart, saveState, getMachine, autosaveOn, setAutosave } from "./boot.ts";
import { EMULATOR_PORT } from "./emulator.ts";
import { SERVICES, CATEGORIES } from "./catalog.ts";
import { createSidebar } from "./sidebar.ts";

const NPX = "npx github:englishcompiler/aws-emulator-unkernel";
const UI_KEY = "aws-emulator-ui";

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
		header: () => h("div", { class: "ws" }, h("span", { class: "ws-icon" }, "◧"), h("span", { class: "ws-name" }, "AWS Emulator"), h("span", { class: `dot ${dotClass()}`, title: phaseText() })),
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
		mount(crumbs, h("a", { href: href("home") }, "AWS Emulator"), h("span", { class: "sep" }, "/"),
			h("a", { href: href(def.id) }, `${def.icon} ${def.title}`),
			...r.parts.flatMap((p, i) => [h("span", { class: "sep" }, "/"), h("a", { href: href(def.id, ...r.parts.slice(0, i + 1)) }, crumb(p, i, def.id))]));
		document.title = `${def.title} · AWS Emulator`;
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
	mount(bar, dot, h("b", null, "AWS Emulator"), text, h("button", { class: "btn subtle", type: "button", on: { click: () => { unsub(); openUi(); } } }, "Open UI"));
	const render = () => {
		dot.className = `dot ${dotClass()}`;
		const conn = state.mode === "local" && state.bridge.wanted ? (state.bridge.connected ? " · helper paired" : " · helper not paired") : "";
		text.textContent = ` ${phaseText()}${state.endpoint ? ` · ${state.endpoint}` : ""}${conn}`;
		document.title = `${state.phase === "running" ? "● " : ""}AWS Emulator`;
	};
	const unsub = subscribe(render);
	render();
	// A closed UI still has to start the emulator when nothing else will.
	if (state.phase === "idle") void boot({ kind: "local", bridge: null });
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
		mount(el, pageHead("🏠", "AWS Emulator", "The real AWS Emulator, running in this tab on unkernel (Linux in WebAssembly). Nothing to install, no account, nothing leaves this device."), start, steps, use, directory());
		let usedFor = "";
		const update = () => {
			start.hidden = state.phase !== "idle";
			if (!start.hidden && !start.childElementCount) mount(start, startBlocks());
			steps.hidden = state.phase === "idle";
			mount(steps, h("h3", null, "Boot"), ...(Object.keys(STEP_NAMES) as StepId[]).filter((id) => state.steps[id].state).map((id) => {
				const st = state.steps[id];
				return h("div", { class: `step ${st.state}` }, h("span", { class: "dot" }), h("span", null, STEP_NAMES[id]), h("span", { class: "muted right" }, st.detail),
					st.state === "busy" && st.progress !== undefined ? h("progress", { max: 1, value: st.progress }) : null);
			}),
			state.tsLogin ? callout("🔐", "Tailscale needs you to log in: ", h("a", { href: state.tsLogin, target: "_blank", rel: "noopener" }, "open the login page")) : null);
			const key = `${state.phase}|${state.endpoint}`;
			if (state.phase === "running" && usedFor !== key) {
				usedFor = key;
				mount(use, h("h3", null, "Use it"),
					callout("💡", state.mode === "local"
						? h("span", null, "With the helper running, ", h("code", null, "source ~/.aws/emulator-unkernel/env.sh"), " in your app's shell and use AWS as usual. Or browse resources from the sidebar.")
						: h("span", null, "From any device in your tailnet: endpoint ", h("code", null, state.endpoint ?? ""), ". Details on the Connect page.")),
					codeBlock(envText()));
			}
		};
		update();
		return { update };
	},

	connect(el) {
		const body = h("div");
		mount(el, pageHead("🔌", "Connect", "Point your app's AWS SDK or CLI at the emulator."), body);
		let shown = "";
		const update = () => {
			const key = `${state.phase}|${state.endpoint}|${state.bridge.connected}`;
			if (key === shown) return;
			shown = key;
			mount(body,
				h("h3", null, "From this computer"),
				h("p", null, "Run the helper. It listens on ", h("code", null, `127.0.0.1:${EMULATOR_PORT}`), ", opens this page paired, and writes ", h("code", null, "~/.aws/emulator-unkernel/env.sh"), "."),
				codeBlock(NPX),
				state.mode === "local" && state.bridge.wanted ? callout(state.bridge.connected ? "✅" : "⏳", state.bridge.connected ? "This tab is paired with the helper." : (state.bridge.error ?? "Waiting for the helper.")) : null,
				h("h3", null, "Environment"),
				codeBlock(envText()),
				h("div", { class: "row" },
					h("button", { class: "btn", type: "button", disabled: !state.started, on: { click: downloadCa } }, "Download ca.pem"),
					h("span", { class: "muted" }, "The emulator's own self-signed certificate: trust it per app, never system-wide.")),
				h("h3", null, "SDK notes"),
				h("table", { class: "simple" },
					h("tbody", null,
						...[["AWS CLI, boto3, Go v2", "AWS_CA_BUNDLE"], ["JavaScript v3 (Node)", "NODE_EXTRA_CA_CERTS"], ["Java", "a trust store with ca.pem (-Djavax.net.ssl.trustStore)"], ["Rust, .NET", "SSL_CERT_FILE, for the test process only"]]
							.map(([a, b]) => h("tr", null, h("td", null, a!), h("td", null, h("code", null, b!)))))),
				toggle("Over Tailscale", h("p", null, "Start from a fresh page with “Over Tailscale” on Home. The tab joins your tailnet and the emulator binds its tailnet address, so any of your devices can use it."),
					state.mode === "tailscale" && state.endpoint ? codeBlock(`export AWS_ENDPOINT_URL=${state.endpoint}`) : null));
		};
		update();
		return { update };
	},

	log(el) {
		const pre = h("pre", { class: "log" });
		const emu = h("pre", { class: "log" }, "Not loaded.");
		const refresh = h("button", { class: "btn", type: "button", on: { click: async () => { emu.textContent = (await fetchEmulatorLog()) || "(empty)"; } } }, "Load emulator log");
		mount(el, pageHead("📜", "Log"), h("h3", null, "This page"), pre, h("div", { class: "head-row" }, h("h3", null, "Emulator"), refresh), emu);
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
			h("p", null, h("a", { href: "https://github.com/englishcompiler/aws-emulator-unkernel" }, "Source on GitHub")));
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

function startBlocks(): Node {
	const key = h("input", { type: "password", autocomplete: "off", placeholder: "tskey-auth-… (empty: log in instead)" });
	const host = h("input", { value: "aws-emulator", pattern: "[a-z0-9-]{1,63}" });
	const eph = h("input", { type: "checkbox", checked: true });
	return h("div", { class: "cards" },
		h("div", { class: "card" },
			h("h3", null, "💻 From this computer"),
			h("p", null, "A small helper carries your app's connections into this tab. In a terminal:"),
			codeBlock(NPX),
			h("p", { class: "muted" }, "It opens this page already paired and the emulator starts by itself. Node 20 or later."),
			h("button", { class: "btn subtle", type: "button", on: { click: () => void boot({ kind: "local", bridge: null }) } }, "Start without the helper")),
		h("form", { class: "card", on: { submit: (e) => { e.preventDefault(); void boot({ kind: "tailscale", authKey: key.value.trim(), hostname: host.value.trim() || "aws-emulator", ephemeral: eph.checked }); } } },
			h("h3", null, "🛰️ Over Tailscale"),
			h("p", null, "This tab joins your tailnet as a device; apps on any of your devices reach it at its Tailscale address."),
			h("label", null, "Auth key", key), h("label", null, "Device name", host),
			h("label", { class: "inline" }, eph, "Ephemeral: remove the device when this tab closes"),
			h("button", { class: "btn primary", type: "submit" }, "Start with Tailscale")));
}

function envText(): string {
	const local = state.mode !== "tailscale";
	const endpoint = state.endpoint ?? `https://127.0.0.1:${EMULATOR_PORT}`;
	const ca = local ? "~/.aws/emulator-unkernel/ca.pem" : "~/Downloads/aws-emulator-ca.pem";
	return [
		`export AWS_ENDPOINT_URL=${endpoint}`,
		`export AWS_CA_BUNDLE=${ca} NODE_EXTRA_CA_CERTS=${ca}`,
		`export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test`,
		`export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1`,
		`export AWS_EC2_METADATA_DISABLED=true AWS_DISABLE_HOST_PREFIX_INJECTION=true`,
		`aws s3 ls`,
	].join("\n");
}

function downloadCa() {
	if (!state.started) return;
	const a = document.createElement("a");
	a.href = URL.createObjectURL(new Blob([state.started.caPem], { type: "application/x-pem-file" }));
	a.download = "aws-emulator-ca.pem";
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** For console/views.ts: the running machine and what it needs to connect. */
export const consoleContext = () => ({ machine: getMachine(), started: state.started });
