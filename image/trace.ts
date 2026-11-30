// Record which chunks of emulator.erofs the emulator reads and write the
// packs (web/src/bootpack.ts): packs.json, boot.pack and warm.pack next to
// the image.
//
//   node image/trace.ts dist/image
//
// boot: the page's boot (unkernel's base system, the image as the first
//       disk, the emulator started and taking a TLS connection);
// warm: then the AWS CLI calls of test/smoke.ts (S3, DynamoDB, SQS, SNS,
//       STS, IAM, Secrets Manager, SSM, KMS, Logs, EventBridge, Lambda).
// Needs the AWS CLI on PATH for the warm tier (skipped without it).

import { readFileSync, openSync, readSync, writeFileSync, fstatSync, mkdtempSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createKernel, BaseDisk, type DiskBase } from "unkernel/node";
import { startEmulator, EMULATOR_PORT } from "../web/src/emulator.ts";
import { CHUNK_SIZE, type PackIndex, type PackTier } from "../web/src/bootpack.ts";
import { tlsRequest } from "../test/guest-tls.ts";
import { forward } from "../test/forward.ts";
import { runCalls } from "../test/smoke.ts";

const dir = process.argv[2] ?? "dist/image";
const imagePath = join(dir, "emulator.erofs");
// Files are published under content-addressed names: emulator-<sha>.pNNN, <tier>-<sha>.pack.
for (const f of readdirSync(dir)) if (/^(emulator|boot|warm)-[0-9a-f]{12}\.(erofs|pack|p\d{3})$/.test(f)) unlinkSync(join(dir, f));
// (packs are named by their own content hash, parts by the image's)
const image = JSON.parse(readFileSync(join(dir, "image.json"), "utf8")) as { size: number; sha256: string; emulator: string };
const tag = image.sha256.slice(0, 12);
const PART_SIZE = 16 * 1024 * 1024;
const log = (l: string) => console.error(`[trace] ${l}`);

/** A file-backed DiskBase that records the chunks it is asked for, in first-read order. */
class RecordingBase implements DiskBase {
	size: number; identity: string; fd: number;
	order: number[] = []; seen = new Set<number>();
	constructor(path: string) {
		this.fd = openSync(path, "r");
		this.size = fstatSync(this.fd).size;
		this.identity = `trace ${path} ${this.size}`;
	}
	read(off: number, len: number): Uint8Array {
		for (let c = Math.floor(off / CHUNK_SIZE); c <= Math.floor((off + len - 1) / CHUNK_SIZE); c++)
			if (!this.seen.has(c)) { this.seen.add(c); this.order.push(c); }
		const buf = new Uint8Array(len);
		readSync(this.fd, buf, 0, len, off);
		return buf;
	}
}

const writeTier = (name: string, chunks: number[]): PackTier => {
	const parts = chunks.map((c) => {
		const len = Math.min(CHUNK_SIZE, base.size - c * CHUNK_SIZE);
		const b = Buffer.alloc(len);
		readSync(base.fd, b, 0, len, c * CHUNK_SIZE);
		return b;
	});
	const buf = Buffer.concat(parts);
	// Named by the pack's own content: each trace records a slightly different
	// set and order of chunks, and a browser's cached pack must never be
	// applied with another build's chunk list.
	const file = `${name}-${createHash("sha256").update(buf).update(JSON.stringify(chunks)).digest("hex").slice(0, 12)}.pack`;
	writeFileSync(join(dir, file), buf);
	log(`${file}: ${chunks.length} chunks, ${(buf.length / 1e6).toFixed(1)} MB`);
	return { name, file, chunks, bytes: buf.length };
};

const t0 = performance.now();
const base = new RecordingBase(imagePath);
const vm = await createKernel({ memoryMiB: 1024, disks: [new BaseDisk(base)] });
const started = await startEmulator(vm, { log });
const health = await tlsRequest(vm, EMULATOR_PORT, "GET /__admin/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
if (!/^HTTP\/1\.1 200/.test(health)) throw new Error(`health check failed: ${health.slice(0, 200)}`);
const boot = [...base.order];
log(`boot: ${boot.length} chunks in ${((performance.now() - t0) / 1000).toFixed(1)}s (emulator ${started.version} ready in ${(started.readyMs / 1000).toFixed(1)}s)`);

let warm: number[] = [];
let hasCli = true;
try { execFileSync("aws", ["--version"], { stdio: "ignore" }); } catch (e) { hasCli = false; log(`aws --version: ${(e as Error).message}`); }
if (hasCli) {
	const fwd = await forward(vm, EMULATOR_PORT);
	const caFile = join(mkdtempSync(join(tmpdir(), "awsemu-ca-")), "ca.pem");
	writeFileSync(caFile, started.caPem);
	const results = await runCalls({ endpoint: `https://127.0.0.1:${fwd.port}`, caFile }, log);
	await fwd.close();
	const failed = results.filter((r) => !r.ok);
	if (failed.length) log(`${failed.length} warm-up call(s) failed: ${failed.map((f) => f.name).join(", ")}`);
	// A new emulator release that breaks the basics should not be published.
	if (failed.length > results.length / 5) { log("too many failures: not writing packs"); process.exit(1); }
	warm = base.order.slice(boot.length);
} else {
	log("no AWS CLI on PATH: no warm tier");
	if (process.env.REQUIRE_WARM) process.exit(1);
}

const tiers = [writeTier("boot", boot)];
if (warm.length) tiers.push(writeTier("warm", warm));
// The image is published in parts (web/src/partsimage.ts says why).
const files: string[] = [];
for (let off = 0, n = 0; off < base.size; off += PART_SIZE, n++) {
	const len = Math.min(PART_SIZE, base.size - off);
	const b = Buffer.alloc(len);
	readSync(base.fd, b, 0, len, off);
	const f = `emulator-${tag}.p${String(n).padStart(3, "0")}`;
	writeFileSync(join(dir, f), b);
	files.push(f);
}
const index: PackIndex = { version: 3, image: { parts: { partSize: PART_SIZE, files }, size: image.size, sha256: image.sha256, emulator: image.emulator }, chunkSize: CHUNK_SIZE, tiers };
writeFileSync(join(dir, "packs.json"), JSON.stringify(index));
log(`wrote packs.json and ${files.length} image parts of ${PART_SIZE / 1048576} MiB`);
process.exit(0);
