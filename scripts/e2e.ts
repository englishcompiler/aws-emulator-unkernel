// End to end in Chromium (Playwright), against a built site:
//   1. helper on this computer: AWS CLI, then RDS PostgreSQL and ElastiCache
//      Redis created by the CLI and used with real clients (pg, redis-cli)
//      at the port their Endpoint reports;
//   2. a databases tab: RDS calls go there (env.sh's AWS_ENDPOINT_URL_RDS),
//      its database is reached through the main tab;
//   3. tailcat: the main tab's address, used by a second helper (--tailcat)
//      for the AWS API and a database, and by plain "tailcat forward".
//
//   node scripts/e2e.ts [SITE_DIR=dist/site]      (needs aws, redis-cli, tailcat on PATH)

import { chromium, type Page } from "playwright";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

const SITE_DIR = process.argv[2] ?? "dist/site";
const PREVIEW = 5181, APP = 19397, WS = 19398, TC_APP = 19497;
const work = mkdtempSync(join(tmpdir(), "unaws-e2e-"));
const t0 = Date.now();
const log = (m: string) => console.log(`[e2e ${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${m}`);
const procs: ChildProcess[] = [];
let failures = 0;
const check = (ok: boolean, what: string) => { log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failures++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startProc(cmd: string, args: string[], waitFor: RegExp, name: string): Promise<{ p: ChildProcess; match: RegExpExecArray; out: () => string }> {
	const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
	procs.push(p);
	let all = "";
	return new Promise((res, rej) => {
		const on = (d: Buffer) => { all += d; const m = waitFor.exec(all); if (m) res({ p, match: m, out: () => all }); };
		p.stdout!.on("data", on); p.stderr!.on("data", on);
		p.on("exit", (c) => rej(new Error(`${name} exited ${c}: ${all.slice(-2000)}`)));
	});
}

const envOf = (dir: string) => Object.fromEntries(readFileSync(join(dir, ".env"), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
function aws(dir: string, args: string[]): Promise<{ ok: boolean; out: string }> {
	return new Promise((res) => execFile("aws", [...args, "--output", "json"], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...envOf(dir), AWS_PAGER: "", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" }, timeout: 120_000 },
		(e, out, err) => res({ ok: !e, out: e ? String(err || e.message) : out })));
}
const cmd = (c: string, args: string[], timeout = 30_000): Promise<{ ok: boolean; out: string }> =>
	new Promise((res) => execFile(c, args, { timeout }, (e, out, err) => res({ ok: !e, out: e ? String(err || e.message) : out })));

async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 120_000, every = 1000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await f().catch(() => null);
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await sleep(every);
	}
}

async function createPostgres(dir: string, id: string): Promise<number> {
	const r = await aws(dir, ["rds", "create-db-instance", "--db-instance-identifier", id, "--engine", "postgres", "--master-username", "app", "--master-user-password", "app-secret-1", "--db-instance-class", "db.t3.micro", "--allocated-storage", "20", "--db-name", "app"]);
	if (!r.ok) throw new Error(`create-db-instance: ${r.out}`);
	return until(`${id} available`, async () => {
		const d = JSON.parse((await aws(dir, ["rds", "describe-db-instances", "--db-instance-identifier", id])).out).DBInstances[0];
		return d.DBInstanceStatus === "available" && d.Endpoint?.Port;
	});
}
async function pgQuery(port: number, sql: string): Promise<string> {
	const c = new pg.Client({ host: "127.0.0.1", port, user: "app", password: "app-secret-1", database: "app", ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 30_000 });
	await c.connect();
	try { const r = await c.query(sql); return JSON.stringify(r.rows); } finally { await c.end(); }
}
const pageState = (p: Page) => p.evaluate(() => JSON.parse(JSON.stringify((globalThis as unknown as { unaws: { state: unknown } }).unaws.state)) as {
	phase: string; role: string; dbs: { id: string; port: number }[]; routes: { port: number; tab: string; label: string }[]; tabs: { role: string; info: { phase: string } }[];
	bridge: { connected: boolean; listening: Record<string, number> }; tailcat: { state: string; addr?: string; error?: string; helper: boolean }; problem?: string });

try {
	// ---------------------------------------------------------------- site + helper + browser
	await startProc(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "-c", "web/vite.config.ts", "--port", String(PREVIEW), "--strictPort", "--host", "127.0.0.1"], /Local:/, "vite preview");
	const site = `http://127.0.0.1:${PREVIEW}/`;
	const helperDir = join(work, "helper");
	const helper = await startProc(process.execPath, ["bridge/unaws-helper.mjs", "--no-open", "--dir", helperDir, "--page", site, "--port", String(APP), "--ws-port", String(WS)], /(http:\/\/\S+#bridge=\S+)/, "helper");
	log("site and helper up");
	const browser = await chromium.launch({ args: ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests"] });
	const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const main = await ctx.newPage();
	main.on("console", (m) => { if (/\[unaws\]/.test(m.text()) && /error|fail|route|database|tailcat|helper/i.test(m.text())) log(`main: ${m.text()}`); });
	await main.goto(helper.match[1]!);
	await until("main running", async () => (await pageState(main)).phase === "running", 240_000);
	await until("helper paired", async () => (await pageState(main)).bridge.connected, 30_000);
	log("main tab running and paired");

	// ---------------------------------------------------------------- 1. helper: API + databases
	const s3 = await aws(helperDir, ["s3api", "list-buckets"]);
	check(s3.ok, "AWS CLI through the helper");
	const pgPort = await createPostgres(helperDir, "app-db");
	log(`app-db available on port ${pgPort}`);
	await until("route for app-db", async () => (await pageState(main)).bridge.listening[String(pgPort)], 30_000);
	const rows = await pgQuery(pgPort, "select 41 + 1 as answer, current_user as who");
	check(/"answer":"?42"?/.test(rows), `PostgreSQL through the helper at 127.0.0.1:${pgPort}: ${rows}`);
	const cc = await aws(helperDir, ["elasticache", "create-cache-cluster", "--cache-cluster-id", "app-cache", "--engine", "redis", "--cache-node-type", "cache.t3.micro", "--num-cache-nodes", "1"]);
	check(cc.ok, "create-cache-cluster");
	const redisPort = await until("app-cache port", async () => {
		const d = JSON.parse((await aws(helperDir, ["elasticache", "describe-cache-clusters", "--show-cache-node-info"])).out).CacheClusters.find((x: { CacheClusterId: string }) => x.CacheClusterId === "app-cache");
		return d?.CacheClusterStatus === "available" && d.CacheNodes?.[0]?.Endpoint?.Port;
	});
	await until("route for app-cache", async () => (await pageState(main)).bridge.listening[String(redisPort)], 30_000);
	const r1 = await cmd("redis-cli", ["-h", "127.0.0.1", "-p", String(redisPort), "set", "greeting", "hello from unaws"]);
	const r2 = await cmd("redis-cli", ["-h", "127.0.0.1", "-p", String(redisPort), "get", "greeting"]);
	check(r1.ok && r2.out.trim() === "hello from unaws", `Redis through the helper at 127.0.0.1:${redisPort}: ${r2.out.trim()}`);

	// ---------------------------------------------------------------- 2. a databases tab
	const db = await ctx.newPage();
	await db.goto(`${site}?tab=db`);
	await until("db tab running", async () => (await pageState(db)).phase === "running", 240_000);
	check((await pageState(db)).role === "db", "second tab took the databases role");
	await until("main sees the db tab", async () => (await pageState(main)).routes.some((r) => r.port === 9296), 30_000);
	await until("helper env has the RDS endpoint", async () => /AWS_ENDPOINT_URL_RDS=/.test(readFileSync(join(helperDir, ".env"), "utf8")), 30_000);
	const envNow = envOf(helperDir);
	check(envNow.AWS_ENDPOINT_URL_RDS === `http://127.0.0.1:${(await pageState(main)).bridge.listening["9296"]}`, `env.sh: AWS_ENDPOINT_URL_RDS=${envNow.AWS_ENDPOINT_URL_RDS}`);
	const pg2 = await createPostgres(helperDir, "orders-db");
	const dbTabHasIt = await until("orders-db in the db tab", async () => (await pageState(db)).dbs.some((d) => d.id === "orders-db"), 30_000).catch(() => false);
	check(!!dbTabHasIt, "RDS create went to the databases tab");
	await until("route for orders-db", async () => (await pageState(main)).bridge.listening[String(pg2)], 30_000);
	await pgQuery(pg2, "create table t(x int)");
	await pgQuery(pg2, "insert into t values (7)");
	const rows2 = await pgQuery(pg2, "select sum(x) from t");
	check(/"sum(\(x\))?":"?7"?/.test(rows2), `PostgreSQL in the databases tab, via the main tab, port ${pg2}: ${rows2}`);
	const list = await aws(helperDir, ["rds", "describe-db-instances", "--query", "DBInstances[].DBInstanceIdentifier"]);
	log(`RDS from the app's view now: ${list.out.replace(/\s+/g, " ")}`);
	const ddb = await aws(helperDir, ["dynamodb", "list-tables"]);
	check(ddb.ok, "other services still go to the main tab");

	// ---------------------------------------------------------------- 3. tailcat
	await main.evaluate(() => { location.hash = "#/connect"; });
	await main.locator("button", { hasText: "Start tailcat" }).click();
	const tc = await until("tailcat ready", async () => { const s = (await pageState(main)).tailcat; if (s.state === "failed") throw new Error(s.error); return s.state === "ready" && s.addr; }, 90_000);
	log(`tailcat address: ${tc.slice(0, 16)}… (${tc.length} chars)`);
	const tcDir = join(work, "tc-helper");
	const tch = await startProc(process.execPath, ["bridge/unaws-helper.mjs", "--tailcat", tc, "--dir", tcDir, "--port", String(TC_APP)], /page ready/, "tailcat helper");
	await until("tc env", async () => /AWS_ENDPOINT_URL=/.test(readFileSync(join(tcDir, ".env"), "utf8")), 30_000);
	const tcEnv = envOf(tcDir);
	check(tcEnv.AWS_ENDPOINT_URL === `https://127.0.0.1:${TC_APP}`, `tailcat helper env: ${tcEnv.AWS_ENDPOINT_URL}`);
	const t1 = Date.now();
	const tcS3 = await aws(tcDir, ["dynamodb", "list-tables"]);
	check(tcS3.ok, `AWS CLI over tailcat (helper --tailcat) in ${Date.now() - t1} ms`);
	// Same machine as the first helper, so the database ports are taken: the tailcat helper picks free ones and says so.
	const tcPg = Number(await until("tailcat helper port for app-db", async () => /app-db: 127\.0\.0\.1:(\d+)/.exec(tch.out())?.[1], 30_000));
	const t2 = Date.now();
	const rows3 = await pgQuery(tcPg, "select 'over tailcat' as via").catch((e) => `error: ${e.message}`);
	check(/over tailcat/.test(rows3), `PostgreSQL over tailcat (helper --tailcat, local port ${tcPg}) in ${Date.now() - t2} ms: ${rows3}`);
	const tcRedis = Number(/app-cache: 127\.0\.0\.1:(\d+)/.exec(tch.out())?.[1]);
	const t3 = Date.now();
	const r3 = await cmd("redis-cli", ["-h", "127.0.0.1", "-p", String(tcRedis), "get", "greeting"], 60_000);
	check(r3.out.trim() === "hello from unaws", `Redis over tailcat (port ${tcRedis}) in ${Date.now() - t3} ms: ${r3.out.trim()}`);
	if (r3.out.trim() !== "hello from unaws") log(`tailcat helper said:\n${tch.out().slice(-1500)}`);
	const ver = await pgQuery(pgPort, "select version() as v").catch((e) => e.message);
	log(`engine: ${ver}`);
	const info = await cmd("redis-cli", ["-h", "127.0.0.1", "-p", String(redisPort), "info", "server"]);
	log(`redis: ${info.out.split("\n").filter((l) => /redis_version|redis_mode|os:/.test(l)).join(" ").trim()}`);
	// Plain tailcat forward, no helper: the AWS API on another local port.
	const fwdPort = 19597;
	const fwd = spawn("tailcat", ["forward", tc, `${fwdPort}:9297`], { stdio: "ignore" });
	procs.push(fwd);
	await sleep(4000);
	const caOnly = join(helperDir, "ca.pem");
	const plain = await new Promise<{ ok: boolean; out: string }>((res) => execFile("aws", ["s3api", "list-buckets", "--output", "json"], { env: { PATH: process.env.PATH, HOME: process.env.HOME, AWS_ENDPOINT_URL: `https://127.0.0.1:${fwdPort}`, AWS_CA_BUNDLE: caOnly, AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_DEFAULT_REGION: "us-east-1", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" }, timeout: 60_000 }, (e, out, err) => res({ ok: !e, out: e ? String(err) : out })));
	check(plain.ok, `AWS CLI over plain "tailcat forward" ${plain.ok ? "" : plain.out.slice(0, 300)}`);

	// The databases tab's routes show up on the tailcat helper too.
	const tcHelperPorts = await until("tailcat helper listening for orders-db", async () => (await pageState(main)).tailcat.helper, 10_000).catch(() => false);
	check(!!tcHelperPorts, "main tab knows a helper is connected over tailcat");

	await main.screenshot({ path: join(work, "connect.png"), fullPage: true });
	log(`screenshot: ${join(work, "connect.png")}`);
	await browser.close();
} catch (e) {
	failures++;
	log(`FAIL ${(e as Error).stack ?? e}`);
} finally {
	for (const p of procs) p.kill();
	log(failures ? `${failures} failure(s)` : "all passed");
	process.exit(failures ? 1 : 0);
}
