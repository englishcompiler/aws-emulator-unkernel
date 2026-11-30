// Packs: the chunks of emulator.erofs that the emulator reads, recorded once
// at build time (image/trace.ts) and shipped as a few files, so the browser
// fetches them in streamed (and cached) requests instead of one HTTP range
// request per page fault.
//
// packs.json  PackIndex (below)
// <tier>.pack the tier's chunks' bytes, in `chunks` order, each chunkSize
//             bytes except the image's last chunk, which may be shorter.
//
// Tiers, streamed one after the other on one connection:
//   boot  what starting the emulator reads (and its first TLS handshake);
//   warm  what the first calls to common services read beyond that.
//
// openImage() opens the image's part files (partsimage.ts: lazy range reads
// for everything else) and marks every packed chunk as "on its way", so a
// guest read of one waits for its pack instead of making its own request. A
// pack that fails (after retries) only leaves its chunks to lazy reads.

import { BaseDisk } from "unkernel";
import { PartsImage, type ImageParts } from "./partsimage.ts";

export interface PackTier {
	name: string;
	/** File name, relative to packs.json. */
	file: string;
	/** Chunk indices, in the order they were first read. */
	chunks: number[];
	/** The file's size in bytes. */
	bytes: number;
}

export interface PackIndex {
	version: 3;
	/** The image the packs were recorded from: its part files (named by content, relative to packs.json) and image.json's facts. */
	image: { parts: ImageParts; size: number; sha256: string; emulator: string };
	/** HttpBase chunk size the indices are in. */
	chunkSize: number;
	tiers: PackTier[];
}

/** 32 KiB: the boot set is 42.8 MB at 32 KiB, 65 MB at 256 KiB (docs/boot-optimization.md). */
export const CHUNK_SIZE = 32 * 1024;

export interface PackProgress { tier: string; loaded: number; total: number; fromCache: boolean }

export interface OpenImageOptions {
	/** packs.json's URL (parts and tiers are relative to it). */
	packsUrl: string;
	/** packs.json's content, if already fetched. */
	index?: PackIndex;
	/** Cache Storage bucket for the packs (repeat visits skip the download). null: no cache. */
	cacheName?: string | null;
	onProgress?: (p: PackProgress) => void;
	log?: (msg: string) => void;
}

export interface OpenedImage {
	disk: BaseDisk;
	base: PartsImage;
	index: PackIndex;
	/** Settles when each tier has been read (or failed). */
	tiers: Record<string, Promise<void>>;
}

/** A pack's bytes as a stream: from Cache Storage if there, else fetched (and cached while streaming). */
async function packStream(url: string, cacheName: string | null, log: (m: string) => void): Promise<{ body: ReadableStream<Uint8Array>; fromCache: boolean }> {
	let cache: Cache | undefined;
	if (cacheName && typeof caches !== "undefined") {
		try {
			cache = await caches.open(cacheName);
			const hit = await cache.match(url);
			if (hit?.body) return { body: hit.body, fromCache: true };
		} catch (e) { log(`pack cache unavailable: ${(e as Error).message}`); cache = undefined; }
	}
	const r = await fetchRetry(url);
	if (!cache) return { body: r.body, fromCache: false };
	const [a, b] = r.body.tee();
	void cache.put(url, new Response(b, { headers: { "content-type": "application/octet-stream" } }))
		.catch((e) => log(`pack not cached: ${(e as Error).message}`));
	return { body: a, fromCache: false };
}

/** GET with a timeout to the first byte and retries (a cold CDN edge can stall or answer 503). */
export async function fetchRetry(url: string, attempts = 4, timeoutMs = 30_000, init: RequestInit = {}): Promise<Response & { body: ReadableStream<Uint8Array> }> {
	let last: unknown;
	for (let i = 0; i < attempts; i++) {
		if (i) await new Promise((r) => setTimeout(r, 1000 * 2 ** (i - 1)));
		const ac = new AbortController();
		const t = setTimeout(() => ac.abort(), timeoutMs);
		try {
			const r = await fetch(url, { ...init, signal: ac.signal });
			clearTimeout(t);
			if (r.ok && r.body) return r as Response & { body: ReadableStream<Uint8Array> };
			last = new Error(`HTTP ${r.status}`);
		} catch (e) {
			clearTimeout(t);
			last = ac.signal.aborted ? new Error(`no answer in ${timeoutMs / 1000}s`) : e;
		}
	}
	throw new Error(`${url}: ${(last as Error)?.message ?? last}`);
}

/** Drop cached packs of other image builds (call once the current ones are in). */
export async function pruneCache(index: PackIndex, packsUrl: string, cacheName = "aws-emulator-packs"): Promise<void> {
	if (typeof caches === "undefined") return;
	const cache = await caches.open(cacheName);
	const keep = new Set(index.tiers.map((t) => new URL(t.file, packsUrl).href));
	for (const k of await cache.keys()) if (!keep.has(k.url)) await cache.delete(k);
}

export async function openImage({ packsUrl, index, cacheName = "aws-emulator-packs", onProgress, log = console.warn }: OpenImageOptions): Promise<OpenedImage> {
	// Revalidated every time: it names this deploy's content-addressed files,
	// and a stale copy (Pages caches for 10 minutes) would name the last one's.
	const idx = index ?? ((await (await fetchRetry(packsUrl, 4, 30_000, { cache: "no-cache" })).json()) as PackIndex);
	if (idx.version !== 3) throw new Error(`packs.json version ${idx.version}: this page expects 3 (reload to get the current page)`);
	const chunkSize = idx.chunkSize;
	const base = new PartsImage(idx.image.parts.files.map((f) => new URL(f, packsUrl).href), idx.image.parts.partSize,
		idx.image.size, chunkSize, `aws-emulator-image ${idx.image.sha256}`, log);
	const disk = new BaseDisk(base);

	// A tier's chunks are pending from when its stream starts until their
	// bytes arrive (or it fails). Not earlier: a boot that happens to read a
	// warm chunk would otherwise wait for the whole boot pack and then some.
	const waiters = new Map<number, () => void>();
	const markPending = (t: PackTier) => {
		for (const c of t.chunks) {
			if (base.chunks.has(c) || base.pending.has(c) || waiters.has(c)) continue;
			base.packPending.set(c, new Promise<void>((res) => waiters.set(c, res)));
		}
	};
	const release = (c: number) => {
		const w = waiters.get(c);
		if (!w) return;
		waiters.delete(c);
		base.packPending.delete(c);
		w();
	};
	const lastChunk = Math.floor((idx.image.size - 1) / chunkSize);
	const lenOf = (c: number) => (c === lastChunk ? idx.image.size - c * chunkSize : chunkSize);

	const readTier = async (t: PackTier) => {
		markPending(t);
		let i = 0, loaded = 0, fromCache = false;
		const url = new URL(t.file, packsUrl).href;
		try {
			for (let attempt = 0; i < t.chunks.length; attempt++) {
				try {
					const st = await packStream(url, attempt ? null : cacheName, log);
					fromCache = st.fromCache;
					const reader = st.body.getReader();
					// A retry starts the file over: skip what earlier attempts delivered.
					let skip = loaded, fill = 0;
					let cur = new Uint8Array(chunkSize), want = lenOf(t.chunks[i]!);
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						let o = Math.min(skip, value.length);
						skip -= o;
						loaded += value.length - o;
						while (o < value.length && i < t.chunks.length) {
							const k = Math.min(want - fill, value.length - o);
							cur.set(value.subarray(o, o + k), fill);
							fill += k; o += k;
							if (fill === want) {
								const c = t.chunks[i]!;
								if (!base.chunks.has(c)) base.chunks.set(c, cur);   // full-size buffer: a short last chunk is zero-padded
								release(c);
								i++; fill = 0; cur = new Uint8Array(chunkSize);
								if (i < t.chunks.length) want = lenOf(t.chunks[i]!);
							}
						}
						onProgress?.({ tier: t.name, loaded, total: t.bytes, fromCache });
					}
					loaded -= fill;   // a partial chunk is fetched again
					if (i !== t.chunks.length) throw new Error(`ended early (${i} of ${t.chunks.length} chunks)`);
				} catch (e) {
					if (attempt >= 3) throw e;
					log(`${t.name} pack interrupted (${(e as Error).message}): resuming`);
				}
			}
		} catch (e) {
			log(`${t.name} pack failed, its chunks are read lazily: ${(e as Error).message}`);
		} finally {
			for (const c of t.chunks) release(c);
		}
	};

	// One after the other: the boot tier gets the whole connection first.
	const tiers: Record<string, Promise<void>> = {};
	let prev = Promise.resolve();
	if (idx.tiers[0]) markPending(idx.tiers[0]);   // before the kernel's first read
	for (const t of idx.tiers) {
		const p = prev.then(() => readTier(t));
		tiers[t.name] = p;
		prev = p;
	}
	return { disk, base, index: idx, tiers };
}
