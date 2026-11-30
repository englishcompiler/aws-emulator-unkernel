// Quick start: after the first boot in this browser, keep a snapshot of the
// machine with the emulator running (gzipped, in Cache Storage). Later
// visits restore it instead of booting: no service registration (about 5 s
// of the emulator's CPU), and the emulator's state comes back as saved.
//
// The snapshot is made here, so its TLS key and credentials are this
// browser's own (a snapshot shipped with the site would give every visitor
// the same ones). It is tied to the kernel build and the image: a restore
// that refuses it drops it and boots fresh.

import { encodeSnapshot, decodeSnapshot, type KernelSnapshot } from "unkernel";

const CACHE = "unaws-quickstart";

export interface QuickstartMeta {
	/** The image it was saved with (packs.json image.file). */
	image: string;
	version: string;
	caPem: string;
	savedAt: string;
	bytes: number;
}

interface Snapshotter { snapshot(opts?: { stop?: boolean; dropCaches?: boolean }): Promise<KernelSnapshot> }

const key = (image: string, what: "snap" | "meta") => new URL(`./quickstart/${image}.${what}`, location.href).href;

async function gzip(bytes: Uint8Array): Promise<Blob> {
	return new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
}

/** Save the running machine (it keeps running) for the next visit. */
export async function saveQuickstart(vm: Snapshotter, meta: Omit<QuickstartMeta, "savedAt" | "bytes">): Promise<QuickstartMeta> {
	// Clean file cache only: the image's pages are re-read from memory or the packs after a restore.
	const snap = await vm.snapshot({ dropCaches: true });
	const enc = encodeSnapshot(snap);
	const gz = await gzip(enc);
	const full: QuickstartMeta = { ...meta, savedAt: new Date().toISOString(), bytes: gz.size };
	const cache = await caches.open(CACHE);
	await cache.put(key(meta.image, "snap"), new Response(gz));
	await cache.put(key(meta.image, "meta"), Response.json(full));
	// Snapshots of other images are of no use any more (each tab role keeps its own: "<image>-db").
	for (const k of await cache.keys()) if (!k.url.includes(`/quickstart/${meta.image.split("-")[0]}`)) await cache.delete(k);
	return full;
}

export async function loadQuickstart(image: string): Promise<{ snapshot: KernelSnapshot; meta: QuickstartMeta } | null> {
	if (typeof caches === "undefined") return null;
	try {
		const cache = await caches.open(CACHE);
		const [m, s] = await Promise.all([cache.match(key(image, "meta")), cache.match(key(image, "snap"))]);
		if (!m || !s?.body) return null;
		const meta = (await m.json()) as QuickstartMeta;
		const bytes = new Uint8Array(await new Response(s.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
		return { snapshot: decodeSnapshot(bytes), meta };
	} catch {
		return null;
	}
}

export async function dropQuickstart(): Promise<void> {
	if (typeof caches !== "undefined") await caches.delete(CACHE);
}
