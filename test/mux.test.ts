// bridge/mux.mjs: many streams over one byte stream, with per-stream flow
// control (a stalled reader must not hold up the others) and exact bytes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { Mux, type MuxStream } from "../bridge/mux.mjs";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function pair(onopen: (s: MuxStream) => void) {
	// Deliver in small, odd-sized slices to exercise frame reassembly.
	let a!: Mux, b!: Mux;
	const feed = (to: () => Mux) => (u8: Uint8Array) => { const c = u8.slice(); queueMicrotask(() => { for (let i = 0; i < c.length; i += 7777) to().input(c.subarray(i, i + 7777)); }); };
	a = new Mux({ odd: true, send: feed(() => b) });
	b = new Mux({ odd: false, send: feed(() => a), onopen, oncontrol: () => {} });
	return { a, b };
}

test("streams carry exact bytes both ways, concurrently", async () => {
	const { a } = pair((s) => { s.ondata = (u8) => s.write(u8); s.onend = () => s.close(); });   // echo
	const run = async (size: number, port: number) => {
		const s = a.open(port);
		const want = randomBytes(size);
		const got: Uint8Array[] = [];
		let n = 0;
		const done = new Promise<void>((res) => { s.ondata = (u8) => { got.push(u8); n += u8.length; if (n >= size) res(); }; });
		await s.write(new Uint8Array(want));
		await done;
		s.close();
		assert.equal(sha(Buffer.concat(got)), sha(want));
	};
	await Promise.all([run(3 << 20, 9297), run(1 << 20, 5432), run(17, 6379)]);
});

test("a stalled stream does not block the others", async () => {
	let release!: () => void;
	const stalled = new Promise<void>((r) => { release = r; });
	const { a } = pair((s) => {
		if (s.port === 1) s.ondata = () => stalled;           // never takes more until released
		else { s.ondata = (u8) => s.write(u8); }
	});
	const slow = a.open(1);
	const big = slow.write(new Uint8Array(2 << 20));          // more than one window: has to wait
	const fast = a.open(2);
	const echoed = new Promise<number>((res) => { fast.ondata = (u8) => res(u8.length); });
	await fast.write(new Uint8Array(100));
	assert.equal(await echoed, 100);
	let finished = false;
	void big.then(() => { finished = true; });
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(finished, false, "the big write waits for credit");
	release();
	await big;
});

test("control messages and stream ends", async () => {
	const seen: unknown[] = [];
	let ended = false;
	let a!: Mux;
	const b = new Mux({ odd: false, send: (u8) => queueMicrotask(() => a.input(u8.slice())), oncontrol: (m) => seen.push(m), onopen: (s) => { s.onend = () => { ended = true; }; } });
	a = new Mux({ odd: true, send: (u8) => queueMicrotask(() => b.input(u8.slice())) });
	a.control({ type: "hello", n: 1 });
	const s = a.open(80);
	s.close();
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(seen, [{ type: "hello", n: 1 }]);
	assert.ok(ended);
});
