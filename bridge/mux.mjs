// Many TCP connections over one byte stream: how unaws reaches every port in
// the browser tab (the AWS API, each database, a second tab) through a single
// connection, e.g. one tailcat port. Used by the helper (Node) and the page.
//
// Frame: type u8 | stream id u32 | length u32 | payload
//   0 CONTROL  JSON (stream 0)
//   1 OPEN     u16 port: a new stream to that port on the far side
//   2 DATA     bytes
//   3 END      the stream is closed (both ways)
//   4 WINDOW   u32: the receiver took that many more bytes
// Each stream may have WINDOW bytes in flight, so one slow connection (a big
// upload) never holds up the others.

const HEAD = 9;
const WINDOW = 256 << 10;
const MAX_DATA = 64 << 10;
const T = { CONTROL: 0, OPEN: 1, DATA: 2, END: 3, WINDOW: 4 };
const enc = new TextEncoder(), dec = new TextDecoder();

function frame(type, id, payload = new Uint8Array(0)) {
	const f = new Uint8Array(HEAD + payload.length);
	const v = new DataView(f.buffer);
	v.setUint8(0, type); v.setUint32(1, id); v.setUint32(5, payload.length);
	f.set(payload, HEAD);
	return f;
}

export class MuxStream {
	constructor(mux, id, port) {
		this.mux = mux; this.id = id; this.port = port;
		this.credit = WINDOW; this.closed = false;
		this.creditWaiters = [];
		this.ondata = null;   // (u8) => void | Promise: the next chunk waits for it
		this.onend = null;
		this.inbox = Promise.resolve();
	}
	/** Resolves once the far side has room for all of it. */
	async write(u8) {
		for (let off = 0; off < u8.length;) {
			while (this.credit <= 0 && !this.closed) await new Promise((r) => this.creditWaiters.push(r));
			if (this.closed) throw new Error("stream closed");
			const n = Math.min(this.credit, MAX_DATA, u8.length - off);
			this.credit -= n;
			this.mux.send(frame(T.DATA, this.id, u8.subarray(off, off + n)));
			off += n;
		}
	}
	close() { if (this.closed) return; this.mux.send(frame(T.END, this.id)); this.gone(); }
	gone() {
		if (this.closed) return;
		this.closed = true;
		this.mux.streams.delete(this.id);
		for (const w of this.creditWaiters.splice(0)) w();
		this.inbox.then(() => this.onend?.());
	}
	deliver(u8) {
		this.inbox = this.inbox.then(async () => {
			try { await this.ondata?.(u8); } catch { this.close(); return; }
			if (!this.closed) { const w = new Uint8Array(4); new DataView(w.buffer).setUint32(0, u8.length); this.mux.send(frame(T.WINDOW, this.id, w)); }
		});
	}
}

export class Mux {
	/**
	 * send(u8): put bytes on the shared stream.
	 * onopen(stream): the far side opened a stream (stream.port says where to).
	 * oncontrol(obj): a control message.
	 * odd: this side numbers its streams odd (the other side even).
	 */
	constructor({ send, onopen = (s) => s.close(), oncontrol = () => {}, odd = true }) {
		this.send = send; this.onopen = onopen; this.oncontrol = oncontrol;
		this.streams = new Map();
		this.next = odd ? 1 : 2;
		this.buf = new Uint8Array(0);
		this.dead = false;
	}
	open(port) {
		const id = this.next; this.next += 2;
		const s = new MuxStream(this, id, port);
		this.streams.set(id, s);
		const p = new Uint8Array(2); new DataView(p.buffer).setUint16(0, port);
		this.send(frame(T.OPEN, id, p));
		return s;
	}
	control(obj) { this.send(frame(T.CONTROL, 0, enc.encode(JSON.stringify(obj)))); }
	/** Feed bytes read from the shared stream. */
	input(chunk) {
		if (this.dead) return;
		this.buf = this.buf.length ? concat(this.buf, chunk) : chunk;
		while (this.buf.length >= HEAD) {
			const v = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
			const type = v.getUint8(0), id = v.getUint32(1), len = v.getUint32(5);
			if (len > (16 << 20)) { this.destroy(); return; }
			if (this.buf.length < HEAD + len) return;
			const payload = this.buf.slice(HEAD, HEAD + len);
			this.buf = this.buf.subarray(HEAD + len);
			const s = this.streams.get(id);
			if (type === T.CONTROL) { try { this.oncontrol(JSON.parse(dec.decode(payload))); } catch {} }
			else if (type === T.OPEN) {
				const ns = new MuxStream(this, id, new DataView(payload.buffer, payload.byteOffset).getUint16(0));
				this.streams.set(id, ns);
				this.onopen(ns);
			} else if (type === T.DATA) s?.deliver(payload);
			else if (type === T.END) s?.gone();
			else if (type === T.WINDOW && s) {
				s.credit += new DataView(payload.buffer, payload.byteOffset).getUint32(0);
				for (const w of s.creditWaiters.splice(0)) w();
			}
		}
	}
	/** The shared stream is gone: every stream ends. */
	destroy() {
		if (this.dead) return;
		this.dead = true;
		for (const s of [...this.streams.values()]) s.gone();
	}
}

function concat(a, b) { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; }
