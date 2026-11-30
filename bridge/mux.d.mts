export declare class MuxStream {
	readonly id: number;
	readonly port: number;
	closed: boolean;
	ondata: ((u8: Uint8Array) => void | Promise<void>) | null;
	onend: (() => void) | null;
	write(u8: Uint8Array): Promise<void>;
	close(): void;
}
export declare class Mux {
	constructor(o: { send(u8: Uint8Array): void; onopen?(s: MuxStream): void; oncontrol?(m: any): void; odd?: boolean });
	dead: boolean;
	open(port: number): MuxStream;
	control(obj: unknown): void;
	input(chunk: Uint8Array): void;
	destroy(): void;
}
