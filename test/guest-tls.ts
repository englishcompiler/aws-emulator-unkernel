// A TLS client (Node's) over unkernel's vm.connect() byte stream: talk HTTPS
// to the emulator inside the guest without a network. For tests and tracing.

import { connect as tlsConnect } from "node:tls";
import { Duplex } from "node:stream";

interface GuestSocket { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): void }
interface Connectable { connect(port: number): Promise<unknown> }

/** Open a TLS session to the guest's 127.0.0.1:port (the emulator's self-signed certificate is not checked). */
export async function guestTls(vm: Connectable, port: number) {
	const sock = (await vm.connect(port)) as GuestSocket;
	const raw = Duplex.fromWeb({ readable: sock.readable, writable: sock.writable } as unknown as Parameters<typeof Duplex.fromWeb>[0]);
	const tls = tlsConnect({ socket: raw, servername: "localhost", rejectUnauthorized: false });
	await new Promise<void>((res, rej) => { tls.once("secureConnect", res); tls.once("error", rej); });
	return tls;
}

/** Send one raw HTTP/1.1 request (with Connection: close) and return the whole response text. */
export async function tlsRequest(vm: Connectable, port: number, request: string): Promise<string> {
	const tls = await guestTls(vm, port);
	const chunks: Buffer[] = [];
	tls.on("data", (b: Buffer) => chunks.push(b));
	const done = new Promise<void>((res, rej) => { tls.once("end", res); tls.once("close", res); tls.once("error", rej); });
	tls.write(request);
	await done;
	tls.destroy();
	return Buffer.concat(chunks).toString("utf8");
}
