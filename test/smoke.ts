// AWS CLI calls against an emulator endpoint: the trace's warm set and the
// smoke test. Each is [description, args]; run with --endpoint-url etc.

import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A suffix per run: resources persist across reloads (auto-save), so a second
// run against the same tab must not collide with the first.
const RUN = Date.now().toString(36);
export const CALLS: [string, string[]][] = [
	["sts get-caller-identity", ["sts", "get-caller-identity"]],
	["s3 mb", ["s3", "mb", `s3://demo-${RUN}`]],
	["s3 cp up", ["s3", "cp", "@FILE", `s3://demo-${RUN}/hello.txt`]],
	["s3 ls", ["s3", "ls", `s3://demo-${RUN}/`]],
	["s3 cp down", ["s3", "cp", `s3://demo-${RUN}/hello.txt`, "-"]],
	["dynamodb create-table", ["dynamodb", "create-table", "--table-name", `demo-${RUN}`, "--attribute-definitions", "AttributeName=pk,AttributeType=S", "--key-schema", "AttributeName=pk,KeyType=HASH", "--billing-mode", "PAY_PER_REQUEST"]],
	["dynamodb wait table-exists", ["dynamodb", "wait", "table-exists", "--table-name", `demo-${RUN}`]],
	["dynamodb put-item", ["dynamodb", "put-item", "--table-name", `demo-${RUN}`, "--item", '{"pk":{"S":"a"},"v":{"N":"1"}}']],
	["dynamodb get-item", ["dynamodb", "get-item", "--table-name", `demo-${RUN}`, "--key", '{"pk":{"S":"a"}}']],
	["dynamodb query", ["dynamodb", "query", "--table-name", `demo-${RUN}`, "--key-condition-expression", "pk = :p", "--expression-attribute-values", '{":p":{"S":"a"}}']],
	["sqs create-queue", ["sqs", "create-queue", "--queue-name", `demo-${RUN}`]],
	["sqs send-message", ["sqs", "send-message", "--queue-url", "@QUEUE", "--message-body", "hi"]],
	["sqs receive-message", ["sqs", "receive-message", "--queue-url", "@QUEUE"]],
	["sns create-topic", ["sns", "create-topic", "--name", `demo-${RUN}`]],
	["sns publish", ["sns", "publish", "--topic-arn", `arn:aws:sns:us-east-1:000000000000:demo-${RUN}`, "--message", "hi"]],
	["iam create-role", ["iam", "create-role", "--role-name", `demo-${RUN}`, "--assume-role-policy-document", '{"Version":"2012-10-17","Statement":[]}']],
	["secretsmanager create-secret", ["secretsmanager", "create-secret", "--name", `demo-${RUN}`, "--secret-string", "s3cr3t"]],
	["secretsmanager get-secret-value", ["secretsmanager", "get-secret-value", "--secret-id", `demo-${RUN}`]],
	["ssm put-parameter", ["ssm", "put-parameter", "--name", `/demo/${RUN}`, "--value", "v", "--type", "String"]],
	["ssm get-parameter", ["ssm", "get-parameter", "--name", `/demo/${RUN}`]],
	["kms create-key", ["kms", "create-key"]],
	["logs create-log-group", ["logs", "create-log-group", "--log-group-name", `demo-${RUN}`]],
	["events put-events", ["events", "put-events", "--entries", '[{"Source":"demo","DetailType":"d","Detail":"{}"}]']],
	["lambda list-functions", ["lambda", "list-functions"]],
	// Creating and invoking a function puts the emulator's function runtime in the warm pack.
	["lambda create-function", ["lambda", "create-function", "--function-name", `fn-${RUN}`, "--runtime", "python3.12", "--handler", "index.handler", "--role", "arn:aws:iam::000000000000:role/lambda", "--zip-file", "fileb://@ZIP"]],
	["lambda invoke", ["lambda", "invoke", "--function-name", `fn-${RUN}`, "--payload", '{"hello":"world"}', "--cli-binary-format", "raw-in-base64-out", "@OUT"]],
	// What the page's console calls when its service pages open (warm pack).
	["s3api list-buckets", ["s3api", "list-buckets"]],
	["s3api list-objects-v2", ["s3api", "list-objects-v2", "--bucket", `demo-${RUN}`, "--delimiter", "/"]],
	["dynamodb list-tables", ["dynamodb", "list-tables"]],
	["dynamodb describe-table + scan", ["dynamodb", "scan", "--table-name", `demo-${RUN}`, "--limit", "50"]],
	["sqs list-queues", ["sqs", "list-queues"]],
	["sqs get-queue-attributes", ["sqs", "get-queue-attributes", "--queue-url", "@QUEUE", "--attribute-names", "All"]],
	["sns list-topics", ["sns", "list-topics"]],
	["secretsmanager list-secrets", ["secretsmanager", "list-secrets"]],
	["ssm describe-parameters", ["ssm", "describe-parameters"]],
	["logs describe-log-groups", ["logs", "describe-log-groups"]],
	["logs describe-log-streams", ["logs", "describe-log-streams", "--log-group-name", `demo-${RUN}`]],
	// The sidebar's lists for the other services (warm pack).
	["ecr describe-repositories", ["ecr", "describe-repositories"]],
	["events list-event-buses", ["events", "list-event-buses"]],
	["kinesis list-streams", ["kinesis", "list-streams"]],
	["scheduler list-schedules", ["scheduler", "list-schedules"]],
	["stepfunctions list-state-machines", ["stepfunctions", "list-state-machines"]],
	["iam list-users", ["iam", "list-users"]],
	["iam list-roles", ["iam", "list-roles"]],
	["iam list-policies", ["iam", "list-policies", "--scope", "Local"]],
	["kms list-aliases", ["kms", "list-aliases"]],
	["cognito-idp list-user-pools", ["cognito-idp", "list-user-pools", "--max-results", "60"]],
	["acm list-certificates", ["acm", "list-certificates"]],
	["cloudwatch list-metrics", ["cloudwatch", "list-metrics"]],
	["cloudwatch describe-alarms", ["cloudwatch", "describe-alarms"]],
	["cloudformation describe-stacks", ["cloudformation", "describe-stacks"]],
	["apigateway get-rest-apis", ["apigateway", "get-rest-apis"]],
	["route53 list-hosted-zones", ["route53", "list-hosted-zones"]],
	["sesv2 list-email-identities", ["sesv2", "list-email-identities"]],
];

export interface CallResult { name: string; ok: boolean; ms: number; out: string }

export interface AwsEnv { endpoint: string; caFile: string }

function aws(args: string[], env: AwsEnv): Promise<{ ok: boolean; out: string }> {
	return new Promise((res) => {
		execFile("aws", [...args, "--endpoint-url", env.endpoint, "--output", "json"], {
			env: {
				PATH: process.env.PATH, HOME: process.env.HOME,
				AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_REGION: "us-east-1",
				AWS_CA_BUNDLE: env.caFile, AWS_EC2_METADATA_DISABLED: "true", AWS_PAGER: "",
				AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
			},
			timeout: 120_000,
		}, (err, stdout, stderr) => res({ ok: !err, out: (stdout + stderr).trim() }));
	});
}

/** Run CALLS in order against the endpoint; returns one result per call. */
export async function runCalls(env: AwsEnv, log: (l: string) => void = () => {}): Promise<CallResult[]> {
	const dir = mkdtempSync(join(tmpdir(), "awsemu-"));
	const file = join(dir, "hello.txt");
	writeFileSync(file, "hello from the browser\n");
	// A function zip, as the console's "New function" makes it.
	const zip = join(dir, "fn.zip"), out = join(dir, "invoke.json");
	execFileSync("python3", ["-I", "-c", "import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], 'w'); z.writestr('index.py', 'def handler(event, context):\\n    return {\"ok\": True, \"echo\": event}\\n'); z.close()", zip]);
	let queue = "";
	const results: CallResult[] = [];
	for (const [name, raw] of CALLS) {
		const args = raw.map((a) => (a === "@FILE" ? file : a === "@QUEUE" ? queue : a === "@OUT" ? out : a.replace("@ZIP", zip)));
		const t = performance.now();
		const r = await aws(args, env);
		const ms = performance.now() - t;
		if (name === "sqs create-queue" && r.ok) queue = JSON.parse(r.out).QueueUrl;
		results.push({ name, ok: r.ok, ms, out: r.out });
		log(`${r.ok ? "ok  " : "FAIL"} ${name} (${(ms / 1000).toFixed(2)}s)${r.ok ? "" : `: ${r.out.slice(0, 300)}`}`);
	}
	return results;
}
