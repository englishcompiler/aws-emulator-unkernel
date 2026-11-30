// The page's side of the helper (bridge/unaws-helper.mjs). A control channel
// tells the helper which ports to open on your computer (the route table:
// the AWS API, each database, the databases tab's API) and what to write in
// its env files; for each app connection the helper announces, the page opens
// a socket to that route and carries the bytes.
//
// Two transports, same messages: a local WebSocket (helper on this computer,
// one WebSocket per connection), or tailcat (helper on any machine, every
// connection multiplexed over one tailcat connection: see tailcat.ts).

import { pipeSocks, type Sock } from "./portsocket.ts";

export interface Route { port: number; label: string; kind: "api" | "db"; tab: "main" | "db"; guest: number }
export interface HelperHello {
	version: string;
	/** Every emulator's certificate (the helper writes them all into ca.pem). */
	cas: string[];
	credentials?: { accessKeyId: string; secretAccessKey: string };
	region: string;
	/**
	 * API endpoints: services null = the default endpoint, else AWS_ENDPOINT_URL_<SERVICE> for those.
	 * caPem: offer it as plain HTTP and let the helper do TLS with this certificate (a second
	 * emulator's certificate has the same name as the first's, which one CA bundle can't hold).
	 */
	apis: { port: number; services: string[] | null; caPem?: string }[];
	routes: { port: number; label: string }[];
}
export interface LinkState { connected: boolean; open: number; total: number; bytesIn: number; bytesOut: number; error?: string; listening: Record<number, number>; where?: string }

export interface Control { send(m: unknown): void; onmessage: ((m: any) => void) | null }

/** Read #bridge=PORT&token=TOKEN from the page's URL (the link the helper opens). */
export function bridgeFromHash(hash = location.hash): { port: number; token: string } | null {
	const p = new URLSearchParams(hash.replace(/^#/, ""));
	const port = Number(p.get("bridge")), token = p.get("token");
	return port > 0 && port < 65536 && token ? { port, token } : null;
}

/** What both transports do on their control channel. */
export function helperSession(ctl: Control, hello: () => HelperHello, onListening: (map: Record<number, number>, where?: string) => void, log: (m: string) => void) {
	ctl.onmessage = (m: { type: string; ports?: Record<string, number>; message?: string; where?: string }) => {
		if (m.type === "listening") onListening(Object.fromEntries(Object.entries(m.ports ?? {}).map(([k, v]) => [Number(k), v])), m.where);
		else if (m.type === "log") log(`helper: ${m.message}`);
	};
	const send = () => ctl.send({ type: "hello", ...hello() });
	send();
	return { refresh: send };
}

function wsSock(ws: WebSocket, early: ArrayBuffer[]): Sock {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const readable = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; for (const b of early.splice(0)) c.enqueue(new Uint8Array(b)); } });
	ws.onmessage = (e) => { try { ctrl.enqueue(new Uint8Array(e.data as ArrayBuffer)); } catch {} };
	const end = () => { try { ctrl.close(); } catch {} };
	ws.addEventListener("close", end);
	ws.addEventListener("error", end);
	const writable = new WritableStream<Uint8Array>({
		async write(c) {
			// The WebSocket API has no backpressure: hold while a lot is queued.
			while (ws.bufferedAmount > 8 << 20 && ws.readyState === WebSocket.OPEN) await new Promise((r) => setTimeout(r, 5));
			if (ws.readyState !== WebSocket.OPEN) throw new Error("closed");
			ws.send(c);
		},
		close() { ws.close(); },
		abort() { ws.close(); },
	});
	return { readable, writable, close: () => { try { ws.close(); } catch {} } };
}

export interface BridgeOptions {
	port: number;
	token: string;
	hello: () => HelperHello;
	openRoute(port: number): Promise<Sock> | null;
	onState?: (s: LinkState) => void;
	log?: (m: string) => void;
}

export function startBridge({ port, token, hello, openRoute, onState = () => {}, log = () => {} }: BridgeOptions): { stop(): void; refresh(): void } {
	const base = `ws://127.0.0.1:${port}`;
	const q = `token=${encodeURIComponent(token)}`;
	const state: LinkState = { connected: false, open: 0, total: 0, bytesIn: 0, bytesOut: 0, listening: {} };
	const emit = () => onState({ ...state });
	let stopped = false, control: WebSocket | null = null, retry = 1000;
	let session: { refresh(): void } | null = null;

	const carry = async (id: number, routePort: number) => {
		const ws = new WebSocket(`${base}/conn?${q}&id=${id}`);
		ws.binaryType = "arraybuffer";
		const early: ArrayBuffer[] = [];
		ws.onmessage = (e) => early.push(e.data as ArrayBuffer);
		state.open++; state.total++; emit();
		try {
			const target = openRoute(routePort);
			if (!target) throw new Error(`no route for port ${routePort}`);
			const t = await target;
			await new Promise<void>((res, rej) => {
				if (ws.readyState === WebSocket.OPEN) return res();
				ws.addEventListener("open", () => res(), { once: true });
				ws.addEventListener("close", () => rej(new Error("helper closed it")), { once: true });
			});
			await pipeSocks(wsSock(ws, early), t, (a, b) => { state.bytesIn += a; state.bytesOut += b; });
		} catch (e) {
			log(`connection ${id} (port ${routePort}): ${(e as Error).message}`);
			try { ws.close(); } catch {}
		}
		state.open--; emit();
	};

	/**
	 * Chrome (Local Network Access) holds a public page's connection to
	 * 127.0.0.1 until the user allows "apps and services on this device":
	 * the WebSocket then stays CONNECTING with no error. Say so.
	 */
	const lnaHint = async (ws: WebSocket) => {
		let st = "";
		try { st = (await navigator.permissions.query({ name: "local-network-access" as PermissionName })).state; } catch {}
		if (ws.readyState !== WebSocket.CONNECTING || control !== ws) return;
		state.error = st === "denied"
			? "blocked: allow \"apps and services on this device\" for this site (site settings, left of the address bar), then reload"
			: "waiting for your OK: allow this site to access apps on this device (prompt by the address bar)";
		emit();
	};

	const connect = () => {
		if (stopped) return;
		const ws = new WebSocket(`${base}/control?${q}`);
		control = ws;
		const hint = setTimeout(() => void lnaHint(ws), 2500);
		const ctl: Control = { send: (m) => ws.send(JSON.stringify(m)), onmessage: null };
		ws.onopen = () => {
			clearTimeout(hint);
			retry = 1000;
			state.connected = true; state.error = undefined; emit();
			session = helperSession(ctl, hello, (map) => { state.listening = map; emit(); }, log);
			log("paired with the helper");
		};
		ws.onmessage = (e) => {
			let m: { type: string; id?: number; port?: number };
			try { m = JSON.parse(String(e.data)); } catch { return; }
			if (m.type === "open" && typeof m.id === "number") void carry(m.id, m.port ?? 9297);
			else ctl.onmessage?.(m);
		};
		ws.onclose = (e) => {
			clearTimeout(hint);
			if (control !== ws) return;
			session = null;
			state.connected = false;
			state.error = e.code === 4000 ? "another page took over the helper" : "helper not reachable";
			emit();
			if (e.code === 4000 || stopped) return;
			setTimeout(connect, retry);
			retry = Math.min(retry * 2, 15_000);
		};
	};
	connect();
	return { stop() { stopped = true; control?.close(); }, refresh() { session?.refresh(); } };
}
