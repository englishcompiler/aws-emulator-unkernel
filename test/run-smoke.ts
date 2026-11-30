// Run the AWS CLI calls of smoke.ts against a running bridge (or any endpoint):
//   node test/run-smoke.ts [~/.aws/emulator-unkernel]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { runCalls } from "./smoke.ts";
const dir = process.argv[2] ?? join(homedir(), ".aws", "emulator-unkernel");
const env = Object.fromEntries(readFileSync(join(dir, ".env"), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)));
const t = performance.now();
const r = await runCalls({ endpoint: env.AWS_ENDPOINT_URL, caFile: env.AWS_CA_BUNDLE }, (l) => console.log(l));
const ok = r.filter((x) => x.ok).length;
console.log(`${ok}/${r.length} calls ok in ${((performance.now() - t) / 1000).toFixed(1)}s (TLS verified against the emulator's ca.pem)`);
process.exit(ok === r.length ? 0 : 1);
