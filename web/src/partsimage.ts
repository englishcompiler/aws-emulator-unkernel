// The emulator image as a read-only disk over HTTP, published as part files
// (emulator-<sha>.p000, .p001, ...), read lazily with Range requests.
//
// Why not unkernel's HttpBase over one 299 MB file: GitHub Pages' CDN fills
// a whole file from origin before it answers a Range request on a cold edge,
// so right after a deploy the first range of a 299 MB file waited about 30 s
// and then failed with HTTP 503. 16 MiB parts fill in well under a second.
// This reader also times requests out and retries them, which a CDN needs.
//
// The packs (bootpack.ts) fill `chunks` and `pending` directly, as with
// HttpBase: a read of a chunk that is on its way waits for it.

import type { DiskBase } from "unkernel";

export interface ImageParts {
	/** Bytes per part (the last part may be shorter). */
	partSize: number;
	/** Part file names, relative to packs.json. */
	files: string[];
}

export interface PartsImageStats { requests: number; bytes: number; retries: number; failures: number }

const TIMEOUT_MS = 20_000;
const ATTEMPTS = 5;
/** Chunks fetched per miss at least (read-ahead), and at most per request. */
const MIN_RUN = 4, MAX_RUN = 32;
const PACK_WAIT_MS = 150;

export class PartsImage implements DiskBase {
	readonly chunks = new Map<number, Uint8Array>();
	/** Chunks being fetched by this reader. */
	readonly pending = new Map<number, Promise<void>>();
	/**
	 * Chunks a pack stream will deliver (bootpack.ts). A read waits for one
	 * at most PACK_WAIT_MS, then fetches it itself: the boot's reads differ a
	 * little from run to run, and a chunk recorded late in a pack must not
	 * hold the boot until the stream gets there.
	 */
	readonly packPending = new Map<number, Promise<void>>();
	readonly stats: PartsImageStats = { requests: 0, bytes: 0, retries: 0, failures: 0 };
	readonly chunksPerPart: number;
	readonly urls: string[];
	readonly partSize: number;
	readonly size: number;
	readonly chunkSize: number;
	/** Stable across visits: a quick-start snapshot names the disk by it. */
	readonly identity: string;
	readonly log: (m: string) => void;

	constructor(urls: string[], partSize: number, size: number, chunkSize: number, identity: string, log: (m: string) => void = console.warn) {
		if (partSize % chunkSize) throw new Error("part size must be a multiple of the chunk size");
		this.urls = urls; this.partSize = partSize; this.size = size; this.chunkSize = chunkSize; this.identity = identity; this.log = log;
		this.chunksPerPart = partSize / chunkSize;
	}

	read(off: number, len: number): Uint8Array | Promise<Uint8Array> {
		const cs = this.chunkSize;
		const c0 = Math.floor(off / cs), c1 = Math.floor((off + len - 1) / cs);
		const waits: Promise<void>[] = [];
		for (let c = c0; c <= c1; c++) {
			if (this.chunks.has(c)) continue;
			const p = this.pending.get(c);
			if (p) { waits.push(p); continue; }
			const pp = this.packPending.get(c);
			if (pp) {
				waits.push(Promise.race([pp, new Promise<void>((r) => setTimeout(r, PACK_WAIT_MS))])
					.then(() => (this.chunks.has(c) ? undefined : (this.pending.get(c) ?? this.#fetchRun(c, c + 1)))));
				continue;
			}
			// A run of missing chunks from c: within c's part, read ahead a little.
			const partEnd = (Math.floor(c / this.chunksPerPart) + 1) * this.chunksPerPart;
			const last = Math.ceil(this.size / cs);
			let e = c + 1;
			while (e < partEnd && e < last && e - c < MAX_RUN && (e <= c1 || e - c < MIN_RUN) && !this.chunks.has(e) && !this.pending.has(e) && !this.packPending.has(e)) e++;
			waits.push(this.#fetchRun(c, e));
			c = e - 1;
		}
		const assemble = (): Uint8Array => {
			if (c0 === c1) {
				const s = off - c0 * cs;
				return this.chunks.get(c0)!.subarray(s, s + len);
			}
			const out = new Uint8Array(len);
			for (let c = c0; c <= c1; c++) {
				const s = Math.max(off, c * cs), e = Math.min(off + len, (c + 1) * cs);
				out.set(this.chunks.get(c)!.subarray(s - c * cs, e - c * cs), s - off);
			}
			return out;
		};
		if (!waits.length) return assemble();
		return Promise.all(waits).then(() => {
			// A pack that failed leaves its chunks absent: read them now.
			for (let c = c0; c <= c1; c++) if (!this.chunks.has(c)) return this.read(off, len);
			return assemble();
		});
	}

	/** Fetch chunks [c0, c1) (all in one part) with one Range request, retried. */
	#fetchRun(c0: number, c1: number): Promise<void> {
		const cs = this.chunkSize;
		const part = Math.floor(c0 / this.chunksPerPart);
		const start = c0 * cs - part * this.partSize;
		const end = Math.min(this.size, c1 * cs) - part * this.partSize;   // exclusive, within the part
		const p = (async () => {
			let lastErr: unknown;
			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				if (attempt) {
					this.stats.retries++;
					await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
				}
				const ac = new AbortController();
				const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
				try {
					this.stats.requests++;
					const r = await fetch(this.urls[part]!, { headers: { range: `bytes=${start}-${end - 1}` }, signal: ac.signal });
					if (r.status !== 206 && r.status !== 200) throw new Error(`HTTP ${r.status}`);
					let buf = new Uint8Array(await r.arrayBuffer());
					if (r.status === 200) buf = buf.subarray(start, end);   // a server that ignored Range
					if (buf.length !== end - start) throw new Error(`got ${buf.length} bytes, wanted ${end - start}`);
					this.stats.bytes += buf.length;
					for (let c = c0; c < c1; c++) {
						const s = (c - c0) * cs;
						const chunk = new Uint8Array(cs);   // full size: a short last chunk is zero-padded
						chunk.set(buf.subarray(s, Math.min(s + cs, buf.length)));
						if (!this.chunks.has(c)) this.chunks.set(c, chunk);
					}
					return;
				} catch (e) {
					lastErr = ac.signal.aborted ? new Error(`no answer in ${TIMEOUT_MS / 1000}s`) : e;
				} finally {
					clearTimeout(timer);
				}
			}
			this.stats.failures++;
			const msg = `${this.urls[part]} bytes ${start}-${end - 1}: ${(lastErr as Error)?.message ?? lastErr}`;
			this.log(`image read failed: ${msg}`);
			throw new Error(msg);
		})();
		for (let c = c0; c < c1; c++) this.pending.set(c, p);
		void p.catch(() => {}).finally(() => { for (let c = c0; c < c1; c++) if (this.pending.get(c) === p) this.pending.delete(c); });
		return p;
	}
}
