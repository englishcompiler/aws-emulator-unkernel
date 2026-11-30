// tailcat mode: this tab becomes a tailcat server (tailcat-worker.ts), so any
// machine that has its address can reach the emulator, with no account and
// no helper:  tailcat forward <addr> 9297 <database ports…>
// Port 9299 is unaws's own: one tailcat connection that carries every route
// (bridge/mux.mjs), used by the helper's --tailcat mode so a remote machine
// gets env files and database ports by itself.

import { wrapPort, pipeSocks, type Sock } from "./portsocket.ts";
import { Mux, type MuxStream } from "../../bridge/mux.mjs";

export const MUX_PORT = 9299;
const KEY = "unaws-tailcat-key";

export interface TailcatOptions {
	/** A socket to whatever this tab serves on that port (the route table), or null. */
	openRoute(port: number): Promise<Sock> | null;
	/** A remote helper connected on the mux port: give it a link for its control messages. */
	onHelper(link: { send(m: unknown): void; onmessage: ((m: any) => void) | null; closed: Promise<void> }): void;
	onConnCount(open: number, total: number): void;
	log(m: string): void;
}

export function muxStreamSock(s: MuxStream): Sock {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	let pending: (() => void) | null = null;
	const readable = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; }, pull() { const p = pending; pending = null; p?.(); } }, { highWaterMark: 1 });
	// The mux grants credit once ondata resolves: resolve when the reader wants more.
	s.ondata = (u8) => { ctrl.enqueue(u8); if ((ctrl.desiredSize ?? 0) > 0) return; return new Promise<void>((r) => { pending = r; }); };
	s.onend = () => { try { ctrl.close(); } catch {} const p = pending; pending = null; p?.(); };
	const writable = new WritableStream<Uint8Array>({ write: (c) => s.write(c.slice()), close: () => s.close(), abort: () => s.close() });
	return { readable, writable, close: () => s.close() };
}

export async function startTailcat(o: TailcatOptions): Promise<{ addr: string; stop(): void; newAddress(): void }> {
	const worker = new Worker(new URL("./tailcat-worker.ts", import.meta.url), { type: "module", name: "unaws-tailcat" });
	let open = 0, total = 0;
	const count = (d: number) => { open += d; if (d > 0) total++; o.onConnCount(open, total); };
	let keyJSON = "";
	try { keyJSON = localStorage.getItem(KEY) ?? ""; } catch {}
	const ready = new Promise<string>((resolve, reject) => {
		worker.onmessage = (e: MessageEvent<{ t: string; port?: number; addr?: string; keyJSON?: string; message?: string }>) => {
			const m = e.data;
			if (m.t === "ready") { try { localStorage.setItem(KEY, m.keyJSON!); } catch {} resolve(m.addr!); }
			else if (m.t === "error") reject(new Error(m.message));
			else if (m.t === "conn") onConn(m.port!, wrapPort(e.ports[0]!));
		};
		worker.onerror = (e) => reject(new Error(e.message || "tailcat worker failed"));
	});
	function onConn(port: number, sock: Sock) {
		if (port === MUX_PORT) return void serveMux(sock);
		const target = o.openRoute(port);
		if (!target) { o.log(`tailcat: nothing on port ${port}`); sock.close(); return; }
		count(1);
		target.then((t) => pipeSocks(sock, t)).catch((e) => { o.log(`tailcat: port ${port}: ${(e as Error).message}`); sock.close(); }).finally(() => count(-1));
	}
	function serveMux(sock: Sock) {
		const w = sock.writable.getWriter();
		let chain = Promise.resolve();
		let closedRes!: () => void;
		const closed = new Promise<void>((r) => { closedRes = r; });
		const link = { send: (m: unknown) => mux.control(m), onmessage: null as ((m: any) => void) | null, closed };
		const mux = new Mux({
			odd: false,
			send: (u8) => { chain = chain.then(() => w.write(u8)).catch(() => mux.destroy()); },
			oncontrol: (m) => link.onmessage?.(m),
			onopen: (s) => {
				const target = o.openRoute(s.port);
				if (!target) { s.close(); return; }
				count(1);
				target.then((t) => pipeSocks(muxStreamSock(s), t)).catch(() => s.close()).finally(() => count(-1));
			},
		});
		void (async () => {
			const r = sock.readable.getReader();
			try { for (let x = await r.read(); !x.done; x = await r.read()) mux.input(x.value); } catch {}
			mux.destroy(); sock.close(); closedRes();
		})();
		o.onHelper(link);
	}
	worker.postMessage({ t: "start", execUrl: new URL("./tailcat/wasm_exec.js", location.href).href, wasmUrl: new URL("./tailcat/unaws-tailcat.wasm.gz", location.href).href, keyJSON });
	const addr = await ready;
	return {
		addr,
		stop: () => worker.terminate(),
		newAddress: () => { try { localStorage.removeItem(KEY); } catch {} },
	};
}
