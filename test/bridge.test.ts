// The unaws helper against a fake page (Node's WebSocket): pairing, the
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
	const p = spawn(process.execPath, ["bridge/unaws-helper.mjs", "--port", String(APP), "--ws-port", String(WS), "--origin", ORIGIN, "--no-open", "--dir", dir], { stdio: ["ignore", "ignore", "pipe"] });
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
		// Routes: the API, a database at a free port, and a databases tab's API.
		const DB = APP + 2000, DBAPI = APP + 2001;
		const opens: number[] = [];
		let listening: Record<string, number> = {};
		control.send(JSON.stringify({ type: "hello", version: "test", cas: ["-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----", "-----BEGIN CERTIFICATE-----\ny\n-----END CERTIFICATE-----"], region: "us-east-1",
			apis: [{ port: 9297, services: null }, { port: DBAPI, services: ["rds", "elasticache"], caPem: "-----BEGIN CERTIFICATE-----\ny\n-----END CERTIFICATE-----" }],
			routes: [{ port: 9297, label: "AWS API" }, { port: DB, label: "PostgreSQL app-db" }, { port: DBAPI, label: "AWS API (databases tab)" }] }));
		control.onmessage = (e) => {
			const m = JSON.parse(String(e.data));
			if (m.type === "listening") listening = m.ports;
			if (m.type !== "open") return;
			opens.push(m.port);
			const c = ws(`/conn?token=${b.token}&id=${m.id}`);
			c.binaryType = "arraybuffer";
			c.onmessage = (ev) => c.send(ev.data as ArrayBuffer);
		};
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(listening["9297"], APP);
		assert.equal(listening[String(DB)], DB, "a database gets the same port number when it is free");
		const env1 = readFileSync(join(dir, ".env"), "utf8");
		assert.match(env1, new RegExp(`AWS_ENDPOINT_URL_RDS=http://127.0.0.1:${DBAPI}`), "the databases tab's API is plain HTTP on loopback (the helper does its TLS)");
		assert.match(env1, new RegExp(`AWS_ENDPOINT_URL_ELASTICACHE=http://127.0.0.1:${DBAPI}`));
		assert.equal(readFileSync(join(dir, "ca.pem"), "utf8").match(/BEGIN CERTIFICATE/g)?.length, 1, "ca.pem holds only the main emulator's certificate");
		// A connection to the database port is announced with that port.
		await new Promise<void>((res, rej) => { const s = connect(DB, "127.0.0.1"); s.on("data", () => { s.destroy(); res(); }); s.on("error", rej); s.write("ping"); });
		assert.ok(opens.includes(DB));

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
