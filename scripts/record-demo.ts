// Record the README's demo video against the live site, with real actions:
// a fresh browser boots unaws, the AWS CLI on this machine creates a bucket
// through the helper and it shows in the console, an ElastiCache Redis
// cluster is created and used with redis-cli at its Endpoint port, tailcat
// is started and a second helper reaches the tab through it, and Close UI.
// Captions and the terminal panel are drawn into the page (the output in it
// is the real output of the commands run).
//
//   npx playwright install chromium   (once)
//   node scripts/record-demo.ts [SITE_URL]     (needs aws, redis-cli, tailcat; TAILCAT=path)
//
// Writes docs/demo.gif and web/public/demo.mp4 (served by Pages). The first
// boot is sped up in the video; its caption shows the real elapsed time.

import { chromium, type Page } from "playwright";
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, copyFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SITE = process.argv[2] ?? "https://englishcompiler.github.io/unaws/";
const W = 1280, H = 720;
const work = mkdtempSync(join(tmpdir(), "demo-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.error(`[demo] ${m}`);

// ---------------------------------------------------------------- the bridge helper
const bridgeDir = join(work, "bridge");
const bridge = spawn(process.execPath, ["bridge/unaws-helper.mjs", "--no-open", "--dir", bridgeDir, "--page", SITE, "--port", "19297", "--ws-port", "19298"], { stdio: ["ignore", "ignore", "pipe"] });
const link = await new Promise<string>((res, rej) => {
	let err = "";
	bridge.stderr.on("data", (d) => { err += d; const m = /(https?:\/\/\S+#bridge=\S+)/.exec(err); if (m) res(m[1]!); });
	bridge.on("exit", (c) => rej(new Error(`bridge exited ${c}: ${err}`)));
});

function aws(args: string[], cwd?: string, dir = bridgeDir): Promise<string> {
	const env = Object.fromEntries(readFileSync(join(dir, ".env"), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)));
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
async function terminal(show: boolean, title = "Terminal · your laptop") {
	await page.evaluate(([v, ttl]) => {
		let t = document.getElementById("demo-term");
		if (!v) { t?.remove(); return; }
		if (!t) { t = document.createElement("div"); t.id = "demo-term"; t.innerHTML = `<div class="bar"><i></i><i></i><i></i>&nbsp; ${ttl}</div><pre></pre>`; document.body.append(t); }
	}, [show, title] as const);
}
const run = (cmd: string, args: string[], timeout = 60_000): Promise<string> =>
	new Promise((res) => execFile(cmd, args, { timeout }, (e, out, err) => res((out || err || String(e ?? "")).trim())));
async function termType(cmd: string) {
	for (let i = 0; i <= cmd.length; i += 4) {
		await page.evaluate(([c, n]) => { const pre = document.querySelector("#demo-term pre")!; const done = pre.getAttribute("data-done") ?? ""; pre.innerHTML = `${done}<span class="p">$ </span>${(c as string).slice(0, n as number)}▌`; }, [cmd, i] as const);
		await wait(22);
	}
	await page.evaluate(([c]) => { const pre = document.querySelector("#demo-term pre")!; const done = pre.getAttribute("data-done") ?? ""; pre.innerHTML = `${done}<span class="p">$ </span>${c}▌`; }, [cmd] as const);
}
async function termOut(cmd: string, out: string) {
	await page.evaluate(([c, o]) => {
		const pre = document.querySelector("#demo-term pre")!;
		const esc = (x: string) => x.replace(/[<&]/g, (ch) => (ch === "<" ? "&lt;" : "&amp;"));
		const done = (pre.getAttribute("data-done") ?? "") + `<span class="p">$ </span>${esc(c!)}\n<span class="o">${esc(o!)}</span>\n`;
		pre.setAttribute("data-done", done); pre.innerHTML = done;
	}, [cmd, out]);
}
/** Waiting stretches (a CLI call, a first-touch operation) are played 6× faster, with a badge saying so. */
const FF = 6;
const ffwd: [number, number][] = [];
async function fast<T>(p: Promise<T> | (() => Promise<T>)): Promise<T> {
	await page.evaluate(() => { const c = document.getElementById("demo-cap"); if (c && !c.querySelector(".ff")) c.insertAdjacentHTML("afterbegin", `<span class="ff" style="float:right;margin-left:12px;font-size:13px;color:#ffd666">⏩ 6×</span>`); });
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
await caption("unaws: open one URL, the real AWS Emulator boots in your browser", "Linux in WebAssembly (unkernel) · nothing to install · no AWS account");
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
await wait(1200);
marks.s3 = at();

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
await wait(1500);
marks.db = at();
await terminal(false);

// Databases: an ElastiCache Redis cluster, used with redis-cli at its Endpoint port.
await caption("Real databases, at their own ports", "RDS and ElastiCache start engines in the tab · the helper opens the same port on your laptop");
await terminal(true);
await clickText(".sidebar a.svc-link", "ElastiCache");
const c3 = "aws elasticache create-cache-cluster --cache-cluster-id cache --engine redis --cache-node-type cache.t3.micro --num-cache-nodes 1";
await termType(c3);
await termOut(c3, await fast(aws(["elasticache", "create-cache-cluster", "--cache-cluster-id", "cache", "--engine", "redis", "--cache-node-type", "cache.t3.micro", "--num-cache-nodes", "1", "--query", "CacheCluster.CacheClusterStatus"])));
const port = await fast(async () => {
	for (let i = 0; i < 60; i++) {
		const out = await aws(["elasticache", "describe-cache-clusters", "--show-cache-node-info", "--query", "CacheClusters[0].[CacheClusterStatus,CacheNodes[0].Endpoint.Port]"]);
		const [st, p] = out.split(/\s+/);
		if (st === "available" && Number(p)) {
			for (let j = 0; j < 40 && (await run("redis-cli", ["-p", p, "ping"], 5000)) !== "PONG"; j++) await wait(250);   // the helper's route is up
			return Number(p);
		}
		await wait(500);
	}
	throw new Error("cache cluster not available");
});
const c4 = "aws elasticache describe-cache-clusters --show-cache-node-info --query 'CacheClusters[0].CacheNodes[0].Endpoint'";
await termType(c4);
await termOut(c4, await aws(["elasticache", "describe-cache-clusters", "--show-cache-node-info", "--query", "CacheClusters[0].CacheNodes[0].Endpoint"]));
// Show the new cluster in the console (re-open the page: it lists on open).
await page.evaluate(() => { location.hash = "#/elasticache/clusters"; });
await page.evaluate(() => { location.hash = "#/elasticache"; });
await fast(page.locator(".page td", { hasText: "cache" }).first().waitFor({ timeout: 15_000 }).catch(() => {}));
const c5 = `redis-cli -p ${port} set greeting "hello from my laptop"`;
await termType(c5);
await termOut(c5, await run("redis-cli", ["-p", String(port), "set", "greeting", "hello from my laptop"]));
const c6 = `redis-cli -p ${port} get greeting`;
await termType(c6);
await termOut(c6, await run("redis-cli", ["-p", String(port), "get", "greeting"]));
await caption("Real databases, at their own ports", "RDS (PostgreSQL, MySQL) works the same way · all over the one connection the tab already has");
await wait(2000);
marks.tc = at();
await terminal(false);

// tailcat: the tab becomes reachable from anywhere, no account; a second helper uses it.
await caption("Apps elsewhere: tailcat, no account", "the tab becomes a tailcat server · its address is the key");
await page.evaluate(() => { location.hash = "#/connect"; });
await page.locator("#m-tailcat").waitFor();
await page.evaluate(() => document.getElementById("m-tailcat")?.scrollIntoView({ block: "start" }));
await wait(500);
await page.locator("button", { hasText: "Start tailcat" }).click();
const addr = await fast(async () => {
	for (let i = 0; i < 120; i++) {
		const a = await page.evaluate(() => (globalThis as unknown as { unaws: { state: { tailcat: { state: string; addr?: string } } } }).unaws.state.tailcat);
		if (a.state === "ready" && a.addr) return a.addr;
		if (a.state === "failed") throw new Error("tailcat failed");
		await wait(250);
	}
	throw new Error("tailcat not ready");
});
await page.evaluate(() => document.getElementById("m-tailcat")?.scrollIntoView({ block: "start" }));
await wait(900);
await terminal(true, "Terminal · any machine (here: a second helper on this laptop)");
const tcDir = join(work, "tc");
const short = `${addr.slice(0, 14)}…`;
const c7 = `npx github:englishcompiler/unaws --tailcat ${short}`;
await termType(c7);
const tcHelper = spawn("npx", ["-y", "github:englishcompiler/unaws", "--tailcat", addr, "--tailcat-bin", process.env.TAILCAT ?? "tailcat", "--dir", tcDir, "--port", "19397"], { stdio: ["ignore", "ignore", "pipe"] });
const ready = await fast(new Promise<string>((res, rej) => {
	let err = "";
	tcHelper.stderr.on("data", (d) => { err += d; const m = /\[unaws\] page ready[^\n]*/.exec(err); if (m) res(m[0]); });
	tcHelper.on("exit", (c) => rej(new Error(`tailcat helper exited ${c}: ${err}`)));
}));
await termOut(c7, ready.replace(/; endpoint/, "\n[unaws] endpoint"));
const c8 = "aws s3 ls";
await termType(c8);
await termOut(c8, await fast(aws(["s3", "ls"], undefined, tcDir)));
await caption("Apps elsewhere: tailcat, no account", "env files and every database port too, over one tailcat connection");
await wait(2000);
marks.close = at();
await terminal(false);
tcHelper.kill();

// Close UI.
await caption("Close the UI for speed", "one status line left · the emulator keeps running · remembered for next time");
await wait(900);
await page.locator(".topbar button", { hasText: "Close UI" }).click();
await wait(2000);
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
const shown = (a: number, b: number) => segs.reduce((n, [x, y, sp]) => n + Math.max(0, Math.min(y, b) - Math.max(x, a)) / sp, 0);
log(`video seconds: boot→s3 ${shown(0, marks.s3!).toFixed(1)}, s3 ${shown(marks.s3!, marks.db!).toFixed(1)}, databases ${shown(marks.db!, marks.tc!).toFixed(1)}, tailcat ${shown(marks.tc!, marks.close!).toFixed(1)}, close ${shown(marks.close!, marks.end!).toFixed(1)}`);
log(`boot ${bootLen.toFixed(1)} s shown ${bootSpeed.toFixed(1)}× faster, ${fastParts.length - 1} waits at ${FF}×; video ≈ ${videoSeconds.toFixed(1)} s; mp4 ${(statSync(mp4).size / 1e6).toFixed(1)} MB, gif ${(statSync(gif).size / 1e6).toFixed(1)} MB`);
void readdirSync;
process.exit(0);
