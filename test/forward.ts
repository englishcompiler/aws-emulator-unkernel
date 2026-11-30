// Forward a local TCP port to a port on the guest's 127.0.0.1, over
// unkernel's vm.connect() (vsock): the same path the bridge gives the page,
// without a browser. For tests and tracing.

import { createServer, type Socket } from "node:net";
import { Duplex } from "node:stream";

interface GuestSocket { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): void }
interface Connectable { connect(port: number): Promise<unknown> }

export async function forward(vm: Connectable, guestPort: number, hostPort = 0): Promise<{ port: number; close(): Promise<void> }> {
	const open = new Set<Socket>();
	const server = createServer(async (s) => {
		open.add(s);
		s.on("close", () => open.delete(s));
		s.pause();
		let g: GuestSocket;
		try { g = (await vm.connect(guestPort)) as GuestSocket; } catch { s.destroy(); return; }
		const d = Duplex.fromWeb({ readable: g.readable, writable: g.writable } as unknown as Parameters<typeof Duplex.fromWeb>[0]);
		const end = () => { s.destroy(); d.destroy(); };
		d.on("error", end); s.on("error", end);
		s.pipe(d); d.pipe(s);
		s.resume();
	});
	await new Promise<void>((res) => server.listen(hostPort, "127.0.0.1", res));
	const port = (server.address() as { port: number }).port;
	return {
		port,
		close: () => new Promise<void>((res) => { for (const s of open) s.destroy(); server.close(() => res()); }),
	};
}
