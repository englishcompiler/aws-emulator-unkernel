// The page's state: what boot() learns, what the UI and the status bar show.
// Listeners run at most every 150 ms, so a burst of updates (pack progress,
// bridge counters) costs one render, and the kernel (on the same thread)
// keeps the CPU.

import type { Started } from "./emulator.ts";

export type StepState = "" | "busy" | "done" | "fail" | "skip";
export type StepId = "kernel" | "image" | "ts" | "emu" | "conn";

export interface State {
	phase: "idle" | "starting" | "running" | "failed" | "stopped" | "unsupported";
	problem?: string;
	mode?: "local" | "tailscale";
	steps: Record<StepId, { state: StepState; detail: string; progress?: number }>;
	started?: Started;
	endpoint?: string;
	bind?: string;
	tsName?: string;
	tsLogin?: string;
	bridge: { wanted: boolean; connected: boolean; open: number; total: number; bytesIn: number; bytesOut: number; error?: string };
	version?: string;
	readySeconds?: number;
	resumed?: boolean;
	/** When the quick start was last saved (ms since epoch), and whether one is being saved. */
	savedAt?: number;
	saving?: boolean;
	log: string[];
}

export const state: State = {
	phase: "idle",
	steps: { kernel: { state: "", detail: "" }, image: { state: "", detail: "" }, ts: { state: "", detail: "" }, emu: { state: "", detail: "" }, conn: { state: "", detail: "" } },
	bridge: { wanted: false, connected: false, open: 0, total: 0, bytesIn: 0, bytesOut: 0 },
	log: [],
};

const listeners = new Set<() => void>();
let queued = false;

export function update(f: (s: State) => void) {
	f(state);
	if (queued) return;
	queued = true;
	setTimeout(() => { queued = false; for (const l of listeners) l(); }, 150);
}

export function subscribe(l: () => void): () => void {
	listeners.add(l);
	return () => listeners.delete(l);
}

const t0 = performance.now();
const LOG_MAX = 400;
export function log(msg: string) {
	const line = `[${((performance.now() - t0) / 1000).toFixed(1).padStart(6)} s] ${msg}`;
	console.info(`[aws-emulator] ${msg}`);
	update((s) => { s.log.push(line); if (s.log.length > LOG_MAX) s.log.splice(0, s.log.length - LOG_MAX); });
}

export const step = (id: StepId, st: StepState, detail = "", progress?: number) =>
	update((s) => { s.steps[id] = { state: st, detail, progress }; });

/** Something may have changed the emulator's resources (helper traffic, a console call). */
const activityListeners = new Set<() => void>();
export const markActivity = () => { for (const l of activityListeners) l(); };
export const onActivity = (l: () => void) => { activityListeners.add(l); return () => activityListeners.delete(l); };
