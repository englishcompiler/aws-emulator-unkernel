#!/usr/bin/env node
// aws-emulator-bridge: lets programs on this computer reach the AWS Emulator
// that runs in your browser tab (on unkernel, Linux in WebAssembly).
//
// A web page cannot accept connections, so this small helper does it for
// the page: it listens on 127.0.0.1:9297 for your apps (AWS SDKs, CLI), and
// on 127.0.0.1:9298 for the page, which connects to it with WebSockets.
// Each app connection is carried, byte for byte, over its own WebSocket to
// the page and from there into the emulator (TLS stays end to end: the
// helper never sees inside it). Nothing leaves this computer.
//
// Pairing: the helper makes a random token and opens the page with it in
// the URL fragment (never sent to any server). The page must present it,
// and come from an allowed Origin.
//
// No dependencies; Node 20 or later.

import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const VERSION = "0.1.0";
const DEFAULT_PAGE = "https://englishcompiler.github.io/aws-emulator-unkernel/";
const HELP = `aws-emulator-bridge ${VERSION}: reach the AWS Emulator in your browser from this computer

Usage: npx github:englishcompiler/aws-emulator-unkernel [options]

  --port N         where your apps connect (default 9297: https://127.0.0.1:9297)
  --ws-port N      where the page connects (default 9298)
  --page URL       the emulator page (default ${DEFAULT_PAGE})
  --origin ORIGIN  also accept the page from this origin (repeatable)
  --dir DIR        where to write ca.pem and env files (default ~/.aws/emulator-unkernel)
  --no-open        print the page link instead of opening the browser
  -h, --help       this help

Then, in the shell that runs your app:  source ~/.aws/emulator-unkernel/env.sh
`;

// ---------------------------------------------------------------- options
const args = process.argv.slice(2);
const opts = { port: 9297, wsPort: 9298, page: DEFAULT_PAGE, origins: [], dir: join(homedir(), ".aws", "emulator-unkernel"), open: true };
for (let i = 0; i < args.length; i++) {
	const a = args[i], next = () => { const v = args[++i]; if (v === undefined) die(`${a} needs a value`); return v; };
	if (a === "-h" || a === "--help") { process.stdout.write(HELP); process.exit(0); }
	else if (a === "--port") opts.port = Number(next());
	else if (a === "--ws-port") opts.wsPort = Number(next());
	else if (a === "--page") opts.page = next();
	else if (a === "--origin") opts.origins.push(next());
	else if (a === "--dir") opts.dir = next();
	else if (a === "--no-open") opts.open = false;
	else if (a === "-v" || a === "--version") { console.log(VERSION); process.exit(0); }
	else die(`unknown option ${a}\n\n${HELP}`);
}
function die(msg) { process.stderr.write(`aws-emulator-bridge: ${msg}\n`); process.exit(2); }

const allowedOrigins = new Set([
	new URL(opts.page).origin,
	"http://localhost:5173", "http://127.0.0.1:5173",   // the page's dev server (npm run dev)
	...opts.origins,
]);
const token = randomBytes(24).toString("base64url");
const tokenOk = (t) => typeof t === "string" && t.length === token.length && timingSafeEqual(Buffer.from(t), Buffer.from(token));
const log = (m) => process.stderr.write(`[bridge] ${m}\n`);

// ---------------------------------------------------------------- WebSocket (RFC 6455, server side)
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class Ws extends EventEmitter {
	constructor(socket, head) {
		super();
		this.socket = socket;
		this.buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
		this.frags = [];
		this.closed = false;
		socket.setNoDelay(true);
		socket.on("data", (d) => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this.#parse(); });
		socket.on("drain", () => this.emit("drain"));
		socket.on("close", () => this.#gone());
		socket.on("error", () => this.#gone());
		if (this.buf.length) queueMicrotask(() => this.#parse());
	}
	#gone() { if (this.closed) return; this.closed = true; this.emit("close"); }
	#parse() {
		for (;;) {
			const b = this.buf;
			if (b.length < 2) return;
			const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
			let len = b[1] & 0x7f, off = 2;
			if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
			else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
			if (!masked) return this.fail(1002);   // clients must mask
			if (len > 64 * 1024 * 1024) return this.fail(1009);
			if (b.length < off + 4 + len) return;
			const mask = b.subarray(off, off + 4);
			const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
			for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
			this.buf = b.subarray(off + 4 + len);
			if (op === 0x8) { this.#frame(0x8, payload.subarray(0, 2)); this.socket.end(); return this.#gone(); }
			if (op === 0x9) { this.#frame(0xa, payload); continue; }
			if (op === 0xa) continue;
			if (op === 0x1 || op === 0x2) this.frags = [{ op, data: payload }];
			else if (op === 0x0 && this.frags.length) this.frags.push({ op, data: payload });
			else return this.fail(1002);
			if (fin) {
				const first = this.frags[0];
				const data = this.frags.length === 1 ? first.data : Buffer.concat(this.frags.map((f) => f.data));
				this.frags = [];
				this.emit("message", data, first.op === 0x1);
			}
		}
	}
	#frame(op, data) {
		if (this.socket.destroyed) return false;
		const n = data.length;
		const head = n < 126 ? Buffer.from([0x80 | op, n])
			: n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
			: Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const h = Buffer.alloc(8); h.writeBigUInt64BE(BigInt(n)); return h; })()]);
		this.socket.write(head);
		return this.socket.write(data);
	}
	send(data) { return typeof data === "string" ? this.#frame(0x1, Buffer.from(data)) : this.#frame(0x2, data); }
	ping() { this.#frame(0x9, Buffer.alloc(0)); }
	close(code = 1000) {
		if (this.closed) return;
		const b = Buffer.alloc(2); b.writeUInt16BE(code);
		this.#frame(0x8, b);
		this.socket.end();
		this.#gone();
	}
	fail(code) { this.close(code); }
	pause() { this.socket.pause(); }
	resume() { this.socket.resume(); }
}

function upgrade(req, socket, head) {
	const key = req.headers["sec-websocket-key"];
	if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return null; }
	const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	return new Ws(socket, head);
}

// ---------------------------------------------------------------- the page side
let control = null;          // the page's control channel (one page at a time)
let page = null;             // what the page told us (hello)
let nextId = 1;
const waiting = new Map();   // conn id -> (ws) => void, until the page opens that conn
const pageWaiters = [];      // app connections that arrived before any page

function setControl(ws) {
	if (control) { log("another page connected: it replaces the previous one"); control.close(4000); }
	control = ws;
	const ping = setInterval(() => ws.ping(), 20_000);
	ws.on("message", (data, text) => {
		if (!text) return;
		let m; try { m = JSON.parse(String(data)); } catch { return; }
		if (m.type === "hello") onHello(m);
		else if (m.type === "log") log(`page: ${String(m.message).slice(0, 500)}`);
	});
	ws.on("close", () => {
		clearInterval(ping);
		if (control === ws) { control = null; page = null; log("page disconnected: waiting for it to come back"); }
	});
}

function onHello(m) {
	page = m;
	mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
	const ca = join(opts.dir, "ca.pem");
	writeFileSync(ca, String(m.caPem ?? ""), { mode: 0o644 });
	const endpoint = `https://127.0.0.1:${opts.port}`;
	const keyId = m.credentials?.accessKeyId || "test", secret = m.credentials?.secretAccessKey || "test";
	const region = m.region || "us-east-1";
	const env = {
		AWS_ENDPOINT_URL: endpoint,
		AWS_CA_BUNDLE: ca,                 // AWS CLI, boto3, Go v2
		NODE_EXTRA_CA_CERTS: ca,           // JavaScript SDK v3 (Node)
		AWS_ACCESS_KEY_ID: keyId,
		AWS_SECRET_ACCESS_KEY: secret,
		AWS_REGION: region,
		AWS_DEFAULT_REGION: region,
		AWS_EC2_METADATA_DISABLED: "true",
		AWS_DISABLE_HOST_PREFIX_INJECTION: "true",
	};
	const sh = ["# Generated by aws-emulator-bridge: source it in the shell that runs your app.",
		"unset AWS_SESSION_TOKEN AWS_PROFILE",
		...Object.entries(env).map(([k, v]) => `export ${k}='${v}'`)].join("\n") + "\n";
	writeFileSync(join(opts.dir, "env.sh"), sh);
	writeFileSync(join(opts.dir, "env.ps1"), Object.entries(env).map(([k, v]) => `$env:${k} = '${v}'`).join("\r\n") + "\r\n");
	writeFileSync(join(opts.dir, ".env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
	try { chmodSync(join(opts.dir, "env.sh"), 0o600); } catch {}
	log(`page connected: AWS Emulator ${m.version ?? "?"} (auth ${m.credentials ? "on" : "off"})`);
	log(`endpoint ${endpoint}; certificate ${ca}`);
	log(`in your app's shell:  source ${join(opts.dir, "env.sh")}`);
	for (const w of pageWaiters.splice(0)) w();
}

// ---------------------------------------------------------------- servers
const http = createHttpServer((req, res) => {
	res.writeHead(200, { "content-type": "text/plain" });
	res.end(`aws-emulator-bridge ${VERSION}: ${page ? `paired with the page (AWS Emulator ${page.version})` : "waiting for the page"}\n`);
});
http.on("upgrade", (req, socket, head) => {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const origin = req.headers.origin;
	if (!origin || !allowedOrigins.has(origin)) { log(`refused a page from origin ${origin ?? "(none)"}`); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
	if (!tokenOk(url.searchParams.get("token"))) { log("refused a page with a wrong token (open the link this helper printed)"); socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
	const ws = upgrade(req, socket, head);
	if (!ws) return;
	if (url.pathname === "/control") setControl(ws);
	else if (url.pathname === "/conn") {
		const id = Number(url.searchParams.get("id"));
		const w = waiting.get(id);
		if (!w) { ws.close(4004); return; }
		waiting.delete(id);
		w(ws);
	} else ws.close(4004);
});

const tcp = createTcpServer((app) => {
	app.pause();
	app.setNoDelay(true);
	app.on("error", () => {});
	const go = () => {
		if (!control || !page) return void app.destroy();
		const id = nextId++;
		const timer = setTimeout(() => { waiting.delete(id); app.destroy(); log(`connection ${id}: the page did not take it`); }, 15_000);
		waiting.set(id, (ws) => {
			clearTimeout(timer);
			pipe(app, ws);
		});
		control.send(JSON.stringify({ type: "open", id }));
	};
	if (control && page) return go();
	log("an app connected before the page is ready: holding it for up to 60 s");
	const t = setTimeout(() => app.destroy(), 60_000);
	pageWaiters.push(() => { clearTimeout(t); go(); });
});

function pipe(app, ws) {
	app.on("data", (d) => { if (!ws.send(d)) app.pause(); });
	ws.on("drain", () => app.resume());
	ws.on("message", (d) => { if (!app.write(d)) ws.pause(); });
	app.on("drain", () => ws.resume());
	app.on("end", () => ws.close(1000));
	app.on("close", () => ws.close(1000));
	ws.on("close", () => app.end());
	app.resume();
}

const listen = (srv, port, what) => new Promise((res) => {
	srv.once("error", (e) => die(`cannot listen on 127.0.0.1:${port} (${what}): ${e.code === "EADDRINUSE" ? "in use; pick another with --port/--ws-port" : e.message}`));
	srv.listen(port, "127.0.0.1", res);
});
await listen(tcp, opts.port, "--port");
await listen(http, opts.wsPort, "--ws-port");

const link = `${opts.page}#bridge=${opts.wsPort}&token=${token}`;
log(`apps connect to https://127.0.0.1:${opts.port}; the page connects to 127.0.0.1:${opts.wsPort}`);
log(`open this link to start the emulator in your browser:\n\n  ${link}\n`);
if (opts.open) {
	const [cmd, a] = platform() === "darwin" ? ["open", [link]] : platform() === "win32" ? ["cmd", ["/c", "start", "", link]] : ["xdg-open", [link]];
	try { spawn(cmd, a, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch {}
}
process.on("SIGINT", () => { log("bye"); process.exit(0); });
