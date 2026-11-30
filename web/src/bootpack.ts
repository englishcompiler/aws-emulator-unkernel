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
// openImage() opens the image with unkernel's HttpBase (lazy range reads for
// everything else) and marks every packed chunk as "on its way" in the
// HttpBase, so a guest read of one waits for its pack instead of making its
// own request. A pack that fails only leaves its chunks to lazy reads.

import { BaseDisk, HttpBase } from "unkernel";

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
	version: 2;
	/** The image the packs were recorded from: its file (named by content, relative to packs.json) and image.json's facts. */
	image: { file: string; size: number; sha256: string; emulator: string };
	/** HttpBase chunk size the indices are in. */
	chunkSize: number;
	tiers: PackTier[];
}

/** 32 KiB: the boot set is 42.8 MB at 32 KiB, 65 MB at 256 KiB (docs/boot-optimization.md). */
export const CHUNK_SIZE = 32 * 1024;

export interface PackProgress { tier: string; loaded: number; total: number; fromCache: boolean }

export interface OpenImageOptions {
	/** The image; default: the one packs.json names. */
	imageUrl?: string;
	/** packs.json's URL (tiers are relative to it); with `index`, or fetched. */
	packsUrl?: string;
	index?: PackIndex;
	/** Cache Storage bucket for the packs (repeat visits skip the download). null: no cache. */
	cacheName?: string | null;
	onProgress?: (p: PackProgress) => void;
	log?: (msg: string) => void;
}

export interface OpenedImage {
	disk: BaseDisk;
	base: HttpBase;
	index?: PackIndex;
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
	const r = await fetch(url);
	if (!r.ok || !r.body) throw new Error(`${url}: HTTP ${r.status}`);
	if (!cache) return { body: r.body, fromCache: false };
	const [a, b] = r.body.tee();
	void cache.put(url, new Response(b, { headers: { "content-type": "application/octet-stream" } }))
		.catch((e) => log(`pack not cached: ${(e as Error).message}`));
	return { body: a, fromCache: false };
}

/** Drop cached packs of other image builds (call once the current ones are in). */
export async function pruneCache(index: PackIndex, packsUrl: string, cacheName = "aws-emulator-packs"): Promise<void> {
	if (typeof caches === "undefined") return;
	const cache = await caches.open(cacheName);
	const keep = new Set(index.tiers.map((t) => new URL(t.file, packsUrl).href));
	for (const k of await cache.keys()) if (!keep.has(k.url)) await cache.delete(k);
}

export async function openImage({ imageUrl, packsUrl, index, cacheName = "aws-emulator-packs", onProgress, log = console.warn }: OpenImageOptions): Promise<OpenedImage> {
	const indexP = index ? Promise.resolve(index)
		: packsUrl ? fetch(packsUrl).then((r) => (r.ok ? (r.json() as Promise<PackIndex>) : undefined)).catch(() => undefined)
		: Promise.resolve(undefined);
	const idx = await indexP;
	const chunkSize = idx?.chunkSize ?? CHUNK_SIZE;
	const url = imageUrl ?? (idx && packsUrl ? new URL(idx.image.file, packsUrl).href : undefined);
	if (!url) throw new Error("no image: pass imageUrl, or a packs.json that names one");
	// No distro-header prefetch or background tier: the packs replace them.
	// Files are named by content, so a redeploy can't mix two builds' bytes:
	// no need for HttpBase's strict validator checks.
	const base = await HttpBase.open(url, { chunkSize, prefetch: false, background: false, log });
	const disk = new BaseDisk(base);
	if (!idx || !packsUrl) return { disk, base, tiers: {} };
	if (idx.version !== 2 || idx.image.size !== base.size) {
		log(`packs are for another image (${idx.image.size} bytes, this one ${base.size}): not used`);
		return { disk, base, tiers: {} };
	}

	// Every packed chunk is pending until its bytes arrive (or its pack fails).
	const waiters = new Map<number, () => void>();
	for (const t of idx.tiers) for (const c of t.chunks) {
		if (base.chunks.has(c) || waiters.has(c)) continue;
		base.pending.set(c, new Promise<void>((res) => waiters.set(c, res)));
	}
	const release = (c: number) => {
		const w = waiters.get(c);
		if (!w) return;
		waiters.delete(c);
		base.pending.delete(c);
		w();
	};
	const lastChunk = Math.floor((base.size - 1) / chunkSize);
	const lenOf = (c: number) => (c === lastChunk ? base.size - c * chunkSize : chunkSize);

	const readTier = async (t: PackTier) => {
		try {
			const { body, fromCache } = await packStream(new URL(t.file, packsUrl).href, cacheName, log);
			const reader = body.getReader();
			let i = 0, fill = 0, loaded = 0;
			let cur = new Uint8Array(chunkSize), want = t.chunks.length ? lenOf(t.chunks[0]!) : 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				loaded += value.length;
				let o = 0;
				while (o < value.length && i < t.chunks.length) {
					const k = Math.min(want - fill, value.length - o);
					cur.set(value.subarray(o, o + k), fill);
					fill += k; o += k;
					if (fill === want) {
						const c = t.chunks[i]!;
						if (!base.chunks.has(c)) base.chunks.set(c, cur);   // full-size buffer: a short last chunk is zero-padded, as HttpBase does
						release(c);
						i++; fill = 0; cur = new Uint8Array(chunkSize);
						if (i < t.chunks.length) want = lenOf(t.chunks[i]!);
					}
				}
				onProgress?.({ tier: t.name, loaded, total: t.bytes, fromCache });
			}
			if (i !== t.chunks.length) throw new Error(`ended early (${i} of ${t.chunks.length} chunks)`);
		} catch (e) {
			log(`${t.name} pack failed, its chunks are read lazily: ${(e as Error).message}`);
		} finally {
			for (const c of t.chunks) release(c);
		}
	};

	// One after the other: the boot tier gets the whole connection first.
	const tiers: Record<string, Promise<void>> = {};
	let prev = Promise.resolve();
	for (const t of idx.tiers) {
		const p = prev.then(() => readTier(t));
		tiers[t.name] = p;
		prev = p;
	}
	return { disk, base, index: idx, tiers };
}
