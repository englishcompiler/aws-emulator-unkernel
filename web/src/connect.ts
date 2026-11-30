// How apps reach unaws: the four ways (helper, no helper, tailcat,
// Tailscale) as highlighted choices with a recommendation, the Connect page
// details for each, the port table, the databases, and the databases tab.

import { h, mount, confirmButton } from "./dom.ts";
import { state, update } from "./store.ts";
import { boot, startTailcatNow, newTailcatAddress, DB_API_PORT } from "./boot.ts";
import { callout, codeBlock, toggle } from "./ui.ts";
import { getMesh, DB_SERVICES } from "./mesh.ts";
import { connectCommand, engineLabel } from "./dbs.ts";
import { EMULATOR_PORT } from "./emulator.ts";
import { MUX_PORT } from "./tailcat.ts";

export const NPX = "npx github:englishcompiler/unaws";
const ENV_DIR = "~/.aws/unaws";

type MethodId = "helper" | "none" | "tailcat" | "tailscale";
interface Method { icon: string; title: string; pitch: string; where: string; need: string; dbs: string; speed: string }
export const METHODS: Record<MethodId, Method> = {
	helper: { icon: "💻", title: "Helper", pitch: "Apps on this computer reach the emulator at 127.0.0.1, like a local service. Env files are written for you.", where: "This computer", need: "Node 22.6+ (one npx command)", dbs: "Yes, each at its own port", speed: "Fastest: stays on this computer" },
	none: { icon: "👀", title: "No helper", pitch: "Just this tab: create and browse resources in the console. Add a way for apps to connect later.", where: "This tab only", need: "Nothing", dbs: "In the console only", speed: "—" },
	tailcat: { icon: "🐈", title: "Tailcat", pitch: "Any machine with this tab's address connects: another laptop, a CI runner, a teammate. No account.", where: "Anywhere", need: "The tailcat CLI where the app runs", dbs: "Yes, each at its own port", speed: "Relayed: about 0.1–0.3 s per round trip" },
	tailscale: { icon: "🛰️", title: "Tailscale", pitch: "This tab joins your tailnet as a device; your other devices reach it at its 100.x address.", where: "Your tailnet", need: "A Tailscale account (login or auth key)", dbs: "No: the AWS API only", speed: "Relayed, like tailcat" },
};

// ---------------------------------------------------------------- the chooser (Home, before starting)
type Where = "here" | "elsewhere" | "explore";
const PREF_KEY = "unaws-where";
const pref = () => { try { return JSON.parse(localStorage.getItem(PREF_KEY) ?? "null") as { where: Where; ts: boolean } | null; } catch { return null; } };
const savePref = (p: { where: Where; ts: boolean }) => { try { localStorage.setItem(PREF_KEY, JSON.stringify(p)); } catch {} };

function recommend(where: Where, ts: boolean): { id: MethodId; why: string } {
	if (where === "here") return { id: "helper", why: "Your app runs on this computer: the helper gives it 127.0.0.1 endpoints with no relay in between, writes the env files, and puts every database at its own port." };
	if (where === "explore") return { id: "none", why: "Nothing to connect yet: start in this tab and use the console. You can add the helper or tailcat at any time from Connect." };
	if (ts) return { id: "tailscale", why: "You already use Tailscale, so your devices can reach this tab by its tailnet name. For databases too, pick tailcat: Tailscale here carries the AWS API only." };
	return { id: "tailcat", why: "Your app runs elsewhere: tailcat needs no account, only this tab's address. With the helper's --tailcat mode the other machine also gets env files and every database port." };
}

export function chooser(): Node {
	let p = pref() ?? { where: "here" as Where, ts: false };
	const el = h("div", { class: "chooser" });
	const draw = () => {
		const rec = recommend(p.where, p.ts);
		const pill = (w: Where, label: string) => h("button", { type: "button", class: `pill${p.where === w ? " on" : ""}`, "aria-pressed": String(p.where === w), on: { click: () => { p = { ...p, where: w }; savePref(p); draw(); } } }, label);
		const tsBox = h("input", { type: "checkbox", checked: p.ts, on: { change: (e) => { p = { ...p, ts: (e.target as HTMLInputElement).checked }; savePref(p); draw(); } } });
		const order: MethodId[] = ["helper", "tailcat", "none", "tailscale"];
		mount(el,
			h("h3", null, "Choose how to connect"),
			h("div", { class: "ask" }, h("span", { class: "muted" }, "Where will your app run?"),
				h("div", { class: "pills", role: "group" }, pill("here", "On this computer"), pill("elsewhere", "On another machine or CI"), pill("explore", "Nowhere yet: just exploring")),
				h("label", { class: "inline muted" }, tsBox, "I already use Tailscale")),
			h("div", { class: "hint" }, h("span", { class: "hint-icon" }, "💡"), h("div", null, h("b", null, `${METHODS[rec.id].title} fits best. `), rec.why)),
			h("div", { class: "choices" }, ...order.map((id) => choiceCard(id, id === rec.id))),
			toggle("Compare the four", compareTable()));
	};
	draw();
	return el;
}

function choiceCard(id: MethodId, recommended: boolean): Node {
	const m = METHODS[id];
	const facts = h("dl", { class: "facts" },
		h("dt", null, "Apps run"), h("dd", null, m.where),
		h("dt", null, "You need"), h("dd", null, m.need),
		h("dt", null, "Databases"), h("dd", null, m.dbs));
	let action: Node;
	if (id === "helper") action = h("div", { class: "act" }, codeBlock(NPX), h("p", { class: "muted small" }, "In a terminal. It opens this page already paired; the emulator starts by itself."));
	else if (id === "none") action = h("div", { class: "act" }, h("button", { class: `btn${recommended ? " primary" : ""}`, type: "button", on: { click: () => void boot({ kind: "local", bridge: null }) } }, "Start in this tab"));
	else if (id === "tailcat") action = h("div", { class: "act" }, h("button", { class: `btn${recommended ? " primary" : ""}`, type: "button", on: { click: () => void boot({ kind: "local", bridge: null, tailcat: true }) } }, "Start with tailcat"),
		h("p", { class: "muted small" }, "Then, where the app runs: ", h("code", null, "brew install tailcat"), " (or see ", h("a", { href: "https://github.com/tailscale/tailcat/blob/main/INSTALL.md", target: "_blank", rel: "noopener" }, "other systems"), ")."));
	else action = tailscaleForm(recommended);
	return h("div", { class: `choice${recommended ? " recommended" : ""}` },
		recommended ? h("span", { class: "badge" }, "Recommended for you") : null,
		h("h4", null, h("span", { class: "choice-icon" }, m.icon), m.title),
		h("p", null, m.pitch), facts, action);
}

function tailscaleForm(recommended: boolean): Node {
	const key = h("input", { type: "password", autocomplete: "off", placeholder: "tskey-auth-… (empty: log in instead)" });
	const host = h("input", { value: "unaws", pattern: "[a-z0-9-]{1,63}" });
	const eph = h("input", { type: "checkbox", checked: true });
	return h("form", { class: "act", on: { submit: (e) => { e.preventDefault(); void boot({ kind: "tailscale", authKey: key.value.trim(), hostname: host.value.trim() || "unaws", ephemeral: eph.checked }); } } },
		h("label", null, "Auth key", key), h("label", null, "Device name", host),
		h("label", { class: "inline" }, eph, "Remove the device when this tab closes"),
		h("button", { class: `btn${recommended ? " primary" : ""}`, type: "submit" }, "Start with Tailscale"));
}

function compareTable(): Node {
	const ids: MethodId[] = ["helper", "none", "tailcat", "tailscale"];
	const row = (label: string, f: (m: Method) => string) => h("tr", null, h("th", null, label), ...ids.map((id) => h("td", null, f(METHODS[id]))));
	return h("div", { class: "table-wrap" }, h("table", { class: "simple compare" },
		h("thead", null, h("tr", null, h("th", null, ""), ...ids.map((id) => h("th", null, `${METHODS[id].icon} ${METHODS[id].title}`)))),
		h("tbody", null, row("Apps run", (m) => m.where), row("You need", (m) => m.need), row("Databases", (m) => m.dbs), row("Speed", (m) => m.speed),
			row("Account", (m) => (m === METHODS.tailscale ? "Tailscale" : "None")))));
}

// ---------------------------------------------------------------- tab conflicts and the databases tab
export function conflictBlock(): Node {
	const other = state.tabs.find((t) => t.role === (new URLSearchParams(location.search).get("tab") === "db" ? "db" : "main"));
	const asDb = async () => {
		const ok = await getMesh()?.setRole("db");
		if (!ok) { alertLine.textContent = "A databases tab is already open too."; return; }
		update((s) => { s.role = "db"; s.conflict = false; });
		void boot({ kind: "local", bridge: null });
	};
	const alone = async () => { await getMesh()?.setRole(""); update((s) => { s.role = ""; s.conflict = false; }); void boot({ kind: "local", bridge: null }); };
	const alertLine = h("p", { class: "muted" });
	const mainTaken = other?.role === "main";
	return callout("🗂️",
		h("b", null, mainTaken ? "unaws is already running in another tab of this browser." : "A databases tab is already open."),
		h("p", null, mainTaken ? "That tab talks to your apps. This one can help it: run the databases (RDS, ElastiCache) here, so they get their own CPU thread and memory. Or run a second, separate emulator." : "This tab can run a second, separate emulator instead."),
		h("div", { class: "row" },
			mainTaken ? h("button", { class: "btn primary", type: "button", on: { click: () => void asDb() } }, "Use this tab for databases") : null,
			h("button", { class: "btn", type: "button", on: { click: () => void alone() } }, "Run a separate emulator here")),
		alertLine,
		h("p", { class: "muted small" }, "To make this tab the main one instead, close the other tab and reload this one."));
}

export const dbTabUrl = () => { const u = new URL(location.href); u.hash = ""; u.search = "?tab=db"; return u.href; };

export function tabsBlock(): Node {
	const db = state.tabs.find((t) => t.role === "db");
	const status = !db ? "not open" : db.info.phase === "running" ? `running · ${(db.info.dbs ?? []).length} database${(db.info.dbs ?? []).length === 1 ? "" : "s"}` : db.info.phase === "failed" ? "failed: see that tab" : "starting…";
	return h("div", null,
		h("h3", null, "Tabs"),
		h("p", { class: "muted" }, "Share the work: a databases tab runs its own emulator for RDS and ElastiCache, so the engines get their own thread and memory and a heavy query can't slow the rest of AWS. Your apps and this console reach it through this tab, with nothing to change."),
		h("table", { class: "simple" }, h("tbody", null,
			h("tr", null, h("td", null, "🏠 This tab"), h("td", null, state.role === "main" ? "main: talks to your apps" : state.role === "db" ? "databases tab" : "on its own")),
			state.role === "main" ? h("tr", null, h("td", null, "🗄️ Databases tab"), h("td", null, status)) : null)),
		state.role === "main" && !db ? h("div", { class: "row" },
			h("button", { class: "btn", type: "button", disabled: !getMesh(), on: { click: () => window.open(dbTabUrl(), "unaws-db") } }, "Open a databases tab"),
			h("span", { class: "muted small" }, "It can stay in the background. Databases created before it opened stay in this tab.")) : null,
		state.role === "main" && db ? h("p", { class: "muted small" }, `RDS and ElastiCache calls go to that tab: the console's by itself, your apps' through the helper (AWS_ENDPOINT_URL_RDS / _ELASTICACHE in env.sh: source it again). Closing it stops its databases; its state is saved for next time.`) : null);
}

// ---------------------------------------------------------------- databases
export function dbsBlock(): Node {
	const listening = state.bridge.listening;
	const rows = state.routes.filter((r) => r.kind === "db").map((r) => {
		const d = (r.tab === "main" ? state.dbs : state.tabs.find((t) => t.role === "db")?.info.dbs ?? []).find((x) => x.port === r.guest);
		const local = listening[r.port] ?? r.port;
		return { r, d, local };
	});
	const own = state.role !== "main" ? state.dbs.map((d) => ({ r: null, d, local: d.port })) : [];
	const all = [...rows, ...own];
	return h("div", null,
		h("h3", null, "Databases"),
		all.length ? h("div", { class: "table-wrap" }, h("table", { class: "simple" },
			h("thead", null, h("tr", null, h("th", null, "Name"), h("th", null, "Engine"), h("th", null, "Status"), h("th", null, "Port"), h("th", null, "Connect"))),
			h("tbody", null, ...all.map(({ r, d, local }) => h("tr", null,
				h("td", null, d?.id ?? r?.label ?? ""), h("td", null, d ? engineLabel(d) : ""), h("td", null, d?.status ?? ""),
				h("td", null, h("code", null, String(local)), local !== (r?.port ?? local) ? h("span", { class: "muted small" }, ` (${r?.port} was taken)`) : null, r?.tab === "db" ? h("span", { class: "muted small" }, " · databases tab") : null),
				h("td", null, d ? codeBlock(connectCommand(d, local)) : null)))))) : h("p", { class: "muted" }, "None yet. Create one on the ", h("a", { href: "#/rds" }, "RDS"), " or ", h("a", { href: "#/elasticache" }, "ElastiCache"), " page, or from your app: ", h("code", null, "aws rds create-db-instance --db-instance-identifier app-db --engine postgres --master-username app --master-user-password app-secret-1 --db-instance-class db.t3.micro --allocated-storage 20")),
		all.length ? h("p", { class: "muted small" }, "Each database listens on the port its Endpoint reports, and the helper or tailcat opens that same port on the app's machine, so the Endpoint works as is. PostgreSQL and MySQL need TLS (sslmode=require; the certificate is self-signed).") : null);
}

// ---------------------------------------------------------------- the Connect page
export function connectBody(): Node {
	const helperOn = state.mode === "local" && state.bridge.wanted;
	const tc = state.tailcat;
	return h("div", null,
		state.conflict ? conflictBlock() : null,
		h("div", { class: "methods-status" }, ...(["helper", "tailcat", "tailscale", "none"] as MethodId[]).map((id) => {
			const on = id === "helper" ? helperOn && state.bridge.connected : id === "tailcat" ? tc.state === "ready" : id === "tailscale" ? state.mode === "tailscale" && state.phase === "running" : false;
			return h("a", { class: `method-chip${on ? " on" : ""}`, href: `#/connect`, on: { click: (e) => { e.preventDefault(); document.getElementById(`m-${id}`)?.scrollIntoView({ behavior: "smooth" }); } } }, `${METHODS[id].icon} ${METHODS[id].title}${on ? " ✓" : ""}`);
		})),
		state.role === "db" ? callout("🗄️", "This is the databases tab: the main unaws tab carries the connections to your apps. Use the main tab's Connect page.") : null,
		h("h2", { id: "m-helper" }, `${METHODS.helper.icon} Helper: apps on this computer`),
		h("p", null, "Run it in a terminal. It opens this page paired and listens on ", h("code", null, `127.0.0.1:${EMULATOR_PORT}`), " plus one port per database, and writes ", h("code", null, `${ENV_DIR}/env.sh`), "."),
		codeBlock(NPX),
		helperOn ? callout(state.bridge.connected ? "✅" : "⏳", state.bridge.connected ? `This tab is paired with the helper · ${state.bridge.total} connections so far.` : (state.bridge.error ?? "Waiting for the helper.")) : null,
		portsTable(),
		h("h2", { id: "m-tailcat" }, `${METHODS.tailcat.icon} Tailcat: apps anywhere, no account`),
		tailcatSection(),
		h("h2", { id: "m-tailscale" }, `${METHODS.tailscale.icon} Tailscale: your tailnet`),
		state.mode === "tailscale" && state.endpoint ? h("div", null, h("p", null, "From any device in your tailnet:"), codeBlock(`export AWS_ENDPOINT_URL=${state.endpoint}`), h("p", { class: "muted small" }, "Download ca.pem below and point AWS_CA_BUNDLE at it. Databases are not reachable over Tailscale here: use tailcat for those."))
			: h("p", { class: "muted" }, "Starts from a fresh page (Home → Tailscale): the tab joins your tailnet and the emulator binds its 100.x address. It carries the AWS API only; databases need the helper or tailcat."),
		h("h2", { id: "m-none" }, `${METHODS.none.icon} No helper: just this tab`),
		h("p", { class: "muted" }, "The console in this tab works with no connection at all. Every resource page is in the sidebar; ", h("a", { href: "#/request" }, "API request"), " reaches any of the ~450 services."),
		h("h2", null, "🧾 Environment"),
		codeBlock(envText()),
		h("div", { class: "row" },
			h("button", { class: "btn", type: "button", disabled: !state.started, on: { click: downloadCa } }, "Download ca.pem"),
			h("span", { class: "muted small" }, "The emulator's own self-signed certificate: trust it per app, never system-wide.")),
		toggle("SDK notes", h("table", { class: "simple" }, h("tbody", null,
			...[["AWS CLI, boto3, Go v2", "AWS_CA_BUNDLE"], ["JavaScript v3 (Node)", "NODE_EXTRA_CA_CERTS"], ["Java", "a trust store with ca.pem (-Djavax.net.ssl.trustStore)"], ["Rust, .NET", "SSL_CERT_FILE, for the test process only"], ["Databases tab", "AWS_ENDPOINT_URL_RDS and AWS_ENDPOINT_URL_ELASTICACHE, http:// on loopback: the helper adds TLS to that tab (SDKs from 2023 on)"]]
				.map(([a, b]) => h("tr", null, h("td", null, a!), h("td", null, h("code", null, b!))))))),
		state.role !== "db" ? tabsBlock() : null);
}

function portsTable(): Node | null {
	if (!state.routes.length) return null;
	const l = state.bridge.listening;
	return toggle(`Ports this tab serves (${state.routes.length})`, h("table", { class: "simple" },
		h("thead", null, h("tr", null, h("th", null, "What"), h("th", null, "Port"), h("th", null, "On the helper's computer"))),
		h("tbody", null, ...state.routes.map((r) => h("tr", null, h("td", null, r.label), h("td", null, h("code", null, String(r.port))),
			h("td", null, state.bridge.connected ? h("code", null, `127.0.0.1:${l[r.port] ?? "…"}`) : h("span", { class: "muted" }, "helper not paired")))))),
		h("p", { class: "muted small" }, "All of these go through one connection: the helper's WebSocket port 9298, or one tailcat port."));
}

function tailcatSection(): Node {
	const tc = state.tailcat;
	if (state.mode === "tailscale") return h("p", { class: "muted" }, "Not in Tailscale mode: start a fresh page for tailcat.");
	if (state.role === "db") return h("p", { class: "muted" }, "Turn it on in the main tab.");
	if (tc.state !== "ready") return h("div", null,
		h("p", null, METHODS.tailcat.pitch, " This tab becomes a tailcat server (a ~6 MB download, once) and gets an address; the address is the key."),
		h("div", { class: "row" },
			h("button", { class: "btn primary", type: "button", disabled: state.phase !== "running" || tc.state === "starting", on: { click: () => void startTailcatNow() } }, tc.state === "starting" ? "Starting…" : "Start tailcat"),
			state.phase !== "running" ? h("span", { class: "muted small" }, "Once the emulator runs.") : null),
		tc.state === "failed" ? callout("⚠️", `tailcat failed: ${tc.error}`) : null);
	const addr = tc.addr!;
	const dbPorts = state.routes.filter((r) => r.port !== EMULATOR_PORT).map((r) => r.port);
	return h("div", null,
		callout("🔑", h("span", null, h("b", null, "This tab's tailcat address. "), "Anyone who has it can use this emulator, so share it like a password."), h("div", { class: "wrap" }, codeBlock(addr))),
		h("p", null, h("b", null, "Recommended: the helper over tailcat. "), "On the app's machine (Node 22.6+ and the tailcat CLI). It writes the env files and opens every database port by itself, all over one tailcat connection (port ", h("code", null, String(MUX_PORT)), "):"),
		codeBlock(`${NPX} --tailcat ${addr}`),
		toggle("Without Node: tailcat alone",
			h("p", null, "1. Once, save the certificate and env file (paste into a terminal on the app's machine):"),
			codeBlock(setupScript()),
			h("p", null, "2. Forward the ports (keep it running; run it again after a database is added):"),
			codeBlock(`tailcat forward ${addr} ${[EMULATOR_PORT, ...dbPorts].join(" ")}`),
			h("p", null, "3. In the app's shell: ", h("code", null, `source ${ENV_DIR}/env.sh`))),
		h("p", { class: "muted small" }, `${tc.open} open · ${tc.total} connections so far${tc.helper ? " · a helper is connected" : ""}.`),
		h("div", { class: "row" }, confirmButton("New address", newTailcatAddress), h("span", { class: "muted small" }, "The old address stops working (reloads this tab).")));
}

function setupScript(): string {
	const st = state.started;
	const cas = (st?.caPem ?? "").trim();
	return [`mkdir -p ${ENV_DIR} && cat > ${ENV_DIR}/ca.pem <<'PEM'`, cas, "PEM", `cat > ${ENV_DIR}/env.sh <<'ENV'`, envText(true).split("\n").filter((l) => l.startsWith("export")).join("\n"), "ENV"].join("\n");
}

export function envText(forTailcat = false): string {
	const remote = state.mode === "tailscale";
	const endpoint = remote ? state.endpoint ?? "" : `https://127.0.0.1:${EMULATOR_PORT}`;
	const ca = remote ? "~/Downloads/unaws-ca.pem" : `${ENV_DIR}/ca.pem`;
	const db = !remote && state.tabs.some((t) => t.role === "db" && t.info.phase === "running");
	const lines = [
		`export AWS_ENDPOINT_URL=${endpoint}`,
		...(db && !forTailcat ? DB_SERVICES.map((s) => `export AWS_ENDPOINT_URL_${s.toUpperCase()}=http://127.0.0.1:${DB_API_PORT}   # through the helper`) : []),
		`export AWS_CA_BUNDLE=${ca} NODE_EXTRA_CA_CERTS=${ca}`,
		`export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test`,
		`export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1`,
		`export AWS_EC2_METADATA_DISABLED=true AWS_DISABLE_HOST_PREFIX_INJECTION=true`,
	];
	return forTailcat ? lines.join("\n") : [...lines, "aws s3 ls"].join("\n");
}

function downloadCa() {
	if (!state.started) return;
	const a = document.createElement("a");
	a.href = URL.createObjectURL(new Blob([state.started.caPem], { type: "application/x-pem-file" }));
	a.download = "unaws-ca.pem";
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
