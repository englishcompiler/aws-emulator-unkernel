// Entry: check the browser, pick up a pairing link, start the boot when the
// helper opened this page, and draw the interface (or just the status bar).

import { checkSupport } from "unkernel";
import { bridgeFromHash } from "./bridge.ts";
import { boot } from "./boot.ts";
import { startUi } from "./ui.ts";
import { update } from "./store.ts";

// The helper's link carries the pairing in the fragment; keep it for this
// tab (a reload stays paired) and out of the address bar.
let bridge = bridgeFromHash();
if (bridge) {
	try { sessionStorage.setItem("aws-emulator-bridge", JSON.stringify(bridge)); } catch {}
	history.replaceState(null, "", location.pathname + location.search);
} else {
	try { bridge = JSON.parse(sessionStorage.getItem("aws-emulator-bridge") ?? "null"); } catch {}
}

const support = await checkSupport();
if (!support.ok) update((s) => { s.phase = "unsupported"; s.problem = support.problems.join("; "); });
else if (bridge) void boot({ kind: "local", bridge });
startUi();
