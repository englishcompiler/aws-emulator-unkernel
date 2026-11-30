/// <reference lib="webworker" />
// Runs the tailcat listener (Go compiled to WebAssembly, tailcat/main_js.go)
// off the page's thread: in a worker its timers and relay connection keep
// going when the tab is in the background. Each tailcat connection is handed
// to the page as a MessagePort socket (portsocket.ts).

import { wrapPort, type Sock } from "./portsocket.ts";

interface TcConn { read(): Promise<Uint8Array | null>; write(u8: Uint8Array): Promise<void>; end(): void; close(): void }
declare const Go: new () => { importObject: WebAssembly.Imports; run(i: WebAssembly.Instance): Promise<void> };
declare const unawsTailcat: { serve(o: { keyJSON?: string; onConn(port: number, c: TcConn): void }): Promise<{ addr: string; keyJSON: string }> };

const post = (m: unknown, t: Transferable[] = []) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m, t);

function pump(c: TcConn, s: Sock) {
	let ends = 0;
	const done = () => { if (++ends === 2) { c.close(); s.close(); } };
	void (async () => {   // tailcat -> page
		const w = s.writable.getWriter();
		try { for (let d = await c.read(); d; d = await c.read()) if (d.length) await w.write(d); await w.close(); }
		catch { s.close(); c.close(); }
		done();
	})();
	void (async () => {   // page -> tailcat
		const r = s.readable.getReader();
		try { for (let x = await r.read(); !x.done; x = await r.read()) await c.write(x.value); c.end(); }
		catch { s.close(); c.close(); }
		done();
	})();
}

self.onmessage = async (e: MessageEvent<{ t: "start"; execUrl: string; wasmUrl: string; keyJSON?: string }>) => {
	if (e.data.t !== "start") return;
	try {
		await import(/* @vite-ignore */ e.data.execUrl);   // Go's wasm_exec.js: defines globalThis.Go
		const go = new Go();
		const res = await fetch(e.data.wasmUrl);
		if (!res.ok) throw new Error(`tailcat module: HTTP ${res.status}`);
		// Some servers send .gz with Content-Encoding: gzip (the browser has unpacked it then), some don't.
		let bytes = await res.arrayBuffer();
		const head = new Uint8Array(bytes, 0, 2);
		if (head[0] === 0x1f && head[1] === 0x8b) bytes = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
		const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
		void go.run(instance);
		const r = await unawsTailcat.serve({
			keyJSON: e.data.keyJSON || undefined,
			onConn(port, c) {
				const ch = new MessageChannel();
				post({ t: "conn", port }, [ch.port2]);
				pump(c, wrapPort(ch.port1));
			},
		});
		post({ t: "ready", addr: r.addr, keyJSON: r.keyJSON });
	} catch (err) {
		post({ t: "error", message: (err as Error).message });
	}
};
