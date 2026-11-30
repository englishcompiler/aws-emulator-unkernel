// Boot unkernel with the emulator image, start AWS Emulator, and connect it
// to apps on this computer (bridge helper) or over Tailscale. Reports only
// to the store: the UI may be closed (or never drawn) while this runs.

import { createKernel, type KernelHandle, type TailscaleEvent } from "unkernel";
import { openImage, pruneCache, type PackProgress } from "./bootpack.ts";
import { startEmulator, emulatorLog, EMULATOR_PORT, type Started } from "./emulator.ts";
import { startBridge } from "./bridge.ts";
import { saveQuickstart, loadQuickstart, dropQuickstart } from "./quickstart.ts";
import { update, log, step, state, markActivity, onActivity } from "./store.ts";

const PACKS_URL = new URL("./image/packs.json", location.href).href;
const MEMORY_MIB = 1024;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;

export type Mode = { kind: "local"; bridge: { port: number; token: string } | null } | { kind: "tailscale"; authKey: string; hostname: string; ephemeral: boolean };

let machine: KernelHandle | null = null;
let imageTag = "";
export const getMachine = () => machine;
export const fetchEmulatorLog = () => (machine ? emulatorLog(machine, 300) : Promise.resolve(""));
let saving: Promise<void> | null = null;
export const saveState = async (why = "saved the current state") => {
	if (!machine || !state.started || state.mode !== "local") return;
	if (saving) return saving;
	update((s) => { s.saving = true; });
	saving = (async () => {
		try {
			const m = await saveQuickstart(machine!, { image: imageTag, version: state.started!.version, caPem: state.started!.caPem });
			update((s) => { s.savedAt = Date.now(); });
			log(`${why} (${mb(m.bytes)}): the next visit resumes with it`);
		} catch (e) { log(`state not saved: ${(e as Error).message}`); }
		finally { saving = null; update((s) => { s.saving = false; }); }
	})();
	return saving;
};

// Auto-save: after activity (helper traffic, console changes), once things
// have been quiet for a while, and when the tab is hidden. Off with the
// Settings switch (remembered on this browser).
const AUTOSAVE_KEY = "aws-emulator-autosave";
const AUTOSAVE_QUIET_MS = 5000;
export const autosaveOn = () => { try { return localStorage.getItem(AUTOSAVE_KEY) !== "off"; } catch { return true; } };
export const setAutosave = (on: boolean) => { try { on ? localStorage.removeItem(AUTOSAVE_KEY) : localStorage.setItem(AUTOSAVE_KEY, "off"); } catch {} };
let dirty = false, quiet = 0;
function armAutosave() {
	onActivity(() => {
		dirty = true;
		clearTimeout(quiet);
		quiet = window.setTimeout(flush, AUTOSAVE_QUIET_MS);
	});
	document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); });
	function flush() {
		if (!dirty || !autosaveOn() || state.phase !== "running") return;
		// A save in progress may have copied the machine before these changes:
		// keep them dirty and save again once it is done.
		if (saving) { void saving.then(() => { clearTimeout(quiet); quiet = window.setTimeout(flush, 500); }); return; }
		dirty = false;
		void saveState("auto-saved the emulator's state");
	}
}
export const freshStart = () => void dropQuickstart().then(() => location.reload());

let booted = false;
export async function boot(mode: Mode) {
	if (booted) return;
	booted = true;
	const t0 = performance.now();
	update((s) => { s.phase = "starting"; s.mode = mode.kind; s.bridge.wanted = mode.kind === "local" && !!mode.bridge; });

	try {
		// 1. The image: parts read lazily over HTTP, packs streamed (or from cache).
		step("image", "busy", "opening");
		const totals: Record<string, PackProgress> = {};
		const opened = await openImage({
			packsUrl: PACKS_URL, log,
			onProgress: (p) => {
				totals[p.tier] = p;
				if (p.tier === "boot") step("image", p.loaded >= p.total ? "done" : "busy", `${mb(p.loaded)} of ${mb(p.total)}${p.fromCache ? " · cached" : ""}`, p.loaded / p.total);
			},
		});
		void Promise.all(Object.values(opened.tiers)).then(() => {
			void pruneCache(opened.index, PACKS_URL).catch(() => {});
			const warm = totals.warm;
			if (warm) log(`warm pack in (${mb(warm.loaded)}${warm.fromCache ? ", cached" : ""})`);
		});
		imageTag = opened.index.image.sha256.slice(0, 12);
		update((s) => { s.version = opened.index.image.emulator; });
		log(`image ${mb(opened.base.size)}, AWS Emulator ${opened.index.image.emulator}`);

		// 2. The kernel: resume this browser's quick start when there is one
		// (local mode); Tailscale mode boots fresh with a tailnet-only network.
		step("kernel", "busy", "loading");
		const kt = performance.now();
		const quick = mode.kind === "local" && !new URLSearchParams(location.search).has("fresh") ? await loadQuickstart(imageTag) : null;
		let tsResolve!: (addr: string) => void, tsReject!: (e: Error) => void;
		const tsAddress = new Promise<string>((res, rej) => { tsResolve = res; tsReject = rej; });
		let vm: KernelHandle | null = null;
		if (quick) {
			try {
				vm = await createKernel({ restore: quick.snapshot, disks: [opened.disk] });
				log(`resumed the quick start saved ${new Date(quick.meta.savedAt).toLocaleString()}`);
			} catch (e) {
				log(`quick start not usable (${(e as Error).message}): booting fresh`);
				await dropQuickstart();
			}
		}
		const resumed = !!vm;
		vm ??= await createKernel({
			memoryMiB: MEMORY_MIB,
			memoryFallbackMiB: [768],
			disks: [opened.disk],
			...(mode.kind === "tailscale" ? {
				net: {
					kind: "net" as const,
					backend: { kind: "wisp" as const, servers: "wss://127.0.0.1:1/" },   // refuses everything but the tailnet
					tailscale: { authKey: mode.authKey || undefined, hostname: mode.hostname, ephemeral: mode.ephemeral },
				},
				onTailscale: (e: TailscaleEvent) => onTailscale(e, tsResolve, tsReject),
			} : {}),
		});
		machine = vm;
		vm.exited.then((r) => { update((s) => { s.phase = "stopped"; }); log(`the machine stopped: ${JSON.stringify(r)}`); });
		await vm.exec("true");
		step("kernel", "done", `${secs(performance.now() - kt)}${resumed ? " · resumed" : ""}`);

		// 3. Tailscale: the emulator binds the tailnet address (its certificate then covers it).
		let bind = "127.0.0.1";
		if (mode.kind === "tailscale") {
			step("ts", "busy", mode.authKey ? "joining" : "waiting for login");
			bind = await tsAddress;
			step("ts", "done", bind);
		}

		// 4. The emulator: already running in a resumed machine, else started now.
		step("emu", "busy", "starting");
		let started: Started | null = null;
		if (quick && resumed) {
			try {
				((await vm.connect(EMULATOR_PORT)) as { close(): void }).close();
				started = { readyMs: 0, version: quick.meta.version, caPem: quick.meta.caPem, endpoint: `https://127.0.0.1:${EMULATOR_PORT}` };
			} catch { log("the resumed machine has no emulator listening: starting it"); }
		}
		if (!started) {
			started = await startEmulator(vm, { bind, log });
			if (mode.kind === "local") {
				const s = started, m = vm;
				// After the packs, so the snapshot doesn't compete with them.
				void Promise.all(Object.values(opened.tiers)).then(() => saveQuickstart(m, { image: imageTag, version: s.version, caPem: s.caPem }))
					.then((q) => { update((st) => { st.savedAt = Date.now(); }); log(`saved a quick start (${mb(q.bytes)}): later visits resume in a second or two`); })
					.catch((e) => log(`no quick start saved: ${(e as Error).message}`));
			}
		}
		step("emu", "done", resumed ? `${started.version} · resumed with its state` : `${started.version} · ready in ${secs(started.readyMs)}`);
		const readySeconds = (performance.now() - t0) / 1000;
		log(`ready ${readySeconds.toFixed(1)} s after the page opened`);
		update((s) => {
			s.phase = "running"; s.started = started!; s.version = started!.version; s.resumed = resumed; s.readySeconds = readySeconds; s.bind = bind;
			s.endpoint = `https://${bind}:${EMULATOR_PORT}`;
		});

		if (mode.kind === "local") armAutosave();

		// 5. The connection.
		if (mode.kind === "local") {
			if (!mode.bridge) step("conn", "skip", "no helper: run the npx command to connect apps");
			else {
				step("conn", "busy", "pairing with the helper");
				startBridge({
					port: mode.bridge.port, token: mode.bridge.token, vm, log,
					hello: { version: started.version, caPem: started.caPem, credentials: started.credentials, region: "us-east-1" },
					onState: (b) => {
						if (b.total !== state.bridge.total || b.bytesIn !== state.bridge.bytesIn) markActivity();
						update((s) => { s.bridge = { ...b, wanted: true }; });
						step("conn", b.connected ? "done" : "fail", b.connected ? `helper paired · ${b.total} connections · ${mb(b.bytesIn)} in, ${mb(b.bytesOut)} out` : (b.error ?? "not paired"));
					},
				});
			}
		} else step("conn", "done", `tailnet ${bind}:${EMULATOR_PORT}`);
	} catch (e) {
		update((s) => { s.phase = "failed"; s.problem = (e as Error).message.split("\n")[0]; });
		log(`error: ${(e as Error).stack ?? e}`);
		for (const [id, st] of Object.entries(state.steps)) if (st.state === "busy") step(id as keyof typeof state.steps, "fail", (e as Error).message.split("\n")[0]);
	}
}

function onTailscale(e: TailscaleEvent, resolve: (a: string) => void, reject: (e: Error) => void) {
	if (e.type === "authurl") {
		log(`Tailscale login: ${e.url}`);
		update((s) => { s.tsLogin = e.url; });
		window.open(e.url, "_blank", "noopener");
	} else if (e.type === "status") {
		const v4 = e.status.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
		if (e.status.name) update((s) => { s.tsName = e.status.name.replace(/\.$/, ""); });
		if (v4 && e.status.state === "running") { update((s) => { s.tsLogin = undefined; }); resolve(v4); }
		if (e.status.error) log(`Tailscale: ${e.status.error}`);
		if ((e.status.state as string) === "error") reject(new Error(e.status.error ?? "Tailscale failed"));
	}
}
