// The page's side of bridge/aws-emulator-bridge.mjs: a control WebSocket to
// the helper on 127.0.0.1, and for each app connection the helper announces,
// a WebSocket of its own piped into the emulator through vm.connect().

import { EMULATOR_PORT } from "./emulator.ts";

interface GuestSocket { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): void }
export interface Connectable { connect(port: number): Promise<unknown> }

export interface BridgeHello { version: string; caPem: string; credentials?: { accessKeyId: string; secretAccessKey: string }; region: string }

export interface BridgeOptions {
	port: number;
	token: string;
	vm: Connectable;
	hello: BridgeHello;
	onState?: (s: BridgeState) => void;
	log?: (m: string) => void;
}

export interface BridgeState { connected: boolean; open: number; total: number; bytesIn: number; bytesOut: number; error?: string }

/** Read #bridge=PORT&token=TOKEN from the page's URL (the link the helper opens). */
export function bridgeFromHash(hash = location.hash): { port: number; token: string } | null {
	const p = new URLSearchParams(hash.replace(/^#/, ""));
	const port = Number(p.get("bridge")), token = p.get("token");
	return port > 0 && port < 65536 && token ? { port, token } : null;
}

export function startBridge({ port, token, vm, hello, onState = () => {}, log = () => {} }: BridgeOptions): { stop(): void } {
	const base = `ws://127.0.0.1:${port}`;
	const q = `token=${encodeURIComponent(token)}`;
	const state: BridgeState = { connected: false, open: 0, total: 0, bytesIn: 0, bytesOut: 0 };
	const emit = () => onState({ ...state });
	let stopped = false, control: WebSocket | null = null, retry = 1000;

	const carry = async (id: number) => {
		const ws = new WebSocket(`${base}/conn?${q}&id=${id}`);
		ws.binaryType = "arraybuffer";
		state.open++; state.total++; emit();
		const early: ArrayBuffer[] = [];
		let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
		let guest: GuestSocket | null = null;
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			state.open--; emit();
			try { ws.close(); } catch {}
			writer?.close().catch(() => {});
			guest?.close();
		};
		ws.onmessage = (e) => {
			const b = e.data as ArrayBuffer;
			state.bytesIn += b.byteLength;
			if (writer) writer.write(new Uint8Array(b)).catch(finish);
			else early.push(b);
		};
		ws.onclose = finish;
		ws.onerror = finish;
		try {
			guest = (await vm.connect(EMULATOR_PORT)) as GuestSocket;
		} catch (e) {
			log(`connection ${id}: the emulator refused it (${(e as Error).message})`);
			return finish();
		}
		writer = guest.writable.getWriter();
		for (const b of early.splice(0)) writer.write(new Uint8Array(b)).catch(finish);
		await new Promise<void>((res) => { if (ws.readyState === WebSocket.OPEN) res(); else ws.addEventListener("open", () => res(), { once: true }); ws.addEventListener("close", () => res(), { once: true }); });
		const reader = guest.readable.getReader();
		try {
			for (;;) {
				const { done: eof, value } = await reader.read();
				if (eof || ws.readyState !== WebSocket.OPEN) break;
				// The WebSocket API has no backpressure: hold while a lot is queued.
				while (ws.bufferedAmount > 8 << 20 && ws.readyState === WebSocket.OPEN) await new Promise((r) => setTimeout(r, 5));
				ws.send(value);
				state.bytesOut += value.length;
			}
		} catch {}
		finish();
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
		ws.onopen = () => {
			clearTimeout(hint);
			retry = 1000;
			state.connected = true; state.error = undefined; emit();
			ws.send(JSON.stringify({ type: "hello", ...hello }));
			log("paired with the bridge helper");
		};
		ws.onmessage = (e) => {
			let m: { type: string; id?: number };
			try { m = JSON.parse(String(e.data)); } catch { return; }
			if (m.type === "open" && typeof m.id === "number") void carry(m.id);
		};
		ws.onclose = (e) => {
			clearTimeout(hint);
			if (control !== ws) return;
			state.connected = false;
			state.error = e.code === 4000 ? "another page took over the bridge" : "bridge helper not reachable";
			emit();
			if (e.code === 4000 || stopped) return;
			setTimeout(connect, retry);
			retry = Math.min(retry * 2, 15_000);
		};
	};
	connect();
	return { stop() { stopped = true; control?.close(); } };
}
