// An AWS client for the page itself: HTTPS to the emulator inside the guest
// over vm.connect() (no network), TLS 1.3 in JavaScript (vendored subtls,
// pinned to the emulator's own certificate), HTTP/1.1 with keep-alive, and
// SigV4 signing with WebCrypto. Loaded only when a console page opens.

import * as subtls from "../../vendor/subtls/index.js";
import { EMULATOR_PORT } from "../emulator.ts";
import { markActivity } from "../store.ts";

interface GuestSocket { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): void }
export interface Connectable { connect(port: number): Promise<unknown> }

export interface HttpResponse { status: number; headers: Record<string, string>; body: Uint8Array; text(): string; json<T = unknown>(): T }

const enc = new TextEncoder(), dec = new TextDecoder();
const concat = (a: Uint8Array, b: Uint8Array) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

function derFromPem(pem: string): Uint8Array {
	const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** One TLS session to the emulator; requests go one at a time (HTTP/1.1 keep-alive). */
class Session {
	#sock!: GuestSocket;
	declare tlsType: { read(): Promise<Uint8Array | undefined>; write(d: Uint8Array): Promise<void> };
	#tls!: Session["tlsType"];
	#buf = new Uint8Array(0);
	dead = false;

	static async open(vm: Connectable, pinned: Uint8Array): Promise<Session> {
		const s = new Session();
		s.#sock = (await vm.connect(EMULATOR_PORT)) as GuestSocket;
		const reader = s.#sock.readable.getReader();
		const writer = s.#sock.writable.getWriter();
		let raw = new Uint8Array(0);
		let chain: Promise<unknown> = Promise.resolve();
		// subtls reads exact byte counts, sometimes peeking (mode 1), and may overlap calls.
		const take = async (n: number, peek: boolean) => {
			while (raw.length < n) {
				const { done, value } = await reader.read();
				if (done) return undefined;
				raw = raw.length ? concat(raw, value) : value.slice();
			}
			const out = raw.slice(0, n);
			if (!peek) raw = raw.subarray(n);
			return out;
		};
		const read = (n: number, mode = 0): Promise<Uint8Array | undefined> => { const p = chain.then(() => take(n, mode === 1)); chain = p.catch(() => {}); return p; };
		const write = (d: Uint8Array) => { writer.write(d.slice()).catch(() => { s.dead = true; }); };
		// The vendored patch adds { pinned } as a trust store (index.d.ts predates it).
		const startTls = subtls.startTls as unknown as (host: string, trust: { pinned: Uint8Array }, read: (n: number, mode?: number) => Promise<Uint8Array | undefined>, write: (d: Uint8Array) => void, opts: Record<string, boolean>) => Promise<Session["tlsType"]>;
		s.#tls = await startTls("localhost", { pinned }, read, write, { requireServerTlsExtKeyUsage: false, requireDigitalSigKeyUsage: false });
		return s;
	}

	async #more(): Promise<boolean> {
		const d = await this.#tls.read();
		if (!d) return false;
		this.#buf = this.#buf.length ? concat(this.#buf, d) : d.slice();
		return true;
	}

	async request(head: string, body?: Uint8Array): Promise<HttpResponse> {
		await this.#tls.write(body?.length ? concat(enc.encode(head), body) : enc.encode(head));
		// Status line and headers.
		let end: number;
		while ((end = indexOfCrlf2(this.#buf)) < 0) if (!(await this.#more())) throw new Error("connection closed");
		const lines = dec.decode(this.#buf.subarray(0, end)).split("\r\n");
		this.#buf = this.#buf.subarray(end + 4);
		const status = Number(lines[0]!.split(" ")[1]);
		const headers: Record<string, string> = {};
		for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
		let out: Uint8Array;
		if (headers["transfer-encoding"]?.toLowerCase().includes("chunked")) {
			const parts: Uint8Array[] = [];
			for (;;) {
				let e: number;
				while ((e = indexOfCrlf(this.#buf)) < 0) if (!(await this.#more())) throw new Error("connection closed");
				const size = parseInt(dec.decode(this.#buf.subarray(0, e)), 16);
				this.#buf = this.#buf.subarray(e + 2);
				while (this.#buf.length < size + 2) if (!(await this.#more())) throw new Error("connection closed");
				if (size === 0) { this.#buf = this.#buf.subarray(2); break; }
				parts.push(this.#buf.slice(0, size));
				this.#buf = this.#buf.subarray(size + 2);
			}
			out = parts.reduce(concat, new Uint8Array(0));
		} else {
			const len = Number(headers["content-length"] ?? 0);
			while (this.#buf.length < len) if (!(await this.#more())) throw new Error("connection closed");
			out = this.#buf.slice(0, len);
			this.#buf = this.#buf.subarray(len);
		}
		if (headers["connection"]?.toLowerCase() === "close") this.dead = true;
		return { status, headers, body: out, text: () => dec.decode(out), json: <T>() => JSON.parse(dec.decode(out) || "{}") as T };
	}

	close() { this.dead = true; try { this.#sock.close(); } catch {} }
}
const indexOfCrlf = (b: Uint8Array) => { for (let i = 0; i + 1 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10) return i; return -1; };
const indexOfCrlf2 = (b: Uint8Array) => { for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i; return -1; };

// ---------------------------------------------------------------- SigV4
const hex = (b: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (d: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", d as BufferSource));
async function hmac(key: Uint8Array | ArrayBuffer, data: string): Promise<ArrayBuffer> {
	const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return crypto.subtle.sign("HMAC", k, enc.encode(data));
}
/** RFC 3986 encoding as SigV4 wants it (S3 keeps "/" in paths). */
export const uriEncode = (s: string, keepSlash = false) =>
	encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(keepSlash ? /%2F/g : /$^/, "/");

export interface AwsRequest {
	service: string;
	method?: string;
	/** Already-encoded path, e.g. "/my-bucket/a%20b.txt". */
	path?: string;
	query?: Record<string, string>;
	headers?: Record<string, string>;
	body?: Uint8Array | string;
}

/** Where a request goes: a machine (this tab's, or another tab's through the mesh) and its certificate. */
export interface Target { vm: Connectable; caPem: string; credentials?: { accessKeyId: string; secretAccessKey: string } }

export class AwsClient {
	#main: Target;
	#route: (service: string) => Target | null;
	#idle = new Map<string, Session[]>();   // per certificate (one per machine)
	readonly region = "us-east-1";
	readonly host = `127.0.0.1:${EMULATOR_PORT}`;

	/** route: services that live in another tab (RDS, ElastiCache in a databases tab) get that tab's target. */
	constructor(vm: Connectable, caPem: string, credentials?: { accessKeyId: string; secretAccessKey: string }, route: (service: string) => Target | null = () => null) {
		this.#main = { vm, caPem, credentials };
		this.#route = route;
	}

	#target(service: string): Target { return this.#route(service) ?? this.#main; }

	async #session(t: Target): Promise<{ s: Session; reused: boolean }> {
		const idle = this.#idle.get(t.caPem) ?? [];
		for (let s = idle.pop(); s; s = idle.pop()) if (!s.dead) return { s, reused: true };
		return { s: await Session.open(t.vm, derFromPem(t.caPem)), reused: false };
	}

	async send(r: AwsRequest): Promise<HttpResponse> {
		const method = r.method ?? "GET";
		if (method !== "GET" && method !== "HEAD") markActivity();
		const path = r.path ?? "/";
		const body = typeof r.body === "string" ? enc.encode(r.body) : (r.body ?? new Uint8Array(0));
		const q = Object.entries(r.query ?? {}).map(([k, v]) => [uriEncode(k), uriEncode(v)] as const).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : 1));
		const qs = q.map(([k, v]) => `${k}=${v}`).join("&");
		const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
		const date = now.slice(0, 8);
		const payloadHash = await sha256(body);
		const headers: Record<string, string> = {
			host: this.host, "x-amz-date": now, "x-amz-content-sha256": payloadHash,
			...Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
		};
		if (body.length || method === "PUT" || method === "POST") headers["content-length"] = String(body.length);
		const names = Object.keys(headers).sort();
		const canonical = [method, path, qs, ...names.map((n) => `${n}:${headers[n]!.trim()}`), "", names.join(";"), payloadHash].join("\n");
		const scope = `${date}/${this.region}/${r.service}/aws4_request`;
		const toSign = ["AWS4-HMAC-SHA256", now, scope, await sha256(enc.encode(canonical))].join("\n");
		const t = this.#target(r.service);
		const keyId = t.credentials?.accessKeyId ?? "test", secret = t.credentials?.secretAccessKey ?? "test";
		let k: ArrayBuffer = await hmac(enc.encode(`AWS4${secret}`), date);
		for (const part of [this.region, r.service, "aws4_request"]) k = await hmac(k, part);
		const signature = hex(await hmac(k, toSign));
		headers.authorization = `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
		const head = `${method} ${path}${qs ? `?${qs}` : ""} HTTP/1.1\r\n${Object.entries(headers).map(([n, v]) => `${n}: ${v}`).join("\r\n")}\r\n\r\n`;

		// Retry once, and only when a reused kept-alive session failed (the
		// server closed it while idle): then the request never reached it.
		// A fresh session's failure is reported, so nothing runs twice.
		const first = await this.#session(t);
		try {
			return await this.#exchange(t, first.s, head, body);
		} catch (e) {
			for (const x of (this.#idle.get(t.caPem) ?? []).splice(0)) x.close();
			if (!first.reused) throw e;
		}
		return this.#exchange(t, await Session.open(t.vm, derFromPem(t.caPem)), head, body);
	}

	async #exchange(t: Target, s: Session, head: string, body: Uint8Array): Promise<HttpResponse> {
		try {
			const res = await s.request(head, body);
			if (!s.dead) { if (!this.#idle.has(t.caPem)) this.#idle.set(t.caPem, []); this.#idle.get(t.caPem)!.push(s); }
			return res;
		} catch (e) {
			s.close();
			throw e;
		}
	}

	/** JSON protocols (DynamoDB, SQS, Secrets Manager, SSM, Logs, KMS): POST / with X-Amz-Target. */
	async json<T = Record<string, unknown>>(service: string, target: string, input: unknown = {}, version = "1.1"): Promise<T> {
		const res = await this.send({ service, method: "POST", headers: { "content-type": `application/x-amz-json-${version}`, "x-amz-target": target }, body: JSON.stringify(input) });
		const out = res.json<T & { __type?: string; message?: string; Message?: string }>();
		if (res.status >= 300) throw new AwsError(res.status, (out.__type ?? "").split("#").pop() ?? "Error", out.message ?? out.Message ?? res.text());
		return out;
	}

	/** Query protocol (SNS, IAM, STS): form POST, XML answer. */
	async query(service: string, action: string, version: string, params: Record<string, string> = {}): Promise<Document> {
		const form = new URLSearchParams({ Action: action, Version: version, ...params }).toString();
		const res = await this.send({ service, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, body: form });
		const doc = new DOMParser().parseFromString(res.text(), "application/xml");
		if (res.status >= 300) throw new AwsError(res.status, xmlText(doc, "Code") || "Error", xmlText(doc, "Message") || res.text());
		return doc;
	}

	/** REST-XML (S3): returns the response; throws on an error status. */
	async rest(r: AwsRequest): Promise<HttpResponse> {
		const res = await this.send(r);
		if (res.status >= 300) {
			const doc = new DOMParser().parseFromString(res.text(), "application/xml");
			throw new AwsError(res.status, xmlText(doc, "Code") || `HTTP ${res.status}`, xmlText(doc, "Message") || res.text().slice(0, 300));
		}
		return res;
	}

	close() { for (const l of this.#idle.values()) for (const s of l.splice(0)) s.close(); }
}

export class AwsError extends Error {
	status: number; code: string;
	constructor(status: number, code: string, message: string) { super(`${code}: ${message}`); this.status = status; this.code = code; }
}

export const xmlText = (d: Document | Element, tag: string) => d.getElementsByTagName(tag)[0]?.textContent ?? "";
export const xmlAll = (d: Document | Element, tag: string) => Array.from(d.getElementsByTagName(tag));

/** XML to plain objects: elements whose children are all <member> (or <item>) become arrays; leaves become strings. */
export function xmlToObj(el: Element): unknown {
	const kids = Array.from(el.children);
	if (!kids.length) return el.textContent ?? "";
	if (kids.every((k) => k.localName === "member" || k.localName === "item")) return kids.map(xmlToObj);
	// A name that repeats among siblings becomes an array of their values.
	const counts = new Map<string, number>();
	for (const k of kids) counts.set(k.localName, (counts.get(k.localName) ?? 0) + 1);
	const out: Record<string, unknown> = {};
	for (const k of kids) {
		const v = xmlToObj(k);
		if ((counts.get(k.localName) ?? 0) > 1) ((out[k.localName] ??= []) as unknown[]).push(v);
		else out[k.localName] = v;
	}
	return out;
}

/** The interesting part of a query-protocol answer: <XResponse><XResult>…</XResult></XResponse>. */
export function queryResult(doc: Document): Record<string, unknown> {
	const root = doc.documentElement;
	const result = Array.from(root.children).find((c) => c.localName.endsWith("Result"));
	return (result ? xmlToObj(result) : {}) as Record<string, unknown>;
}

/** Elements repeated under one parent (a REST-XML list that has no <member> wrapper). */
export const xmlList = (d: Document | Element, tag: string) => xmlAll(d, tag).map((e) => xmlToObj(e) as Record<string, unknown>);

export async function restJson<T = Record<string, unknown>>(c: AwsClient, service: string, method: string, path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
	const res = await c.send({ service, method, path, query, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = res.text();
	let out: Record<string, unknown> = {};
	try { out = text ? JSON.parse(text) : {}; } catch { out = { body: text }; }
	if (res.status >= 300) throw new AwsError(res.status, String(out.__type ?? out.code ?? out.Code ?? `HTTP ${res.status}`).split("#").pop()!, String(out.message ?? out.Message ?? text.slice(0, 300)));
	return out as T;
}
