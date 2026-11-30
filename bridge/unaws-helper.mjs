#!/usr/bin/env node
// unaws helper: lets programs reach unaws (the real AWS Emulator running in
// a browser tab, on unkernel: Linux in WebAssembly).
//
// A web page cannot accept connections, so this helper does it for the page.
// It opens, on 127.0.0.1, every port the page asks for (its route table):
// the AWS API (9297), each RDS / ElastiCache database the emulator starts,
// and the API of a separate databases tab. Each app connection is carried,
// byte for byte, to the page and from there into the emulator (TLS stays end
// to end: the helper never sees inside it).
//
// Two ways to reach the page, both over a single port:
//   - on this computer: the page connects to 127.0.0.1:9298 (WebSockets).
//     Pairing: a random token in the URL fragment (never sent to a server),
//     and the page must come from an allowed Origin.
//   - from anywhere, with --tailcat ADDR: one tailcat connection to the tab
//     (port 9299) carries every app connection (bridge/mux.mjs). Needs the
//     tailcat CLI (https://github.com/tailscale/tailcat).
//
// A databases tab has its own emulator, whose certificate has the same name as
// the main one's ("rcgen self signed cert"), so one CA bundle can't hold both
// for OpenSSL. Its API is therefore offered to apps as plain HTTP on
// 127.0.0.1, and this helper speaks TLS to it, checking that tab's own
// certificate.
//
// No dependencies; Node 22.6 or later.

import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { connect as tlsConnect } from "node:tls";
import { duplexPair } from "node:stream";
import { Mux } from "./mux.mjs";

const VERSION = "0.2.0";
const DEFAULT_PAGE = "https://englishcompiler.github.io/unaws/";
const MUX_PORT = 9299;
const HELP = `unaws helper ${VERSION}: reach unaws (AWS in your browser tab) from your apps

Usage: npx github:englishcompiler/unaws [options]

  --port N          where your apps reach the AWS API (default 9297: https://127.0.0.1:9297)
  --ws-port N       where the page connects (default 9298)
  --page URL        the unaws page (default ${DEFAULT_PAGE})
  --origin ORIGIN   also accept the page from this origin (repeatable)
  --tailcat ADDR    reach a unaws tab anywhere through its tailcat address
                    (shown in the tab), instead of a tab on this computer
  --tailcat-bin P   the tailcat CLI to use (default: tailcat on PATH)
  --dir DIR         where to write ca.pem and env files (default ~/.aws/unaws)
  --no-open         print the page link instead of opening the browser
  -h, --help        this help

Databases (RDS, ElastiCache) appear on 127.0.0.1 at the port their Endpoint says.
Node 22.6 or later.
Then, in the shell that runs your app:  source ~/.aws/unaws/env.sh
`;

// ---------------------------------------------------------------- options
const args = process.argv.slice(2);
const opts = { port: 9297, wsPort: 9298, page: DEFAULT_PAGE, origins: [], dir: join(homedir(), ".aws", "unaws"), open: true, tailcat: "", tailcatBin: "tailcat" };
for (let i = 0; i < args.length; i++) {
	const a = args[i], next = () => { const v = args[++i]; if (v === undefined) die(`${a} needs a value`); return v; };
	if (a === "-h" || a === "--help") { process.stdout.write(HELP); process.exit(0); }
	else if (a === "--port") opts.port = Number(next());
	else if (a === "--ws-port") opts.wsPort = Number(next());
	else if (a === "--page") opts.page = next();
	else if (a === "--origin") opts.origins.push(next());
	else if (a === "--dir") opts.dir = next();
	else if (a === "--tailcat") opts.tailcat = next();
	else if (a === "--tailcat-bin") opts.tailcatBin = next();
	else if (a === "--no-open") opts.open = false;
	else if (a === "-v" || a === "--version") { console.log(VERSION); process.exit(0); }
	else die(`unknown option ${a}\n\n${HELP}`);
}
function die(msg) { process.stderr.write(`unaws helper: ${msg}\n`); process.exit(2); }

const allowedOrigins = new Set([
	new URL(opts.page).origin,
	"http://localhost:5173", "http://127.0.0.1:5173",   // the page's dev server (npm run dev)
	...opts.origins,
]);
const token = randomBytes(24).toString("base64url");
const tokenOk = (t) => typeof t === "string" && t.length === token.length && timingSafeEqual(Buffer.from(t), Buffer.from(token));
const log = (m) => process.stderr.write(`[unaws] ${m}\n`);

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

// ---------------------------------------------------------------- routes: one local port per page route
// The page says which ports it serves (hello.routes); each gets a listener on
// 127.0.0.1 at the same number when free (so an RDS Endpoint's port works
// as is), else any free port (reported back to the page and in the log).
let page = null;             // the page's last hello
let link = null;             // how to reach the page: { open(port, app) }, set by a transport
const listeners = new Map(); // route port -> { server, actual, label }
const pageWaiters = [];      // app connections that arrived before any page

function listenOn(port) {
	return new Promise((resolve) => {
		const server = createTcpServer((app) => onApp(port, app));
		server.once("error", () => {
			const any = createTcpServer((app) => onApp(port, app));
			any.once("error", () => resolve(null));
			any.listen(0, "127.0.0.1", () => resolve({ server: any, actual: any.address().port }));
		});
		server.listen(port === 9297 ? opts.port : port, "127.0.0.1", () => resolve({ server, actual: server.address().port }));
	});
}

async function applyRoutes(routes) {
	const want = new Map(routes.map((r) => [r.port, r.label]));
	for (const [port, l] of listeners) if (!want.has(port) && port !== 9297) { l.server.close(); listeners.delete(port); log(`closed 127.0.0.1:${l.actual} (${l.label})`); }
	for (const [port, label] of want) {
		const have = listeners.get(port);
		if (have) { have.label = label; continue; }
		const l = await listenOn(port);
		if (!l) { log(`could not listen for ${label}`); continue; }
		listeners.set(port, { ...l, label });
		if (port !== 9297) log(`${label}: 127.0.0.1:${l.actual}${l.actual !== port ? ` (port ${port} is taken here)` : ""}`);
	}
	return Object.fromEntries([...listeners].map(([p, l]) => [p, l.actual]));
}

async function onHello(m, send) {
	page = m;
	const ports = await applyRoutes(m.routes?.length ? m.routes : [{ port: 9297, label: "AWS API" }]);
	writeEnv(m, ports);
	send({ type: "listening", ports, where: opts.dir });
	for (const w of pageWaiters.splice(0)) w();
}

function writeEnv(m, ports) {
	mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
	const ca = join(opts.dir, "ca.pem");
	const cas = (m.cas ?? (m.caPem ? [m.caPem] : [])).slice(0, 1);
	writeFileSync(ca, cas.map((c) => String(c).trim() + "\n").join(""), { mode: 0o644 });
	const keyId = m.credentials?.accessKeyId || "test", secret = m.credentials?.secretAccessKey || "test";
	const region = m.region || "us-east-1";
	const env = {
		AWS_ENDPOINT_URL: `https://127.0.0.1:${ports[9297] ?? opts.port}`,
		AWS_CA_BUNDLE: ca,                 // AWS CLI, boto3, Go v2
		NODE_EXTRA_CA_CERTS: ca,           // JavaScript SDK v3 (Node)
		AWS_ACCESS_KEY_ID: keyId,
		AWS_SECRET_ACCESS_KEY: secret,
		AWS_REGION: region,
		AWS_DEFAULT_REGION: region,
		AWS_EC2_METADATA_DISABLED: "true",
		AWS_DISABLE_HOST_PREFIX_INJECTION: "true",
	};
	// A databases tab has its own API: SDKs send those services there (plain
	// HTTP on loopback; this helper adds the TLS: see the top of this file).
	for (const a of m.apis ?? []) for (const s of a.services ?? []) if (ports[a.port]) env[`AWS_ENDPOINT_URL_${s.toUpperCase()}`] = `${a.caPem ? "http" : "https"}://127.0.0.1:${ports[a.port]}`;
	const sh = ["# Generated by the unaws helper: source it in the shell that runs your app.",
		"unset AWS_SESSION_TOKEN AWS_PROFILE AWS_ENDPOINT_URL_RDS AWS_ENDPOINT_URL_ELASTICACHE",
		...Object.entries(env).map(([k, v]) => `export ${k}='${v}'`)].join("\n") + "\n";
	writeFileSync(join(opts.dir, "env.sh"), sh);
	writeFileSync(join(opts.dir, "env.ps1"), Object.entries(env).map(([k, v]) => `$env:${k} = '${v}'`).join("\r\n") + "\r\n");
	writeFileSync(join(opts.dir, ".env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
	try { chmodSync(join(opts.dir, "env.sh"), 0o600); } catch {}
	log(`page ready: AWS Emulator ${m.version ?? "?"}; endpoint ${env.AWS_ENDPOINT_URL}${Object.keys(env).some((k) => k.startsWith("AWS_ENDPOINT_URL_")) ? " (+ databases tab)" : ""}`);
	log(`in your app's shell:  source ${join(opts.dir, "env.sh")}`);
}

function onApp(port, app) {
	app.pause();
	app.setNoDelay(true);
	app.on("error", () => {});
	const go = () => {
		if (!link || !page) return void app.destroy();
		const tlsApi = (page.apis ?? []).find((a) => a.port === port && a.caPem);
		if (!tlsApi) return void link.open(port, app);
		// Plain HTTP from the app; TLS from here to that tab's emulator.
		const [inner, outer] = duplexPair();
		link.open(port, outer);
		const t = tlsConnect({ socket: inner, ca: tlsApi.caPem, servername: "localhost", checkServerIdentity: () => undefined });
		const fail = (e) => { if (e) log(`databases tab API: ${e.message}`); app.destroy(); t.destroy(); };
		t.on("error", fail);
		t.on("secureConnect", () => { app.pipe(t); t.pipe(app); app.resume(); });
		app.on("close", () => t.destroy());
	};
	if (link && page) return go();
	log("an app connected before the page is ready: holding it for up to 60 s");
	const t = setTimeout(() => app.destroy(), 60_000);
	pageWaiters.push(() => { clearTimeout(t); go(); });
}

function pageGone(why) { link = null; page = null; log(why); }

// ---------------------------------------------------------------- transport 1: the page on this computer (WebSockets)
async function serveLocal() {
	let control = null;
	let nextId = 1;
	const waiting = new Map();   // conn id -> (ws) => void, until the page opens that conn

	const http = createHttpServer((req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end(`unaws helper ${VERSION}: ${page ? `paired with the page (AWS Emulator ${page.version})` : "waiting for the page"}\n`);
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

	function setControl(ws) {
		if (control) { log("another page connected: it replaces the previous one"); control.close(4000); }
		control = ws;
		const send = (m) => ws.send(JSON.stringify(m));
		link = {
			open(port, app) {
				const id = nextId++;
				const timer = setTimeout(() => { waiting.delete(id); app.destroy(); log(`connection ${id}: the page did not take it`); }, 15_000);
				waiting.set(id, (cws) => { clearTimeout(timer); pipeWs(app, cws); });
				send({ type: "open", id, port });
			},
		};
		const ping = setInterval(() => ws.ping(), 20_000);
		ws.on("message", (data, text) => {
			if (!text) return;
			let m; try { m = JSON.parse(String(data)); } catch { return; }
			if (m.type === "hello") void onHello(m, send);
			else if (m.type === "log") log(`page: ${String(m.message).slice(0, 500)}`);
		});
		ws.on("close", () => {
			clearInterval(ping);
			if (control === ws) { control = null; pageGone("page disconnected: waiting for it to come back"); }
		});
	}

	await listenRoot();
	await new Promise((res) => {
		http.once("error", (e) => die(`cannot listen on 127.0.0.1:${opts.wsPort} (--ws-port): ${e.code === "EADDRINUSE" ? "in use; pick another with --ws-port" : e.message}`));
		http.listen(opts.wsPort, "127.0.0.1", res);
	});
	const linkUrl = `${opts.page}#bridge=${opts.wsPort}&token=${token}`;
	log(`apps connect to https://127.0.0.1:${opts.port}; the page connects to 127.0.0.1:${opts.wsPort}`);
	log(`open this link to start unaws in your browser:\n\n  ${linkUrl}\n`);
	if (opts.open) {
		const [cmd, a] = platform() === "darwin" ? ["open", [linkUrl]] : platform() === "win32" ? ["cmd", ["/c", "start", "", linkUrl]] : ["xdg-open", [linkUrl]];
		try { spawn(cmd, a, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch {}
	}
}

function pipeWs(app, ws) {
	app.on("data", (d) => { if (!ws.send(d)) app.pause(); });
	ws.on("drain", () => app.resume());
	ws.on("message", (d) => { if (!app.write(d)) ws.pause(); });
	app.on("drain", () => ws.resume());
	app.on("end", () => ws.close(1000));
	app.on("close", () => ws.close(1000));
	ws.on("close", () => app.end());
	app.resume();
}

// The AWS API port first: apps may connect before the page does.
async function listenRoot() {
	const l = await new Promise((res) => {
		const server = createTcpServer((app) => onApp(9297, app));
		server.once("error", (e) => die(`cannot listen on 127.0.0.1:${opts.port} (--port): ${e.code === "EADDRINUSE" ? "in use; pick another with --port" : e.message}`));
		server.listen(opts.port, "127.0.0.1", () => res({ server, actual: opts.port }));
	});
	listeners.set(9297, { ...l, label: "AWS API" });
}

// ---------------------------------------------------------------- transport 2: a tab anywhere, over tailcat
async function serveTailcat() {
	await listenRoot();
	log(`apps connect to https://127.0.0.1:${opts.port}; reaching the tab over tailcat`);
	let delay = 1000;
	for (;;) {
		const started = Date.now();
		await new Promise((done) => {
			const child = spawn(opts.tailcatBin, [opts.tailcat, String(MUX_PORT)], { stdio: ["pipe", "pipe", "pipe"] });
			let err = "";
			child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
			child.on("error", (e) => { log(e.code === "ENOENT" ? `no tailcat CLI found ("${opts.tailcatBin}"): install it (brew install tailcat; or see github.com/tailscale/tailcat) or pass --tailcat-bin` : `tailcat: ${e.message}`); done(); });
			const mux = new Mux({ odd: true, send: (u8) => { if (!child.stdin.destroyed) child.stdin.write(u8); }, oncontrol: (m) => { if (m.type === "hello") void onHello(m, (r) => mux.control(r)); } });
			child.stdout.on("data", (d) => mux.input(new Uint8Array(d.buffer, d.byteOffset, d.length)));
			link = {
				open(port, app) {
					const s = mux.open(port);
					s.ondata = (u8) => new Promise((r) => { if (app.write(u8)) r(); else app.once("drain", r); });
					s.onend = () => app.end();
					app.on("data", (d) => { app.pause(); s.write(new Uint8Array(d)).then(() => app.resume(), () => app.destroy()); });
					app.on("end", () => s.close());
					app.on("close", () => s.close());
					app.resume();
				},
			};
			child.on("exit", () => {
				mux.destroy();
				pageGone(`tailcat connection ended${err.trim() ? `: ${err.trim().split("\n").pop()}` : ""}; retrying`);
				done();
			});
		});
		if (Date.now() - started > 30_000) delay = 1000;
		await new Promise((r) => setTimeout(r, delay));
		delay = Math.min(delay * 2, 30_000);
	}
}

if (opts.tailcat) void serveTailcat(); else await serveLocal();
process.on("SIGINT", () => { log("bye"); process.exit(0); });
