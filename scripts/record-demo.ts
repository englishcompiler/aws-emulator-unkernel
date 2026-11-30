// Record the README's demo video against the live site, with real actions:
// a fresh browser boots the emulator, the AWS CLI on this machine creates a
// bucket through the bridge helper, the console invokes a Lambda function,
// search, and Close UI. Captions and the terminal panel are drawn into the
// page (the CLI output in it is the real output of the commands run).
//
//   npx playwright install chromium   (once)
//   node scripts/record-demo.ts [SITE_URL]
//
// Writes docs/demo.gif and web/public/demo.mp4 (served by Pages). The first
// boot is sped up in the video; its caption shows the real elapsed time.

import { chromium, type Page } from "playwright";
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, copyFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SITE = process.argv[2] ?? "https://englishcompiler.github.io/aws-emulator-unkernel/";
const W = 1280, H = 720;
const work = mkdtempSync(join(tmpdir(), "demo-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.error(`[demo] ${m}`);

// ---------------------------------------------------------------- the bridge helper
const bridgeDir = join(work, "bridge");
const bridge = spawn(process.execPath, ["bridge/aws-emulator-bridge.mjs", "--no-open", "--dir", bridgeDir, "--page", SITE, "--port", "19297", "--ws-port", "19298"], { stdio: ["ignore", "ignore", "pipe"] });
const link = await new Promise<string>((res, rej) => {
	let err = "";
	bridge.stderr.on("data", (d) => { err += d; const m = /(https?:\/\/\S+#bridge=\S+)/.exec(err); if (m) res(m[1]!); });
	bridge.on("exit", (c) => rej(new Error(`bridge exited ${c}: ${err}`)));
});

function aws(args: string[], cwd?: string): Promise<string> {
	const env = Object.fromEntries(readFileSync(join(bridgeDir, ".env"), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)));
	return new Promise((res) => execFile("aws", [...args, "--output", "text"], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env, AWS_PAGER: "", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" }, timeout: 60_000, cwd },
		(e, out, err) => res((out || err || String(e ?? "")).trim())));
}

// ---------------------------------------------------------------- the browser
const browser = await chromium.launch({
	// The public page connects to the helper on 127.0.0.1: allow it without the permission prompt.
	args: ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests"],
});
const context = await browser.newContext({ viewport: { width: W, height: H }, colorScheme: "dark", recordVideo: { dir: work, size: { width: W, height: H } } });
const page = await context.newPage();
const T0 = Date.now();
const at = () => (Date.now() - T0) / 1000;

const OVERLAY = `
#demo-cap { position: fixed; left: calc(50% + 120px); bottom: 20px; transform: translateX(-50%); z-index: 99999; max-width: 860px;
	background: rgba(15,15,15,.92); color: #fff; font: 600 17px/1.35 ui-sans-serif, -apple-system, "Segoe UI", sans-serif;
	padding: 12px 20px; border-radius: 12px; box-shadow: 0 10px 40px rgba(0,0,0,.45); border: 1px solid rgba(255,255,255,.12); text-align: center; }
#demo-cap small { display: block; font-weight: 400; font-size: 14px; color: rgba(255,255,255,.7); margin-top: 3px; }
#demo-term { position: fixed; right: 24px; top: 70px; width: 470px; z-index: 99998; background: #0d1117; color: #c9d1d9;
	border-radius: 10px; border: 1px solid #30363d; box-shadow: 0 16px 48px rgba(0,0,0,.5); font: 13px/1.55 "SFMono-Regular", Menlo, monospace; overflow: hidden; }
#demo-term .bar { background: #161b22; padding: 7px 12px; color: #8b949e; font-size: 12px; display: flex; gap: 6px; align-items: center; }
#demo-term .bar i { width: 10px; height: 10px; border-radius: 50%; display: inline-block; background: #3a3f46; }
#demo-term pre { margin: 0; padding: 12px 14px; white-space: pre-wrap; min-height: 120px; }
#demo-term .p { color: #7ee787; } #demo-term .o { color: #8b949e; }`;

async function caption(title: string, sub = "") {
	await page.evaluate(([t, s, css]) => {
		if (!document.getElementById("demo-style")) { const st = document.createElement("style"); st.id = "demo-style"; st.textContent = css!; document.head.append(st); }
		let c = document.getElementById("demo-cap");
		if (!c) { c = document.createElement("div"); c.id = "demo-cap"; document.body.append(c); }
		c.innerHTML = `${t}${s ? `<small>${s}</small>` : ""}`;
	}, [title, sub, OVERLAY]);
}
async function terminal(show: boolean) {
	await page.evaluate((v) => {
		let t = document.getElementById("demo-term");
		if (!v) { t?.remove(); return; }
		if (!t) { t = document.createElement("div"); t.id = "demo-term"; t.innerHTML = `<div class="bar"><i></i><i></i><i></i>&nbsp; Terminal · your laptop</div><pre></pre>`; document.body.append(t); }
	}, show);
}
async function termType(cmd: string) {
	for (let i = 0; i <= cmd.length; i += 2) {
		await page.evaluate(([c, n]) => { const pre = document.querySelector("#demo-term pre")!; const done = pre.getAttribute("data-done") ?? ""; pre.innerHTML = `${done}<span class="p">$ </span>${(c as string).slice(0, n as number)}▌`; }, [cmd, i] as const);
		await wait(28);
	}
}
async function termOut(cmd: string, out: string) {
	await page.evaluate(([c, o]) => {
		const pre = document.querySelector("#demo-term pre")!;
		const esc = (x: string) => x.replace(/[<&]/g, (ch) => (ch === "<" ? "&lt;" : "&amp;"));
		const done = (pre.getAttribute("data-done") ?? "") + `<span class="p">$ </span>${esc(c!)}\n<span class="o">${esc(o!)}</span>\n`;
		pre.setAttribute("data-done", done); pre.innerHTML = done;
	}, [cmd, out]);
}
/** Waiting stretches (a CLI call, a first-touch operation) are played 4× faster, with a badge saying so. */
const FF = 4;
const ffwd: [number, number][] = [];
async function fast<T>(p: Promise<T> | (() => Promise<T>)): Promise<T> {
	await page.evaluate(() => { const c = document.getElementById("demo-cap"); if (c && !c.querySelector(".ff")) c.insertAdjacentHTML("afterbegin", `<span class="ff" style="float:right;margin-left:12px;font-size:13px;color:#ffd666">⏩ 4×</span>`); });
	const start = at();
	try { return await (typeof p === "function" ? p() : p); }
	finally {
		ffwd.push([start, at()]);
		await page.evaluate(() => document.querySelector("#demo-cap .ff")?.remove());
	}
}
const clickText = (sel: string, text: string) => page.locator(sel, { hasText: text }).first().click();

// ---------------------------------------------------------------- the story
const marks: Record<string, number> = {};
log(`opening ${SITE}`);
await page.goto(link);
marks.bootStart = at();
await caption("Open one URL: the real AWS Emulator boots in your browser", "Linux in WebAssembly (unkernel) · nothing to install · no AWS account");
// A live clock of the real boot time (the video speeds this part up).
await page.evaluate(() => {
	const t0 = performance.now();
	const tick = () => { const c = document.querySelector("#demo-cap small"); const running = /Running/.test(document.querySelector(".top-status")?.textContent ?? ""); if (c && !running) { c.textContent = `First visit, booting… ${((performance.now() - t0) / 1000).toFixed(1)} s real time (video sped up)`; requestAnimationFrame(tick); } };
	tick();
});
await page.waitForFunction(() => /Running/.test(document.querySelector(".top-status")?.textContent ?? ""), null, { timeout: 180_000 });
marks.bootEnd = at();
const readyText = await page.locator(".top-status").textContent();
log(`ready: ${readyText} after ${(marks.bootEnd - marks.bootStart).toFixed(1)} s`);
await caption("Running", `${readyText} · helper paired: apps on this laptop can connect`);
await page.waitForFunction(() => /helper paired/.test(document.querySelector(".page")?.textContent ?? ""), null, { timeout: 30_000 }).catch(() => {});
for (let i = 0; i < 50 && !existsSync(join(bridgeDir, ".env")); i++) await wait(100);
await wait(1800);

// The app side: the AWS CLI on this machine, through the helper.
await caption("Your app talks to it like AWS", "AWS CLI / SDKs on the same laptop → https://127.0.0.1:9297 → the tab");
await terminal(true);
await page.locator(".sidebar .nav-item.svc", { hasText: "S3" }).locator(".chev").click();
const c1 = "aws s3 mb s3://from-my-laptop";
await termType(c1);
await termOut(c1, await fast(aws(["s3", "mb", "s3://from-my-laptop"])));
writeFileSync(join(work, "hello.txt"), "hello from my laptop\n");
const c2 = "aws s3 cp hello.txt s3://from-my-laptop/";
await termType(c2);
await termOut(c2, await fast(aws(["s3", "cp", "--no-progress", "hello.txt", "s3://from-my-laptop/"], work)));
await fast(page.locator(".sidebar a.nav-item.sub", { hasText: "from-my-laptop" }).waitFor({ timeout: 15_000 }));
await wait(900);
await page.locator(".sidebar a.nav-item.sub", { hasText: "from-my-laptop" }).click();
await fast(page.locator(".page td", { hasText: "hello.txt" }).waitFor({ timeout: 15_000 }));
await caption("…and it shows up in the console", "the sidebar tree lists live resources of every service");
await wait(2200);
await terminal(false);

// The console: a Lambda function, created and invoked from the page.
await caption("Create and invoke a Lambda function", "22 services: S3, DynamoDB, SQS, SNS, EventBridge, Lambda, Step Functions, IAM, KMS…");
await clickText(".sidebar a.svc-link", "Lambda");
await fast(page.locator(".page button", { hasText: "New function" }).click());
await page.locator(".panel input").first().click();
await page.keyboard.type("hello-fn", { delay: 70 });
await page.locator(".panel button", { hasText: "Create function" }).click();
await fast(page.locator(".page tr.click", { hasText: "hello-fn" }).waitFor({ timeout: 30_000 }));
await wait(500);
await page.locator(".page tr.click", { hasText: "hello-fn" }).click();
const invoke = page.locator("section.kind", { hasText: "⚡ Invoke" });
await fast(invoke.waitFor({ timeout: 15_000 }));
await invoke.scrollIntoViewIfNeeded();
await invoke.locator("button.primary").click();
await fast(invoke.locator("text=Done in").waitFor({ timeout: 30_000 }));
await invoke.locator(".code").scrollIntoViewIfNeeded();
await caption("The function really runs", "Python handler → {\"ok\": true, \"echo\": …}");
await wait(2400);

// Search and Close UI.
await caption("⌘K to find any service", "and every page shows the same call from the CLI, Python and JavaScript");
await page.keyboard.press("Meta+K");
await page.keyboard.type("queue", { delay: 90 });
await wait(600);
await page.keyboard.press("Enter");
await fast(page.locator(".page h1", { hasText: "SQS" }).waitFor({ timeout: 15_000 }));
await wait(1300);
await caption("Close the UI for speed", "one status line left · the emulator keeps running · remembered for next time");
await wait(900);
await page.locator(".topbar button", { hasText: "Close UI" }).click();
await wait(2600);
marks.end = at();

const video = page.video()!;
await context.close();
await browser.close();
bridge.kill();
const webm = await video.path();
log(`raw video ${webm}, marks ${JSON.stringify(marks)}`);

// ---------------------------------------------------------------- post: speed up the boot and the waits
const bootLen = marks.bootEnd! - marks.bootStart!;
const bootSpeed = Math.max(1, bootLen / 3.5);   // the boot takes ~3.5 s in the video
const fastParts: [number, number, number][] = [[marks.bootStart!, marks.bootEnd!, bootSpeed] as [number, number, number], ...ffwd.filter(([x, y]) => y - x > 0.4).map(([x, y]) => [x, y, FF] as [number, number, number])].sort((p, q) => p[0] - q[0]);
const segs: [number, number, number][] = [];
let cur = Math.max(0, marks.bootStart! - 0.15);   // from when the page is on screen
for (const [x, y, sp] of fastParts) { if (x > cur) segs.push([cur, x, 1]); segs.push([Math.max(x, cur), y, sp]); cur = y; }
segs.push([cur, marks.end!, 1]);
const filter = segs.map(([x, y, sp], i) => `[0:v]trim=${x.toFixed(3)}:${y.toFixed(3)},setpts=(PTS-STARTPTS)/${sp.toFixed(3)}[v${i}]`).join(";")
	+ `;${segs.map((_, i) => `[v${i}]`).join("")}concat=n=${segs.length}:v=1[v]`;
const mp4 = join(work, "demo.mp4");
const ff = (args: string[]) => new Promise<void>((res, rej) => execFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 1 << 26 }, (e, _o, err) => (e ? rej(new Error(err)) : res())));
await ff(["-i", webm, "-filter_complex", filter, "-map", "[v]", "-r", "30", "-c:v", "libx264", "-preset", "slow", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4]);
const videoSeconds = segs.reduce((n, [x, y, sp]) => n + (y - x) / sp, 0);
const gif = join(work, "demo.gif");
await ff(["-i", mp4, "-vf", "fps=10,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=96:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle", gif]);
mkdirSync("docs", { recursive: true });
copyFileSync(mp4, "web/public/demo.mp4");
copyFileSync(gif, "docs/demo.gif");
log(`boot ${bootLen.toFixed(1)} s shown ${bootSpeed.toFixed(1)}× faster, ${fastParts.length - 1} waits at ${FF}×; video ≈ ${videoSeconds.toFixed(1)} s; mp4 ${(statSync(mp4).size / 1e6).toFixed(1)} MB, gif ${(statSync(gif).size / 1e6).toFixed(1)} MB`);
void readdirSync;
process.exit(0);
