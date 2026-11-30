// Boot unkernel with the emulator image, start AWS Emulator, and connect it:
// to apps on this computer (helper), anywhere (tailcat, Tailscale), and to
// the other unaws tabs (mesh.ts). Reports only to the store: the UI may be
// closed (or never drawn) while this runs.

import { createKernel, type KernelHandle, type TailscaleEvent } from "unkernel";
import { openImage, pruneCache, type PackProgress } from "./bootpack.ts";
import { startEmulator, emulatorLog, EMULATOR_PORT, type Started } from "./emulator.ts";
import { startBridge, helperSession, type HelperHello, type Route, type Control } from "./bridge.ts";
import { saveQuickstart, loadQuickstart, dropQuickstart } from "./quickstart.ts";
import { update, log, step, state, markActivity, onActivity, subscribe } from "./store.ts";
import { getMesh, DB_SERVICES, type TabInfo } from "./mesh.ts";
import { pipeSocks, type Sock } from "./portsocket.ts";
import type { AwsClient } from "./console/client.ts";

const PACKS_URL = new URL("./image/packs.json", location.href).href;
const MEMORY_MIB = 1024;
/** Where apps reach a databases tab's own AWS API (RDS, ElastiCache calls). */
export const DB_API_PORT = 9296;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;

export type Mode =
	| { kind: "local"; bridge: { port: number; token: string } | null; tailcat?: boolean }
	| { kind: "tailscale"; authKey: string; hostname: string; ephemeral: boolean };

let machine: KernelHandle | null = null;
let imageTag = "";
export const getMachine = () => machine;
export const fetchEmulatorLog = () => (machine ? emulatorLog(machine, 300) : Promise.resolve(""));
const quickTag = () => (state.role === "db" ? `${imageTag}-db` : imageTag);
let saving: Promise<void> | null = null;
export const saveState = async (why = "saved the current state") => {
	if (!machine || !state.started || state.mode !== "local") return;
	if (saving) return saving;
	update((s) => { s.saving = true; });
	saving = (async () => {
		try {
			const m = await saveQuickstart(machine!, { image: quickTag(), version: state.started!.version, caPem: state.started!.caPem });
			update((s) => { s.savedAt = Date.now(); });
			log(`${why} (${mb(m.bytes)}): the next visit resumes with it`);
		} catch (e) { log(`state not saved: ${(e as Error).message}`); }
		finally { saving = null; update((s) => { s.saving = false; }); }
	})();
	return saving;
};

// Auto-save: after activity (app traffic, console changes), once things
// have been quiet for a while, and when the tab is hidden. Off with the
// Settings switch (remembered on this browser).
const AUTOSAVE_KEY = "unaws-autosave";
const AUTOSAVE_QUIET_MS = 5000;
export const autosaveOn = () => { try { return localStorage.getItem(AUTOSAVE_KEY) !== "off"; } catch { return true; } };
export const setAutosave = (on: boolean) => { try { on ? localStorage.removeItem(AUTOSAVE_KEY) : localStorage.setItem(AUTOSAVE_KEY, "off"); } catch {} };
let dirty = false, quiet = 0;
function armAutosave() {
	onActivity(() => {
		dirty = true;
		clearTimeout(quiet);
		quiet = window.setTimeout(flush, AUTOSAVE_QUIET_MS);
	});
	document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); });
	function flush() {
		if (!dirty || !autosaveOn() || state.phase !== "running") return;
		// A save in progress may have copied the machine before these changes:
		// keep them dirty and save again once it is done.
		if (saving) { void saving.then(() => { clearTimeout(quiet); quiet = window.setTimeout(flush, 500); }); return; }
		dirty = false;
		void saveState("auto-saved the emulator's state");
	}
}
export const freshStart = () => void dropQuickstart().then(() => location.reload());

// ---------------------------------------------------------------- the AWS client (console, database discovery)
let client: AwsClient | null = null;
let ownClient: AwsClient | null = null;
/** The page's own AWS client, once the emulator runs (RDS and ElastiCache go to a databases tab when one is open). */
export const clientNow = () => client;
/** A client for this tab's emulator only (never routed to another tab): what this machine runs. */
async function ensureOwnClient(): Promise<AwsClient | null> {
	if (ownClient) return ownClient;
	if (!machine || !state.started) return null;
	const { AwsClient } = await import("./console/client.ts");
	ownClient = new AwsClient(machine as unknown as { connect(p: number): Promise<unknown> }, state.started.caPem, state.started.credentials);
	return ownClient;
}
async function ensureClient(): Promise<AwsClient | null> {
	if (client) return client;
	if (!machine || !state.started) return null;
	const { AwsClient } = await import("./console/client.ts");
	const m = machine, st = state.started;
	client = new AwsClient(m as unknown as { connect(p: number): Promise<unknown> }, st.caPem, st.credentials, (service) => {
		if (state.role !== "main" || !DB_SERVICES.includes(service)) return null;
		const db = dbTab();
		const mesh = getMesh();
		return db && mesh && db.info.caPem ? { vm: mesh.connectable("db"), caPem: db.info.caPem, credentials: db.info.credentials } : null;
	});
	(globalThis as Record<string, unknown>).awsConsole = client;   // for the browser console: awsConsole.json(...), .rest(...)
	update(() => {});
	return client;
}

const dbTab = () => state.tabs.find((t) => t.role === "db" && t.info.phase === "running");

// ---------------------------------------------------------------- routes: what this tab serves to apps
const engine = (e: string) => ({ postgres: "PostgreSQL", mysql: "MySQL", mariadb: "MariaDB", redis: "Redis", valkey: "Valkey", memcached: "Memcached" } as Record<string, string>)[e] ?? e;

function computeRoutes(): Route[] {
	const r: Route[] = [{ port: EMULATOR_PORT, label: "AWS API", kind: "api", tab: "main", guest: EMULATOR_PORT }];
	const db = dbTab();
	if (db) r.push({ port: DB_API_PORT, label: "AWS API (databases tab)", kind: "api", tab: "db", guest: EMULATOR_PORT });
	for (const d of state.dbs) r.push({ port: d.port, label: `${engine(d.engine)} ${d.id}`, kind: "db", tab: "main", guest: d.port });
	for (const d of db?.info.dbs ?? []) if (!r.some((x) => x.port === d.port)) r.push({ port: d.port, label: `${engine(d.engine)} ${d.id} (databases tab)`, kind: "db", tab: "db", guest: d.port });
	return r;
}

/** A socket to the route on that port (from the helper or tailcat), or null when there is none. */
export function openRoute(port: number): Promise<Sock> | null {
	const r = state.routes.find((x) => x.port === port);
	if (!r || !machine) return null;
	markActivity();
	if (r.tab === "main") return machine.connect(r.guest) as Promise<Sock>;
	const mesh = getMesh();
	return mesh ? mesh.connect("db", r.guest) : null;
}

function hello(): HelperHello {
	const st = state.started!;
	const db = dbTab();
	return {
		version: st.version, region: "us-east-1", credentials: st.credentials,
		cas: [st.caPem],
		apis: [{ port: EMULATOR_PORT, services: null }, ...(db?.info.caPem ? [{ port: DB_API_PORT, services: DB_SERVICES, caPem: db.info.caPem }] : [])],
		routes: state.routes.map(({ port, label }) => ({ port, label })),
	};
}

const helperLinks = new Set<{ refresh(): void }>();
function refreshRoutes() {
	const next = computeRoutes();
	if (JSON.stringify(next) === JSON.stringify(state.routes)) return;
	const added = next.filter((r) => !state.routes.some((x) => x.port === r.port));
	update((s) => { s.routes = next; });
	for (const r of added) if (r.port !== EMULATOR_PORT) log(`route: ${r.label} on port ${r.port}`);
	for (const l of helperLinks) l.refresh();
}

// What other tabs see of this one, and connections they open into it.
function publishInfo() {
	const st = state.started;
	const info: TabInfo = { phase: state.phase, version: st?.version, caPem: st?.caPem, credentials: st?.credentials, dbs: state.dbs };
	getMesh()?.setInfo(info);
}
export function onMeshIncoming(port: number, sock: Sock) {
	if (!machine) return sock.close();
	markActivity();
	(machine.connect(port) as Promise<Sock>).then((g) => pipeSocks(sock, g)).catch(() => sock.close());
}

// ---------------------------------------------------------------- tailcat
let tailcatStarted = false;
export async function startTailcatNow() {
	if (tailcatStarted || state.phase !== "running" || state.mode !== "local") return;
	tailcatStarted = true;
	update((s) => { s.tailcat = { ...s.tailcat, state: "starting", error: undefined }; });
	log("tailcat: loading (about 6 MB, once) and joining the relay network");
	try {
		const { startTailcat } = await import("./tailcat.ts");
		const tc = await startTailcat({
			openRoute, log,
			onConnCount: (open, total) => { if (total !== state.tailcat.total) markActivity(); update((s) => { s.tailcat.open = open; s.tailcat.total = total; }); },
			onHelper: (link) => {
				const ctl: Control = { send: (m) => link.send(m), onmessage: null };
				link.onmessage = (m) => ctl.onmessage?.(m);
				const sess = helperSession(ctl, hello, (_map, where) => { log(`tailcat: a helper connected${where ? ` (files in ${where} on its machine)` : ""}`); update((s) => { s.tailcat.helper = true; }); }, log);
				helperLinks.add(sess);
				void link.closed.then(() => { helperLinks.delete(sess); update((s) => { s.tailcat.helper = helperLinks.size > 0 && s.tailcat.helper; }); log("tailcat: a helper disconnected"); });
			},
		});
		update((s) => { s.tailcat = { ...s.tailcat, state: "ready", addr: tc.addr }; });
		log("tailcat: ready; the address is on the Connect page");
	} catch (e) {
		tailcatStarted = false;
		update((s) => { s.tailcat = { ...s.tailcat, state: "failed", error: (e as Error).message }; });
		log(`tailcat failed: ${(e as Error).message}`);
	}
}
export const newTailcatAddress = () => { try { localStorage.removeItem("unaws-tailcat-key"); } catch {} location.reload(); };

// ---------------------------------------------------------------- boot
let booted = false;
export async function boot(mode: Mode) {
	if (booted) return;
	booted = true;
	const t0 = performance.now();
	update((s) => { s.phase = "starting"; s.mode = mode.kind; s.conflict = false; s.bridge.wanted = mode.kind === "local" && !!mode.bridge; });
	publishInfo();

	try {
		// 1. The image: parts read lazily over HTTP, packs streamed (or from cache).
		step("image", "busy", "opening");
		const totals: Record<string, PackProgress> = {};
		const opened = await openImage({
			packsUrl: PACKS_URL, log,
			onProgress: (p) => {
				totals[p.tier] = p;
				if (p.tier === "boot") step("image", p.loaded >= p.total ? "done" : "busy", `${mb(p.loaded)} of ${mb(p.total)}${p.fromCache ? " · cached" : ""}`, p.loaded / p.total);
			},
		});
		void Promise.all(Object.values(opened.tiers)).then(() => {
			void pruneCache(opened.index, PACKS_URL).catch(() => {});
			const warm = totals.warm;
			if (warm) log(`warm pack in (${mb(warm.loaded)}${warm.fromCache ? ", cached" : ""})`);
		});
		imageTag = opened.index.image.sha256.slice(0, 12);
		update((s) => { s.version = opened.index.image.emulator; });
		log(`image ${mb(opened.base.size)}, AWS Emulator ${opened.index.image.emulator}`);

		// 2. The kernel: resume this browser's quick start when there is one
		// (local mode); Tailscale mode boots fresh with a tailnet-only network.
		step("kernel", "busy", "loading");
		const kt = performance.now();
		const quick = mode.kind === "local" && !new URLSearchParams(location.search).has("fresh") ? await loadQuickstart(quickTag()) : null;
		let tsResolve!: (addr: string) => void, tsReject!: (e: Error) => void;
		const tsAddress = new Promise<string>((res, rej) => { tsResolve = res; tsReject = rej; });
		let vm: KernelHandle | null = null;
		if (quick) {
			try {
				vm = await createKernel({ restore: quick.snapshot, disks: [opened.disk] });
				log(`resumed the quick start saved ${new Date(quick.meta.savedAt).toLocaleString()}`);
			} catch (e) {
				log(`quick start not usable (${(e as Error).message}): booting fresh`);
				await dropQuickstart();
			}
		}
		const resumed = !!vm;
		vm ??= await createKernel({
			memoryMiB: MEMORY_MIB,
			memoryFallbackMiB: [768],
			disks: [opened.disk],
			...(mode.kind === "tailscale" ? {
				net: {
					kind: "net" as const,
					backend: { kind: "wisp" as const, servers: "wss://127.0.0.1:1/" },   // refuses everything but the tailnet
					tailscale: { authKey: mode.authKey || undefined, hostname: mode.hostname, ephemeral: mode.ephemeral },
				},
				onTailscale: (e: TailscaleEvent) => onTailscale(e, tsResolve, tsReject),
			} : {}),
		});
		machine = vm;
		vm.exited.then((r) => { update((s) => { s.phase = "stopped"; }); publishInfo(); log(`the machine stopped: ${JSON.stringify(r)}`); });
		await vm.exec("true");
		step("kernel", "done", `${secs(performance.now() - kt)}${resumed ? " · resumed" : ""}`);

		// 3. Tailscale: the emulator binds the tailnet address (its certificate then covers it).
		let bind = "127.0.0.1";
		if (mode.kind === "tailscale") {
			step("ts", "busy", mode.authKey ? "joining" : "waiting for login");
			bind = await tsAddress;
			step("ts", "done", bind);
		}

		// 4. The emulator: already running in a resumed machine, else started now.
		step("emu", "busy", "starting");
		let started: Started | null = null;
		if (quick && resumed) {
			try {
				((await vm.connect(EMULATOR_PORT)) as { close(): void }).close();
				started = { readyMs: 0, version: quick.meta.version, caPem: quick.meta.caPem, endpoint: `https://127.0.0.1:${EMULATOR_PORT}` };
			} catch { log("the resumed machine has no emulator listening: starting it"); }
		}
		if (!started) {
			started = await startEmulator(vm, { bind, log });
			if (mode.kind === "local") {
				const s = started, m = vm;
				// After the packs, so the snapshot doesn't compete with them.
				void Promise.all(Object.values(opened.tiers)).then(() => saveQuickstart(m, { image: quickTag(), version: s.version, caPem: s.caPem }))
					.then((q) => { update((st) => { st.savedAt = Date.now(); }); log(`saved a quick start (${mb(q.bytes)}): later visits resume in a second or two`); })
					.catch((e) => log(`no quick start saved: ${(e as Error).message}`));
			}
		}
		step("emu", "done", resumed ? `${started.version} · resumed with its state` : `${started.version} · ready in ${secs(started.readyMs)}`);
		const readySeconds = (performance.now() - t0) / 1000;
		log(`ready ${readySeconds.toFixed(1)} s after the page opened`);
		update((s) => {
			s.phase = "running"; s.started = started!; s.version = started!.version; s.resumed = resumed; s.readySeconds = readySeconds; s.bind = bind;
			s.endpoint = `https://${bind}:${EMULATOR_PORT}`;
		});
		publishInfo();
		if (mode.kind === "local") armAutosave();

		// 5. Databases and routes: what apps can reach through this tab.
		await ensureClient();
		const { watchDbs } = await import("./dbs.ts");
		// This machine's databases only: the databases tab reports its own.
		watchDbs(ensureOwnClient, onActivity, (dbs) => {
			const before = new Set(state.dbs.map((d) => `${d.id}:${d.port}`));
			for (const d of dbs) if (!before.has(`${d.id}:${d.port}`) && d.status === "available") log(`database ${d.id} (${d.engine}) listens on port ${d.port}`);
			update((s) => { s.dbs = dbs; });
			publishInfo();
			refreshRoutes();
		});
		refreshRoutes();
		let rosterKey = "";
		subscribe(() => {
			const k = JSON.stringify(state.tabs.map((t) => [t.role, t.info.phase, t.info.caPem?.length, t.info.dbs]));
			if (k !== rosterKey) { rosterKey = k; refreshRoutes(); }
		});

		// 6. The connection to your apps (the main tab only).
		if (state.role === "db") step("conn", "done", "databases tab: the main tab carries the connections");
		else if (mode.kind === "local") {
			if (mode.bridge) {
				step("conn", "busy", "pairing with the helper");
				const b = startBridge({
					port: mode.bridge.port, token: mode.bridge.token, log, hello, openRoute,
					onState: (bs) => {
						if (bs.total !== state.bridge.total || bs.bytesIn !== state.bridge.bytesIn) markActivity();
						update((s) => { s.bridge = { ...bs, wanted: true }; });
						step("conn", bs.connected ? "done" : "fail", bs.connected ? `helper paired · ${bs.total} connections · ${mb(bs.bytesIn)} in, ${mb(bs.bytesOut)} out` : (bs.error ?? "not paired"));
					},
				});
				helperLinks.add(b);
			} else if (!mode.tailcat) step("conn", "skip", "no helper: pick a way to connect on the Connect page");
			if (mode.tailcat) { step("conn", "busy", "tailcat"); await startTailcatNow(); step("conn", state.tailcat.state === "ready" ? "done" : "fail", state.tailcat.state === "ready" ? "tailcat ready" : (state.tailcat.error ?? "tailcat failed")); }
		} else step("conn", "done", `tailnet ${bind}:${EMULATOR_PORT}`);
	} catch (e) {
		update((s) => { s.phase = "failed"; s.problem = (e as Error).message.split("\n")[0]; });
		publishInfo();
		log(`error: ${(e as Error).stack ?? e}`);
		for (const [id, st] of Object.entries(state.steps)) if (st.state === "busy") step(id as keyof typeof state.steps, "fail", (e as Error).message.split("\n")[0]);
	}
}

function onTailscale(e: TailscaleEvent, resolve: (a: string) => void, reject: (e: Error) => void) {
	if (e.type === "authurl") {
		log(`Tailscale login: ${e.url}`);
		update((s) => { s.tsLogin = e.url; });
		window.open(e.url, "_blank", "noopener");
	} else if (e.type === "status") {
		const v4 = e.status.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
		if (e.status.name) update((s) => { s.tsName = e.status.name.replace(/\.$/, ""); });
		if (v4 && e.status.state === "running") { update((s) => { s.tsLogin = undefined; }); resolve(v4); }
		if (e.status.error) log(`Tailscale: ${e.status.error}`);
		if ((e.status.state as string) === "error") reject(new Error(e.status.error ?? "Tailscale failed"));
	}
}
