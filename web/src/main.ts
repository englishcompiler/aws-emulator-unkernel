// Entry: check the browser, find the other unaws tabs and this tab's part,
// pick up a pairing link, start the boot when there is something to start
// it for, and draw the interface (or just the status bar).

import { checkSupport } from "unkernel";
import { bridgeFromHash } from "./bridge.ts";
import { boot, onMeshIncoming } from "./boot.ts";
import { startUi } from "./ui.ts";
import { update, state } from "./store.ts";
import { joinMesh, type Role } from "./mesh.ts";

// The helper's link carries the pairing in the fragment; keep it for this
// tab (a reload stays paired) and out of the address bar.
const BRIDGE_KEY = "unaws-bridge";
let bridge = bridgeFromHash();
if (bridge) {
	try { sessionStorage.setItem(BRIDGE_KEY, JSON.stringify(bridge)); } catch {}
	history.replaceState(null, "", location.pathname + location.search);
} else {
	try { bridge = JSON.parse(sessionStorage.getItem(BRIDGE_KEY) ?? "null"); } catch {}
}

// ?tab=db: this tab runs the databases (opened from the main tab).
const params = new URLSearchParams(location.search);
const wanted: Role = params.get("tab") === "db" ? "db" : "main";
const autoTailcat = params.get("connect") === "tailcat";

const support = await checkSupport();
if (!support.ok) update((s) => { s.phase = "unsupported"; s.problem = support.problems.join("; "); });
else {
	let conflict = false;
	try {
		const { mesh, taken } = await joinMesh(wanted, { phase: "idle" }, onMeshIncoming);
		conflict = taken;
		update((s) => { s.role = mesh.role; s.tabs = mesh.tabs; s.conflict = taken; });
		mesh.onRoster((tabs) => update((s) => { s.tabs = tabs; s.role = mesh.role; }));
	} catch (e) {
		console.info(`[unaws] working alone: ${(e as Error).message}`);
	}
	if (!conflict) {
		if (wanted === "db") void boot({ kind: "local", bridge: null });
		else if (bridge) void boot({ kind: "local", bridge });
		else if (autoTailcat) void boot({ kind: "local", bridge: null, tailcat: true });
	}
}
// For the browser's console and tests: unaws.state (read only, please).
(globalThis as Record<string, unknown>).unaws = { state };
startUi();
