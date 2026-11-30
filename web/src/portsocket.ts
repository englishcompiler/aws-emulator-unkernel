// A TCP-like socket over a MessagePort: how a connection crosses from one tab
// to another (mesh.ts) or out of the tailcat worker. Bytes move as
// transferred ArrayBuffers; each side may have WINDOW bytes unacknowledged,
// so a slow reader holds the writer back instead of piling up memory.
// Half-close is kept: ending the writable says "no more from me" (TCP FIN)
// and the other direction stays open until it ends too.
//
// Messages: {d: ArrayBuffer} data, {a: n} n bytes taken, {f: 1} no more data, {e: 1} closed.

export interface Sock { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): void }

const WINDOW = 1 << 20;

export function wrapPort(mp: MessagePort): Sock {
	let credit = WINDOW, closed = false, peerDone = false;
	const queue: Uint8Array[] = [];
	let wake: (() => void) | null = null;
	let creditWake: (() => void) | null = null;
	const nudge = () => { const w = wake; wake = null; w?.(); };
	const nudgeCredit = () => { const w = creditWake; creditWake = null; w?.(); };
	const close = () => {
		if (closed) return;
		closed = true; peerDone = true;
		try { mp.postMessage({ e: 1 }); } catch {}
		nudge(); nudgeCredit();
		setTimeout(() => mp.close(), 0);
	};
	mp.onmessage = (ev) => {
		const m = ev.data as { d?: ArrayBuffer; a?: number; f?: 1; e?: 1 };
		if (m.d) { queue.push(new Uint8Array(m.d)); nudge(); }
		else if (m.a) { credit += m.a; nudgeCredit(); }
		else if (m.f) { peerDone = true; nudge(); }
		else if (m.e) { peerDone = true; closed = true; nudge(); nudgeCredit(); mp.close(); }
	};
	mp.start();
	const readable = new ReadableStream<Uint8Array>({
		async pull(c) {
			while (!queue.length && !peerDone) await new Promise<void>((r) => { wake = r; });
			const b = queue.shift();
			if (b) { c.enqueue(b); if (!closed) mp.postMessage({ a: b.length }); }
			else c.close();
		},
		cancel: close,
	}, { highWaterMark: 0 });
	const writable = new WritableStream<Uint8Array>({
		async write(chunk) {
			while (credit <= 0 && !closed) await new Promise<void>((r) => { creditWake = r; });
			if (closed) throw new Error("socket closed");
			const copy = chunk.slice();
			credit -= copy.length;
			mp.postMessage({ d: copy.buffer }, [copy.buffer]);
		},
		close() { if (!closed) mp.postMessage({ f: 1 }); },
		abort: close,
	});
	return { readable, writable, close };
}

/** Join two sockets until both directions end (or either fails). */
export function pipeSocks(a: Sock, b: Sock, onBytes?: (toB: number, toA: number) => void): Promise<void> {
	const count = (dir: "ab" | "ba") => new TransformStream<Uint8Array, Uint8Array>({
		transform(c, ctl) { if (onBytes) dir === "ab" ? onBytes(c.length, 0) : onBytes(0, c.length); ctl.enqueue(c); },
	});
	const one = (from: Sock, to: Sock, dir: "ab" | "ba") => from.readable.pipeThrough(count(dir)).pipeTo(to.writable).catch(() => { a.close(); b.close(); });
	return Promise.all([one(a, b, "ab"), one(b, a, "ba")]).then(() => { a.close(); b.close(); });
}
