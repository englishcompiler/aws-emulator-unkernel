// Start AWS Emulator inside an unkernel machine that has the emulator image
// attached (image/build.sh) and wait until it accepts connections.
//
// Shared by the page (src/main.ts) and the Node tools (image/trace.ts,
// test/). It only needs the KernelHandle's exec() and connect().

export const EMULATOR_PORT = 9297;
/** Where the image is mounted in the guest. */
export const MOUNT = "/opt/aws-emulator";
/** The guest user's home: the emulator writes ~/.aws/emulator/<port>/ there. */
const HOME = "/root";

export interface ExecResult { stdout: string; stderr: string; exitCode: number | null }
/** The part of unkernel's KernelHandle this module uses. */
export interface Guest {
	exec(file: string, args?: string[], opts?: Record<string, unknown>): Promise<ExecResult>;
	connect(port: number): Promise<{ close(): void }>;
}

export interface StartOptions {
	/** Device the image is on (the first disk when there is no distro). */
	device?: string;
	/** -a on|off: require SigV4 signatures with the emulator's own keys. Default off. */
	auth?: boolean;
	/** -b: the address to bind; default 127.0.0.1. The TLS certificate also covers it. */
	bind?: string;
	/** Give up after this many ms. */
	timeoutMs?: number;
	log?: (line: string) => void;
}

export interface Started {
	/** ms from launching the process to its first accepted connection. */
	readyMs: number;
	version: string;
	/** The self-signed certificate the emulator serves (its ca.pem). */
	caPem: string;
	/** With auth on: the emulator's generated access key and secret (its credentials file). */
	credentials?: { accessKeyId: string; secretAccessKey: string };
	endpoint: string;
}

const sh = async (g: Guest, script: string) => {
	const r = await g.exec("sh", ["-c", script], { user: "root" });
	if (r.exitCode !== 0) throw new Error(`guest: ${script.split("\n")[0]}: exit ${r.exitCode}: ${r.stderr || r.stdout}`);
	return r.stdout;
};

/** Mount the image (idempotent). */
export async function mountImage(g: Guest, device = "/dev/wda"): Promise<string> {
	return (await sh(g, `mkdir -p ${MOUNT} ${HOME}
if ! grep -q " ${MOUNT} " /proc/mounts && ! mount -t erofs -o ro ${device} ${MOUNT}; then dmesg | tail -5 >&2; exit 1; fi
cat ${MOUNT}/VERSIONS`)).trim();
}

/** The command line that runs the emulator through the image's own ld.so and glibc. */
export function emulatorCommand({ auth = false, bind = "127.0.0.1" }: Pick<StartOptions, "auth" | "bind"> = {}): string {
	return `${MOUNT}/lib/ld-linux-aarch64.so.1 --library-path ${MOUNT}/lib ${MOUNT}/bin/aws-emulator`
		+ ` --telemetry off --auth ${auth ? "on" : "off"} -b ${bind} -p ${EMULATOR_PORT}`;
}

export async function startEmulator(g: Guest, opts: StartOptions = {}): Promise<Started> {
	const { device, auth = false, bind = "127.0.0.1", timeoutMs = 180_000, log = () => {} } = opts;
	const versions = await mountImage(g, device);
	const version = /aws-emulator (\S+)/.exec(versions)?.[1] ?? "unknown";
	log(`starting aws-emulator ${version}`);
	const t0 = performance.now();
	// setsid + & : the emulator outlives this exec's shell. Telemetry is off
	// twice over (flag and env): this runs in other people's browsers.
	await sh(g, `cd ${HOME} && HOME=${HOME} EMULATOR_TELEMETRY=off RUST_LOG=info setsid ${emulatorCommand({ auth, bind })} >/tmp/aws-emulator.log 2>&1 </dev/null &
echo $! > /tmp/aws-emulator.pid`);
	// Ready = the port takes a connection. vm.connect() reaches the guest's
	// 127.0.0.1 only, so a Tailscale bind is checked from inside the guest.
	const probe = bind === "127.0.0.1"
		? async () => { const c = await g.connect(EMULATOR_PORT); c.close(); }
		: async () => { await sh(g, `grep -q ":${EMULATOR_PORT.toString(16).toUpperCase().padStart(4, "0")} " /proc/net/tcp`); };
	for (;;) {
		try { await probe(); break; } catch {}
		if (performance.now() - t0 > timeoutMs) {
			const tail = await g.exec("sh", ["-c", "tail -20 /tmp/aws-emulator.log"], { user: "root" }).catch(() => null);
			throw new Error(`aws-emulator did not start within ${timeoutMs / 1000}s\n${tail?.stdout ?? ""}`);
		}
		const alive = await g.exec("sh", ["-c", "kill -0 $(cat /tmp/aws-emulator.pid)"], { user: "root" });
		if (alive.exitCode !== 0) {
			const tail = await g.exec("sh", ["-c", "tail -20 /tmp/aws-emulator.log"], { user: "root" });
			throw new Error(`aws-emulator exited during startup\n${tail.stdout}`);
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	const readyMs = performance.now() - t0;
	const dir = `${HOME}/.aws/emulator/${EMULATOR_PORT}`;
	const caPem = await sh(g, `cat ${dir}/ca.pem`);
	let credentials: Started["credentials"];
	if (auth) {
		const ini = await sh(g, `cat ${dir}/emulator_credentials`);
		const get = (k: string) => new RegExp(`^\\s*${k}\\s*=\\s*(\\S+)`, "m").exec(ini)?.[1] ?? "";
		credentials = { accessKeyId: get("aws_access_key_id"), secretAccessKey: get("aws_secret_access_key") };
	}
	log(`aws-emulator ready in ${(readyMs / 1000).toFixed(1)}s`);
	return { readyMs, version, caPem, credentials, endpoint: `https://${bind}:${EMULATOR_PORT}` };
}

/** The emulator's log so far (JSON lines). */
export async function emulatorLog(g: Guest, lines = 200): Promise<string> {
	return (await g.exec("sh", ["-c", `tail -n ${lines} /tmp/aws-emulator.log`], { user: "root" })).stdout;
}
