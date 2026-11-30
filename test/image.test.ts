// Boot the emulator the way the page does (openImage: part files over HTTP,
// packs streamed) against a flaky server: every other request for an image part
// or pack answers 503. The boot must still reach a healthy emulator. Needs dist/image (npm run image &&
// npm run trace); skipped without it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync, createReadStream } from "node:fs";
import { join, basename } from "node:path";
import { createKernel } from "unkernel/node";
import { openImage } from "../web/src/bootpack.ts";
import { startEmulator, EMULATOR_PORT } from "../web/src/emulator.ts";
import { tlsRequest } from "./guest-tls.ts";

const dir = "dist/image";
const ready = existsSync(join(dir, "packs.json"));

test("the page's boot path survives a flaky CDN", { skip: !ready && "no dist/image/packs.json", timeout: 300_000 }, async () => {
	let served = 0, failed = 0, rangeRequests = 0;
	const server = createServer((req, res) => {
		const file = join(dir, basename(decodeURIComponent(new URL(req.url!, "http://x").pathname)));
		if (!existsSync(file)) { res.writeHead(404).end(); return; }
		served++;
		// Every other request fails, the way a cold CDN edge does.
		if (served % 2 === 0 && !file.endsWith(".json")) { failed++; res.writeHead(503).end(); return; }
		const size = statSync(file).size;
		const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? "");
		if (m) {
			rangeRequests++;
			const s = Number(m[1]), e = Math.min(Number(m[2]), size - 1);
			res.writeHead(206, { "content-range": `bytes ${s}-${e}/${size}`, "content-length": e - s + 1 });
			createReadStream(file, { start: s, end: e }).pipe(res);
		} else {
			res.writeHead(200, { "content-length": size });
			createReadStream(file).pipe(res);
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		const logs: string[] = [];
		const opened = await openImage({ packsUrl: `http://127.0.0.1:${port}/packs.json`, cacheName: null, log: (m) => logs.push(m) });
		const vm = await createKernel({ memoryMiB: 1024, disks: [opened.disk] });
		const started = await startEmulator(vm, {});
		const health = await tlsRequest(vm, EMULATOR_PORT, "GET /__admin/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
		assert.match(health, /^HTTP\/1\.1 200/);
		await Promise.all(Object.values(opened.tiers));
		console.log(`emulator ${started.version} ready in ${(started.readyMs / 1000).toFixed(1)}s; ${served} requests (${failed} answered 503, ${rangeRequests} ranges), reader retries ${opened.base.stats.retries}, failures ${opened.base.stats.failures}`);
		assert.equal(opened.base.stats.failures, 0);
		assert.ok(failed > 0, "the server should have failed some requests");
		await vm.stop?.();
	} finally {
		server.close();
	}
	// unkernel keeps the event loop alive after the machine stops.
	setImmediate(() => process.exit(process.exitCode ?? 0));
});

test("packs.json and the parts agree with image.json", { skip: !ready && "no dist/image/packs.json" }, () => {
	const idx = JSON.parse(readFileSync(join(dir, "packs.json"), "utf8"));
	const img = JSON.parse(readFileSync(join(dir, "image.json"), "utf8"));
	assert.equal(idx.version, 3);
	assert.equal(idx.image.sha256, img.sha256);
	const total = idx.image.parts.files.reduce((n: number, f: string) => n + statSync(join(dir, f)).size, 0);
	assert.equal(total, img.size);
	for (const t of idx.tiers) assert.equal(statSync(join(dir, t.file)).size, t.bytes);
});
