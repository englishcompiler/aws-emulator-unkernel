// The page: boot unkernel with the emulator image, start AWS Emulator, and
// connect it to apps on this computer (bridge helper) or over Tailscale.

import { checkSupport, createKernel, type KernelHandle, type TailscaleEvent } from "unkernel";
import { openImage, pruneCache, type PackProgress } from "./bootpack.ts";
import { startEmulator, emulatorLog, EMULATOR_PORT, type Started } from "./emulator.ts";
import { bridgeFromHash, startBridge, type BridgeState } from "./bridge.ts";
import { saveQuickstart, loadQuickstart, dropQuickstart } from "./quickstart.ts";

const PACKS_URL = new URL("./image/packs.json", location.href).href;
const MEMORY_MIB = 1024;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const logEl = $("log");
const t0 = performance.now();
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
function log(msg: string) {
	const line = `[${secs(performance.now() - t0).padStart(7)}] ${msg}\n`;
	logEl.textContent += line;
	logEl.scrollTop = logEl.scrollHeight;
	console.info(`[aws-emulator] ${msg}`);
}
function pill(text: string, kind: "idle" | "busy" | "ok" | "bad") {
	const p = $("pill");
	p.textContent = text;
	p.className = `pill ${kind}`;
}
function step(id: string, state: "busy" | "done" | "fail" | "skip", detail = "") {
	const li = $(`step-${id}`);
	li.hidden = false;
	li.className = state;
	(li.querySelector(".detail") as HTMLElement).textContent = detail;
}
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;

for (const b of document.querySelectorAll<HTMLButtonElement>("button.copy[data-copy]"))
	b.onclick = () => copy(b, b.dataset.copy!);
function copy(b: HTMLButtonElement, text: string) {
	void navigator.clipboard?.writeText(text).then(() => { b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1500); });
}

type Mode = { kind: "local"; bridge: { port: number; token: string } | null } | { kind: "tailscale"; authKey: string; hostname: string; ephemeral: boolean };

let booted = false;
async function boot(mode: Mode) {
	if (booted) return;
	booted = true;
	$("start").hidden = true;
	$("progress").hidden = false;
	$("logs-card").hidden = false;
	pill("Starting", "busy");

	try {
		// 1. The image: lazily read over HTTP, its boot pack streamed (or from cache).
		step("image", "busy", "opening");
		const prog = $("step-image").querySelector("progress") as HTMLProgressElement;
		const totals: Record<string, PackProgress> = {};
		const opened = await openImage({
			packsUrl: PACKS_URL, log,
			onProgress: (p) => {
				totals[p.tier] = p;
				const boot = totals.boot;
				if (boot && p.tier === "boot") {
					prog.value = boot.loaded / boot.total;
					step("image", boot.loaded >= boot.total ? "done" : "busy", `${mb(boot.loaded)} of ${mb(boot.total)}${boot.fromCache ? " (cached)" : ""}`);
				}
			},
		});
		const bootTier = opened.tiers.boot;
		if (!bootTier) step("image", "busy", "no boot pack: reading lazily");
		void bootTier?.then(() => { prog.hidden = true; });
		void Promise.all(Object.values(opened.tiers)).then(() => {
			if (opened.index) void pruneCache(opened.index, PACKS_URL).catch(() => {});
			const warm = totals.warm;
			if (warm) log(`warm pack in (${mb(warm.loaded)}${warm.fromCache ? ", cached" : ""}): first calls to common services won't wait on the network`);
		});
		log(`image ${mb(opened.base.size)}${opened.index ? `, AWS Emulator ${opened.index.image.emulator}` : ""}`);
		if (opened.index) $("emu-version").textContent = opened.index.image.emulator;

		// 2. The kernel. Local mode resumes this browser's quick-start snapshot
		// when there is one; Tailscale mode adds a network whose only way out is
		// the tailnet (and always boots fresh: the certificate must name its address).
		step("kernel", "busy", "downloading");
		const kt = performance.now();
		const imageFile = opened.index?.image.file;
		const quick = mode.kind === "local" && imageFile && !new URLSearchParams(location.search).has("fresh")
			? await loadQuickstart(imageFile) : null;
		let tsResolve!: (addr: string) => void, tsReject!: (e: Error) => void;
		const tsAddress = new Promise<string>((res, rej) => { tsResolve = res; tsReject = rej; });
		let vm: KernelHandle | null = null;
		if (quick) {
			try {
				vm = await createKernel({ restore: quick.snapshot, disks: [opened.disk] });
				log(`resumed the quick-start snapshot saved ${new Date(quick.meta.savedAt).toLocaleString()}`);
			} catch (e) {
				log(`quick-start snapshot not usable (${(e as Error).message}): booting fresh`);
				await dropQuickstart();
			}
		}
		vm ??= await createKernel({
			memoryMiB: MEMORY_MIB,
			memoryFallbackMiB: [768],
			disks: [opened.disk],
			...(mode.kind === "tailscale" ? {
				net: {
					kind: "net" as const,
					// Nothing but the tailnet: a backend that refuses everything else.
					backend: { kind: "wisp" as const, servers: "wss://127.0.0.1:1/" },
					tailscale: { authKey: mode.authKey || undefined, hostname: mode.hostname, ephemeral: mode.ephemeral },
				},
				onTailscale: (e: TailscaleEvent) => onTailscale(e, tsResolve, tsReject),
			} : {}),
		});
		const machine = vm;
		machine.exited.then((r) => { pill("Stopped", "bad"); log(`the machine stopped: ${JSON.stringify(r)}`); });
		await machine.exec("true");
		step("kernel", "done", `${secs(performance.now() - kt)}${quick && vm ? " (resumed)" : ""}`);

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
		if (quick) {
			try {
				const c = await machine.connect(EMULATOR_PORT);
				(c as { close(): void }).close();
				started = { readyMs: 0, version: quick.meta.version, caPem: quick.meta.caPem, endpoint: `https://127.0.0.1:${EMULATOR_PORT}` };
				step("emu", "done", `${started.version}, resumed with its state`);
			} catch {
				log("the resumed machine has no emulator listening: starting it");
			}
		}
		if (!started) {
			started = await startEmulator(machine, { bind, log });
			step("emu", "done", `${started.version}, ready in ${secs(started.readyMs)}`);
			if (mode.kind === "local" && imageFile) {
				const s = started;
				// After the warm pack, so the snapshot doesn't compete with it for the network.
				void Promise.all(Object.values(opened.tiers)).then(() => saveQuickstart(machine, { image: imageFile, version: s.version, caPem: s.caPem }))
					.then((m) => log(`saved a quick start for next time (${mb(m.bytes)}): later visits resume in a second or two`))
					.catch((e) => log(`no quick start saved: ${(e as Error).message}`));
			}
		}
		pill("Running", "ok");
		log(`ready ${secs(performance.now() - t0)} after the page opened`);
		$("emu-version").textContent = started.version;
		(window as unknown as { aws: unknown }).aws = { vm: machine, started };   // for the console

		showUse(started, mode, bind);
		$("refresh-log").onclick = async () => { logEl.textContent += `\n--- emulator log ---\n${await emulatorLog(machine)}\n`; logEl.scrollTop = logEl.scrollHeight; };
		$("save-state").hidden = mode.kind !== "local" || !imageFile;
		$("save-state").onclick = () => void saveQuickstart(machine, { image: imageFile!, version: started!.version, caPem: started!.caPem })
			.then((m) => log(`saved the current state (${mb(m.bytes)}): the next visit resumes with it`));
		$("fresh").onclick = () => void dropQuickstart().then(() => location.reload());

		// 5. The connection.
		if (mode.kind === "local") {
			if (!mode.bridge) step("conn", "skip", "no helper: run the npx command to connect apps");
			else {
				step("conn", "busy", "pairing with the helper");
				startBridge({
					port: mode.bridge.port, token: mode.bridge.token, vm: machine, log,
					hello: { version: started.version, caPem: started.caPem, credentials: started.credentials, region: "us-east-1" },
					onState: (s: BridgeState) => step("conn", s.connected ? "done" : "fail",
						s.connected ? `helper paired · ${s.open} open, ${s.total} connections · ${mb(s.bytesIn)} in, ${mb(s.bytesOut)} out`
							: `${s.error ?? "not paired"} · retrying`),
				});
			}
		} else step("conn", "done", `tailnet ${bind}:${EMULATOR_PORT}`);
	} catch (e) {
		pill("Failed", "bad");
		log(`error: ${(e as Error).stack ?? e}`);
		for (const id of ["kernel", "image", "ts", "emu", "conn"]) if ($(`step-${id}`).className === "busy") step(id, "fail", (e as Error).message.split("\n")[0]);
	}
}

let tsName = "";
function onTailscale(e: TailscaleEvent, resolve: (a: string) => void, reject: (e: Error) => void) {
	if (e.type === "authurl") {
		log(`Tailscale login: ${e.url}`);
		const d = $("step-ts").querySelector(".detail") as HTMLElement;
		d.innerHTML = "";
		const a = document.createElement("a");
		a.href = e.url; a.target = "_blank"; a.rel = "noopener"; a.textContent = "log in to Tailscale";
		d.append(a);
		window.open(e.url, "_blank", "noopener");
	} else if (e.type === "status") {
		const v4 = e.status.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
		if (e.status.name) tsName = e.status.name.replace(/\.$/, "");
		if (v4 && e.status.state === "running") resolve(v4);
		if (e.status.error) log(`Tailscale: ${e.status.error}`);
		if (e.status.state === "error" as typeof e.status.state) reject(new Error(e.status.error ?? "Tailscale failed"));
	}
}

function showUse(s: Started, mode: Mode, bind: string) {
	$("use").hidden = false;
	const endpoint = mode.kind === "local" ? `https://127.0.0.1:${EMULATOR_PORT}` : `https://${bind}:${EMULATOR_PORT}`;
	$("endpoint").textContent = endpoint;
	$("creds").innerHTML = s.credentials ? "" : `any values (authentication is off), e.g. <code>test</code> / <code>test</code>`;
	$("dl-ca").onclick = () => {
		const a = document.createElement("a");
		a.href = URL.createObjectURL(new Blob([s.caPem], { type: "application/x-pem-file" }));
		a.download = "aws-emulator-ca.pem";
		a.click();
	};
	const ca = mode.kind === "local" ? "~/.aws/emulator-unkernel/ca.pem" : "~/Downloads/aws-emulator-ca.pem";
	$("use-hint").innerHTML = mode.kind === "local"
		? `With the helper running, <code>source ~/.aws/emulator-unkernel/env.sh</code> sets all of this. Or by hand:`
		: `On any device in your tailnet, save the certificate and set:${tsName ? ` (MagicDNS name <code>${tsName}</code> works too once you trust the certificate for the IP)` : ""}`;
	const env = [
		`export AWS_ENDPOINT_URL=${endpoint}`,
		`export AWS_CA_BUNDLE=${ca}`,
		`export NODE_EXTRA_CA_CERTS=${ca}`,
		`export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test`,
		`export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1`,
		`export AWS_EC2_METADATA_DISABLED=true AWS_DISABLE_HOST_PREFIX_INJECTION=true`,
		`aws s3 mb s3://my-bucket && aws s3 ls`,
	].join("\n");
	$("env").textContent = env;
	$<HTMLButtonElement>("copy-env").onclick = (ev) => copy(ev.currentTarget as HTMLButtonElement, env);
}

// ---------------------------------------------------------------- start
const support = await checkSupport();
if (!support.ok) {
	$("unsupported").hidden = false;
	$("start").hidden = true;
	$("unsupported-why").textContent = support.problems.join("; ");
	pill("Unsupported", "bad");
} else {
	// The helper's link carries the pairing in the fragment; keep it for this
	// tab (a reload stays paired) and out of the address bar.
	let bridge = bridgeFromHash();
	if (bridge) {
		try { sessionStorage.setItem("aws-emulator-bridge", JSON.stringify(bridge)); } catch {}
		history.replaceState(null, "", location.pathname + location.search);
	} else {
		try { bridge = JSON.parse(sessionStorage.getItem("aws-emulator-bridge") ?? "null"); } catch {}
	}
	if (bridge) void boot({ kind: "local", bridge });
	$("start-local").onclick = () => void boot({ kind: "local", bridge: null });
	$<HTMLFormElement>("ts-form").onsubmit = (ev) => {
		ev.preventDefault();
		void boot({
			kind: "tailscale",
			authKey: $<HTMLInputElement>("ts-key").value.trim(),
			hostname: $<HTMLInputElement>("ts-host").value.trim() || "aws-emulator",
			ephemeral: $<HTMLInputElement>("ts-ephemeral").checked,
		});
	};
}
