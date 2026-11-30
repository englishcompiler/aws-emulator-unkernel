// Tabs working together. One tab is "main": it owns the connection to your
// apps (helper, tailcat). Another may be the "db" tab: its own emulator, for
// RDS and ElastiCache, so database engines get their own tab (their own CPU
// thread and memory) and a heavy query can't stall the rest of AWS.
// Connections go straight between tabs over MessagePorts (portsocket.ts);
// the SharedWorker in mesh-worker.ts only introduces them.

import { wrapPort, type Sock } from "./portsocket.ts";

export type Role = "main" | "db" | "";

export interface DbEndpoint { kind: "rds" | "elasticache"; id: string; engine: string; port: number; status: string; user?: string; dbName?: string }

export interface TabInfo {
	phase: string;
	version?: string;
	caPem?: string;
	credentials?: { accessKeyId: string; secretAccessKey: string };
	dbs?: DbEndpoint[];
}
export interface TabEntry { id: string; role: Role; info: TabInfo }

/** Services that go to the databases tab when one is open. */
export const DB_SERVICES = ["rds", "elasticache"];

export interface Mesh {
	readonly id: string;
	role: Role;
	tabs: TabEntry[];
	/** Called with the new list whenever a tab joins, leaves or changes. */
	onRoster(cb: (tabs: TabEntry[]) => void): () => void;
	setInfo(info: TabInfo): void;
	setRole(role: Role): Promise<boolean>;
	/** A socket to a port inside another tab's machine. */
	connect(role: Role, port: number): Promise<Sock>;
	/** Something that looks like vm.connect(), for clients. */
	connectable(role: Role): { connect(port: number): Promise<Sock> };
}

let mesh: Mesh | null = null;
export const getMesh = () => mesh;

export async function joinMesh(role: Role, info: TabInfo, onIncoming: (port: number, sock: Sock) => void): Promise<{ mesh: Mesh; taken: boolean }> {
	if (typeof SharedWorker === "undefined" || !navigator.locks) throw new Error("this browser has no SharedWorker or Web Locks");
	const id = crypto.randomUUID();
	// The lock lives as long as this tab: the worker waits on it to notice we left.
	await new Promise<void>((granted) => void navigator.locks.request(`unaws-tab-${id}`, () => { granted(); return new Promise(() => {}); }));
	const w = new SharedWorker(new URL("./mesh-worker.ts", import.meta.url), { type: "module", name: "unaws-mesh" });
	const port = w.port;
	const rosterCbs = new Set<(t: TabEntry[]) => void>();
	let taken = false;
	let roleWait: ((ok: boolean) => void) | null = null;
	const m: Mesh = {
		id, role, tabs: [],
		onRoster(cb) { rosterCbs.add(cb); return () => rosterCbs.delete(cb); },
		setInfo(i) { port.postMessage({ t: "info", info: i }); },
		setRole(r) {
			return new Promise((res) => {
				roleWait = res;
				port.postMessage({ t: "role", role: r });
				setTimeout(() => { if (roleWait === res) { roleWait = null; res(m.tabs.find((t) => t.id === id)?.role === r); } }, 1500);
			});
		},
		async connect(r, p) {
			if (!m.tabs.some((t) => t.role === r)) throw new Error(`no ${r} tab`);
			const ch = new MessageChannel();
			port.postMessage({ t: "connect", to: r, port: p }, [ch.port2]);
			return wrapPort(ch.port1);
		},
		connectable(r) { return { connect: (p) => m.connect(r, p) }; },
	};
	const first = new Promise<void>((res) => {
		port.onmessage = (ev) => {
			const d = ev.data as { t: string; tabs?: TabEntry[]; port?: number; role?: string };
			if (d.t === "roster") {
				m.tabs = d.tabs!;
				const mine = m.tabs.find((t) => t.id === id);
				if (mine) {
					m.role = mine.role;
					if (roleWait) { const w2 = roleWait; roleWait = null; w2(true); }
				}
				for (const cb of rosterCbs) cb(m.tabs);
				res();
			} else if (d.t === "taken") {
				taken = true;
				if (roleWait) { const w2 = roleWait; roleWait = null; w2(false); }
			} else if (d.t === "incoming") onIncoming(d.port!, wrapPort(ev.ports[0]!));
		};
	});
	port.start();
	port.postMessage({ t: "join", id, role, info });
	addEventListener("pagehide", () => port.postMessage({ t: "leave" }));
	await first;
	mesh = m;
	return { mesh: m, taken };
}
