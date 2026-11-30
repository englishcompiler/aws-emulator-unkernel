// The bridge helper against a fake page (Node's WebSocket): pairing, the
// Origin and token checks, and byte-exact relaying of a large payload both
// ways (the fake page echoes what the "emulator" receives).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";

const APP = 19297 + Math.floor(Math.random() * 500), WS = APP + 1000;
const ORIGIN = "http://page.test";
const dir = mkdtempSync(join(tmpdir(), "bridge-test-"));

function startBridge(): Promise<{ token: string; stop(): void }> {
	const p = spawn(process.execPath, ["bridge/aws-emulator-bridge.mjs", "--port", String(APP), "--ws-port", String(WS), "--origin", ORIGIN, "--no-open", "--dir", dir], { stdio: ["ignore", "ignore", "pipe"] });
	let err = "";
	return new Promise((res, rej) => {
		p.stderr.on("data", (d) => {
			err += d;
			const m = /token=([\w-]+)/.exec(err);
			if (m) res({ token: m[1]!, stop: () => p.kill() });
		});
		p.on("exit", (c) => rej(new Error(`bridge exited ${c}: ${err}`)));
	});
}

const ws = (path: string, origin = ORIGIN) =>
	// Node's WebSocket (undici) takes headers in its init: a browser sends Origin by itself.
	new WebSocket(`ws://127.0.0.1:${WS}${path}`, { headers: { origin } } as unknown as string[]);

const opened = (w: WebSocket) => new Promise<void>((res, rej) => { w.onopen = () => res(); w.onerror = () => rej(new Error("websocket refused")); });

test("bridge relays app connections to the page, byte for byte", async () => {
	const b = await startBridge();
	try {
		// Wrong token and wrong origin are refused.
		await assert.rejects(opened(ws(`/control?token=nope`)));
		await assert.rejects(opened(ws(`/control?token=${b.token}`, "https://evil.test")));

		// The fake page: pairs, then echoes every byte of each connection back.
		const control = ws(`/control?token=${b.token}`);
		await opened(control);
		control.send(JSON.stringify({ type: "hello", version: "test", caPem: "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n", region: "us-east-1" }));
		control.onmessage = (e) => {
			const m = JSON.parse(String(e.data));
			if (m.type !== "open") return;
			const c = ws(`/conn?token=${b.token}&id=${m.id}`);
			c.binaryType = "arraybuffer";
			c.onmessage = (ev) => c.send(ev.data as ArrayBuffer);
		};
		await new Promise((r) => setTimeout(r, 200));

		// The env files are written on hello.
		const env = readFileSync(join(dir, ".env"), "utf8");
		assert.match(env, new RegExp(`AWS_ENDPOINT_URL=https://127.0.0.1:${APP}`));
		assert.match(readFileSync(join(dir, "ca.pem"), "utf8"), /BEGIN CERTIFICATE/);

		// An app sends 6 MB (64-bit WebSocket frame lengths, backpressure) and reads it back.
		const payload = randomBytes(6 * 1024 * 1024);
		const got = await new Promise<Buffer>((res, rej) => {
			const s = connect(APP, "127.0.0.1");
			const parts: Buffer[] = [];
			let n = 0;
			s.on("data", (d) => { parts.push(d); n += d.length; if (n >= payload.length) { s.destroy(); res(Buffer.concat(parts)); } });
			s.on("error", rej);
			s.write(payload);
		});
		assert.equal(got.length, payload.length);
		assert.equal(createHash("sha256").update(got).digest("hex"), createHash("sha256").update(payload).digest("hex"));
		control.close();
	} finally {
		b.stop();
	}
});
