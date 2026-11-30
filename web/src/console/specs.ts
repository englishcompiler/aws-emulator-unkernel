// Declarative service specs for the generic console pages (generic.ts):
// resource kinds with list / describe / create / delete, actions on an
// item, and child kinds (rules of a bus, users of a pool...). Also the
// sidebar tree's lists for every service, hand-written pages included.

import { AwsClient, restJson, queryResult, xmlAll, xmlText, xmlList, xmlToObj } from "./client.ts";

const ACCOUNT = "000000000000", REGION = "us-east-1";

export interface Item { id: string; name: string; cols?: Record<string, string> }
export interface Field {
	name: string; label: string; placeholder?: string; value?: string; required?: boolean;
	type?: "text" | "textarea" | "json" | "select" | "password" | "number"; options?: string[];
}
type V = Record<string, string>;
export interface Action { label: string; fields?: Field[]; danger?: boolean; run(c: AwsClient, id: string, v: V, parent?: string): Promise<unknown> }
export interface Kind {
	id: string; title: string; singular: string; icon: string;
	hint?: string;
	columns?: string[];
	list(c: AwsClient, parent?: string): Promise<Item[]>;
	create?: { fields: Field[]; run(c: AwsClient, v: V, parent?: string): Promise<unknown> };
	describe?(c: AwsClient, id: string, parent?: string): Promise<unknown>;
	remove?(c: AwsClient, id: string, parent?: string): Promise<unknown>;
	removeLabel?: string;
	actions?: Action[];
	children?: Kind[];
	/** Which items the sidebar shows (default: all). */
	tree?: (items: Item[]) => Item[];
}
export interface Spec { kinds: Kind[] }

// ---------------------------------------------------------------- protocol helpers
const j = <T = Record<string, unknown>>(c: AwsClient, service: string, prefix: string, version: "1.0" | "1.1") =>
	(op: string, input: unknown = {}) => c.json<T & Record<string, unknown>>(service, `${prefix}.${op}`, input, version);
const q = (c: AwsClient, service: string, version: string) =>
	async (action: string, params: Record<string, string> = {}) => queryResult(await c.query(service, action, version, params));
const arr = <T = Record<string, unknown>>(x: unknown): T[] => (Array.isArray(x) ? x : x === undefined || x === "" ? [] : [x]) as T[];
const s = (x: unknown) => (x === undefined || x === null ? "" : typeof x === "object" ? JSON.stringify(x) : String(x));
const when = (x: unknown) => { if (x === undefined || x === "") return ""; const n = Number(x); const d = isNaN(n) ? new Date(String(x)) : new Date(n < 1e12 ? n * 1000 : n); return isNaN(+d) ? s(x) : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); };
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const unb64 = (b: string) => { try { return new TextDecoder().decode(Uint8Array.from(atob(b), (ch) => ch.charCodeAt(0))); } catch { return b; } };
/** A query-protocol list: <Things><Thing/>…</Things> (or <member>), one or many. */
const listOf = (x: unknown, tag: string): Record<string, unknown>[] => Array.isArray(x) ? x : arr((x as Record<string, unknown> | undefined)?.[tag]);
const endpoint = (e: unknown) => { const o = e as Record<string, unknown> | undefined; return o?.Port ? `${s(o.Address) || "127.0.0.1"}:${s(o.Port)}` : ""; };
const parseJson = (t: string, what: string) => { try { return JSON.parse(t || "{}"); } catch { throw new Error(`${what} is not valid JSON`); } };

// ---------------------------------------------------------------- a tiny zip writer (Lambda code)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (d: Uint8Array) => { let c = 0xffffffff; for (const b of d) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** One stored (uncompressed) file in a zip archive. */
export function zipOne(name: string, text: string): Uint8Array {
	const n = new TextEncoder().encode(name), d = new TextEncoder().encode(text), crc = crc32(d);
	const local = new DataView(new ArrayBuffer(30)), central = new DataView(new ArrayBuffer(46)), end = new DataView(new ArrayBuffer(22));
	local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint32(14, crc, true); local.setUint32(18, d.length, true); local.setUint32(22, d.length, true); local.setUint16(26, n.length, true);
	central.setUint32(0, 0x02014b50, true); central.setUint16(4, 20, true); central.setUint16(6, 20, true); central.setUint32(16, crc, true); central.setUint32(20, d.length, true); central.setUint32(24, d.length, true); central.setUint16(28, n.length, true); central.setUint32(38, 0o100644 << 16, true);
	const cdOff = 30 + n.length + d.length, cdLen = 46 + n.length;
	end.setUint32(0, 0x06054b50, true); end.setUint16(8, 1, true); end.setUint16(10, 1, true); end.setUint32(12, cdLen, true); end.setUint32(16, cdOff, true);
	const parts = [new Uint8Array(local.buffer), n, d, new Uint8Array(central.buffer), n, new Uint8Array(end.buffer)];
	const out = new Uint8Array(parts.reduce((x, p) => x + p.length, 0));
	let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}
const bytesB64 = (u: Uint8Array) => { let x = ""; for (const b of u) x += String.fromCharCode(b); return btoa(x); };

const LAMBDA_CODE: Record<string, [file: string, handler: string, code: string]> = {
	"python3.12": ["index.py", "index.handler", "def handler(event, context):\n    return {\"ok\": True, \"echo\": event}\n"],
	"nodejs20.x": ["index.mjs", "index.handler", "export const handler = async (event) => ({ ok: true, echo: event });\n"],
};

// ---------------------------------------------------------------- specs
export const SPECS: Record<string, Spec> = {
	events: { kinds: [{
		id: "buses", title: "Event buses", singular: "event bus", icon: "🚌", columns: ["ARN"],
		list: async (c) => arr<{ Name: string; Arn: string }>((await j(c, "events", "AWSEvents", "1.1")("ListEventBuses", { Limit: 100 })).EventBuses).map((b) => ({ id: b.Name, name: b.Name, cols: { ARN: b.Arn } })),
		create: { fields: [{ name: "Name", label: "Name", required: true, placeholder: "orders" }], run: (c, v) => j(c, "events", "AWSEvents", "1.1")("CreateEventBus", { Name: v.Name }) },
		describe: (c, id) => j(c, "events", "AWSEvents", "1.1")("DescribeEventBus", { Name: id }),
		remove: (c, id) => j(c, "events", "AWSEvents", "1.1")("DeleteEventBus", { Name: id }),
		actions: [{ label: "Put event", fields: [{ name: "Source", label: "Source", value: "my.app", required: true }, { name: "DetailType", label: "Detail type", value: "OrderPlaced", required: true }, { name: "Detail", label: "Detail (JSON)", type: "json", value: "{\n  \"orderId\": 1\n}" }],
			run: (c, id, v) => j(c, "events", "AWSEvents", "1.1")("PutEvents", { Entries: [{ EventBusName: id, Source: v.Source, DetailType: v.DetailType, Detail: JSON.stringify(parseJson(v.Detail!, "Detail")) }] }) }],
		children: [{
			id: "rules", title: "Rules", singular: "rule", icon: "📐", columns: ["State", "Pattern / schedule"],
			list: async (c, bus) => arr<Record<string, string>>((await j(c, "events", "AWSEvents", "1.1")("ListRules", { EventBusName: bus, Limit: 100 })).Rules).map((r) => ({ id: r.Name!, name: r.Name!, cols: { State: r.State ?? "", "Pattern / schedule": r.EventPattern ?? r.ScheduleExpression ?? "" } })),
			create: { fields: [{ name: "Name", label: "Name", required: true }, { name: "EventPattern", label: "Event pattern (JSON)", type: "json", value: "{\n  \"source\": [\"my.app\"]\n}" }],
				run: (c, v, bus) => j(c, "events", "AWSEvents", "1.1")("PutRule", { Name: v.Name, EventBusName: bus, EventPattern: JSON.stringify(parseJson(v.EventPattern!, "Event pattern")) }) },
			describe: async (c, id, bus) => ({ ...(await j(c, "events", "AWSEvents", "1.1")("DescribeRule", { Name: id, EventBusName: bus })), Targets: (await j(c, "events", "AWSEvents", "1.1")("ListTargetsByRule", { Rule: id, EventBusName: bus })).Targets }),
			remove: async (c, id, bus) => {
				const t = arr<{ Id: string }>((await j(c, "events", "AWSEvents", "1.1")("ListTargetsByRule", { Rule: id, EventBusName: bus })).Targets);
				if (t.length) await j(c, "events", "AWSEvents", "1.1")("RemoveTargets", { Rule: id, EventBusName: bus, Ids: t.map((x) => x.Id) });
				return j(c, "events", "AWSEvents", "1.1")("DeleteRule", { Name: id, EventBusName: bus });
			},
			actions: [{ label: "Add target", fields: [{ name: "Arn", label: "Target ARN (queue, topic, function…)", required: true, placeholder: `arn:aws:sqs:${REGION}:${ACCOUNT}:my-queue` }],
				run: (c, id, v, bus) => j(c, "events", "AWSEvents", "1.1")("PutTargets", { Rule: id, EventBusName: bus, Targets: [{ Id: `t${Date.now().toString(36)}`, Arn: v.Arn }] }) }],
		}],
	}] },

	kinesis: { kinds: [{
		id: "streams", title: "Streams", singular: "stream", icon: "🌊", columns: ["Status", "Created"],
		list: async (c) => arr<Record<string, unknown>>((await j(c, "kinesis", "Kinesis_20131202", "1.1")("ListStreams", { Limit: 100 })).StreamSummaries).map((x) => ({ id: s(x.StreamName), name: s(x.StreamName), cols: { Status: s(x.StreamStatus), Created: when(x.StreamCreationTimestamp) } })),
		create: { fields: [{ name: "StreamName", label: "Name", required: true }, { name: "ShardCount", label: "Shards", type: "number", value: "1" }],
			run: (c, v) => j(c, "kinesis", "Kinesis_20131202", "1.1")("CreateStream", { StreamName: v.StreamName, ShardCount: Number(v.ShardCount || 1) }) },
		describe: (c, id) => j(c, "kinesis", "Kinesis_20131202", "1.1")("DescribeStreamSummary", { StreamName: id }),
		remove: (c, id) => j(c, "kinesis", "Kinesis_20131202", "1.1")("DeleteStream", { StreamName: id, EnforceConsumerDeletion: true }),
		actions: [
			{ label: "Put record", fields: [{ name: "PartitionKey", label: "Partition key", value: "key-1", required: true }, { name: "Data", label: "Data", type: "textarea", value: "{\"hello\": \"world\"}" }],
				run: (c, id, v) => j(c, "kinesis", "Kinesis_20131202", "1.1")("PutRecord", { StreamName: id, PartitionKey: v.PartitionKey, Data: b64(v.Data ?? "") }) },
			{ label: "Read records", run: async (c, id) => {
				const k = j(c, "kinesis", "Kinesis_20131202", "1.1");
				const shards = arr<{ ShardId: string }>((await k("ListShards", { StreamName: id })).Shards);
				const out: { shard: string; sequence: string; partitionKey: string; data: string; arrived: string }[] = [];
				for (const sh of shards.slice(0, 4)) {
					const { ShardIterator } = await k("GetShardIterator", { StreamName: id, ShardId: sh.ShardId, ShardIteratorType: "TRIM_HORIZON" });
					const recs = arr<Record<string, unknown>>((await k("GetRecords", { ShardIterator, Limit: 25 })).Records);
					for (const r of recs) out.push({ shard: sh.ShardId, sequence: s(r.SequenceNumber), partitionKey: s(r.PartitionKey), data: unb64(s(r.Data)), arrived: when(r.ApproximateArrivalTimestamp) });
				}
				return out.length ? out : "No records yet.";
			} },
		],
	}] },

	scheduler: { kinds: [{
		id: "schedules", title: "Schedules", singular: "schedule", icon: "⏰", columns: ["Group", "State"],
		list: async (c) => arr<Record<string, string>>((await restJson(c, "scheduler", "GET", "/schedules")).Schedules).map((x) => ({ id: x.Name!, name: x.Name!, cols: { Group: x.GroupName ?? "", State: x.State ?? "" } })),
		create: { fields: [{ name: "Name", label: "Name", required: true }, { name: "ScheduleExpression", label: "Expression", value: "rate(5 minutes)", required: true }, { name: "Arn", label: "Target ARN", required: true, placeholder: `arn:aws:sqs:${REGION}:${ACCOUNT}:my-queue` }, { name: "Input", label: "Input (JSON)", type: "json", value: "{}" }],
			run: async (c, v) => restJson(c, "scheduler", "POST", `/schedules/${encodeURIComponent(v.Name!)}`, { ScheduleExpression: v.ScheduleExpression, FlexibleTimeWindow: { Mode: "OFF" }, Target: { Arn: v.Arn, RoleArn: await ensureRole(c, "aws-emulator-scheduler", "scheduler.amazonaws.com"), Input: v.Input || "{}" } }) },
		describe: (c, id) => restJson(c, "scheduler", "GET", `/schedules/${encodeURIComponent(id)}`),
		remove: (c, id) => restJson(c, "scheduler", "DELETE", `/schedules/${encodeURIComponent(id)}`),
	}] },

	lambda: { kinds: [{
		id: "functions", title: "Functions", singular: "function", icon: "λ", columns: ["Runtime", "Handler", "Modified"],
		hint: "New functions get a small handler that echoes its event; invoke them with any JSON.",
		list: async (c) => arr<Record<string, string>>((await restJson(c, "lambda", "GET", "/2015-03-31/functions/")).Functions).map((f) => ({ id: f.FunctionName!, name: f.FunctionName!, cols: { Runtime: f.Runtime ?? "", Handler: f.Handler ?? "", Modified: when(f.LastModified) } })),
		create: { fields: [{ name: "FunctionName", label: "Name", required: true }, { name: "Runtime", label: "Runtime", type: "select", options: Object.keys(LAMBDA_CODE) }],
			run: (c, v) => {
				const [file, handler, code] = LAMBDA_CODE[v.Runtime!] ?? LAMBDA_CODE["python3.12"]!;
				return restJson(c, "lambda", "POST", "/2015-03-31/functions", { FunctionName: v.FunctionName, Runtime: v.Runtime, Handler: handler, Role: `arn:aws:iam::${ACCOUNT}:role/lambda`, Code: { ZipFile: bytesB64(zipOne(file, code)) } });
			} },
		describe: (c, id) => restJson(c, "lambda", "GET", `/2015-03-31/functions/${encodeURIComponent(id)}/configuration`),
		remove: (c, id) => restJson(c, "lambda", "DELETE", `/2015-03-31/functions/${encodeURIComponent(id)}`),
		actions: [{ label: "Invoke", fields: [{ name: "Payload", label: "Event (JSON)", type: "json", value: "{\n  \"hello\": \"world\"\n}" }],
			run: async (c, id, v) => {
				const r = await c.send({ service: "lambda", method: "POST", path: `/2015-03-31/functions/${encodeURIComponent(id)}/invocations`, headers: { "content-type": "application/json" }, body: JSON.stringify(parseJson(v.Payload!, "Event")) });
				const body = r.text();
				let parsed: unknown = body; try { parsed = JSON.parse(body); } catch {}
				return { status: r.status, functionError: r.headers["x-amz-function-error"] ?? null, response: parsed };
			} }],
	}] },

	stepfunctions: { kinds: [{
		id: "machines", title: "State machines", singular: "state machine", icon: "🔀", columns: ["Type", "Created"],
		list: async (c) => arr<Record<string, unknown>>((await j(c, "states", "AWSStepFunctions", "1.0")("ListStateMachines", { maxResults: 100 })).stateMachines).map((m) => ({ id: s(m.name), name: s(m.name), cols: { Type: s(m.type), Created: when(m.creationDate) } })),
		create: { fields: [{ name: "name", label: "Name", required: true }, { name: "definition", label: "Definition (Amazon States Language)", type: "json", value: JSON.stringify({ StartAt: "Hello", States: { Hello: { Type: "Pass", Result: { hello: "world" }, End: true } } }, null, 2) }],
			run: (c, v) => j(c, "states", "AWSStepFunctions", "1.0")("CreateStateMachine", { name: v.name, definition: JSON.stringify(parseJson(v.definition!, "Definition")), roleArn: `arn:aws:iam::${ACCOUNT}:role/stepfunctions` }) },
		describe: (c, id) => j(c, "states", "AWSStepFunctions", "1.0")("DescribeStateMachine", { stateMachineArn: smArn(id) }),
		remove: (c, id) => j(c, "states", "AWSStepFunctions", "1.0")("DeleteStateMachine", { stateMachineArn: smArn(id) }),
		actions: [{ label: "Start execution", fields: [{ name: "input", label: "Input (JSON)", type: "json", value: "{}" }],
			run: (c, id, v) => j(c, "states", "AWSStepFunctions", "1.0")("StartExecution", { stateMachineArn: smArn(id), input: JSON.stringify(parseJson(v.input!, "Input")) }) }],
		children: [{
			id: "executions", title: "Executions", singular: "execution", icon: "▶️", columns: ["Status", "Started"],
			list: async (c, m) => arr<Record<string, unknown>>((await j(c, "states", "AWSStepFunctions", "1.0")("ListExecutions", { stateMachineArn: smArn(m!), maxResults: 50 })).executions).map((e) => ({ id: s(e.name), name: s(e.name), cols: { Status: s(e.status), Started: when(e.startDate) } })),
			describe: (c, id, m) => j(c, "states", "AWSStepFunctions", "1.0")("DescribeExecution", { executionArn: `arn:aws:states:${REGION}:${ACCOUNT}:execution:${m}:${id}` }),
		}],
	}] },

	iam: { kinds: [
		{
			id: "users", title: "Users", singular: "user", icon: "👤", columns: ["ARN", "Created"],
			list: async (c) => arr<Record<string, string>>((await q(c, "iam", "2010-05-08")("ListUsers")).Users).map((u) => ({ id: u.UserName!, name: u.UserName!, cols: { ARN: u.Arn ?? "", Created: when(u.CreateDate) } })),
			create: { fields: [{ name: "UserName", label: "User name", required: true }], run: (c, v) => q(c, "iam", "2010-05-08")("CreateUser", { UserName: v.UserName! }) },
			describe: async (c, id) => ({ ...(await q(c, "iam", "2010-05-08")("GetUser", { UserName: id })).User as object, AttachedPolicies: (await q(c, "iam", "2010-05-08")("ListAttachedUserPolicies", { UserName: id })).AttachedPolicies }),
			remove: async (c, id) => {
				const iam = q(c, "iam", "2010-05-08");
				for (const k of arr<Record<string, string>>((await iam("ListAccessKeys", { UserName: id })).AccessKeyMetadata)) await iam("DeleteAccessKey", { UserName: id, AccessKeyId: k.AccessKeyId! });
				for (const p of arr<Record<string, string>>((await iam("ListAttachedUserPolicies", { UserName: id })).AttachedPolicies)) await iam("DetachUserPolicy", { UserName: id, PolicyArn: p.PolicyArn! });
				return iam("DeleteUser", { UserName: id });
			},
			actions: [{ label: "Attach policy", fields: [{ name: "PolicyArn", label: "Policy ARN", required: true, value: "arn:aws:iam::aws:policy/ReadOnlyAccess" }], run: (c, id, v) => q(c, "iam", "2010-05-08")("AttachUserPolicy", { UserName: id, PolicyArn: v.PolicyArn! }) }],
			children: [{
				id: "keys", title: "Access keys", singular: "access key", icon: "🔐", columns: ["Status", "Created"],
				list: async (c, u) => arr<Record<string, string>>((await q(c, "iam", "2010-05-08")("ListAccessKeys", { UserName: u! })).AccessKeyMetadata).map((k) => ({ id: k.AccessKeyId!, name: k.AccessKeyId!, cols: { Status: k.Status ?? "", Created: when(k.CreateDate) } })),
				create: { fields: [], run: async (c, _v, u) => (await q(c, "iam", "2010-05-08")("CreateAccessKey", { UserName: u! })).AccessKey },
				remove: (c, id, u) => q(c, "iam", "2010-05-08")("DeleteAccessKey", { UserName: u!, AccessKeyId: id }),
			}],
		},
		{
			id: "roles", title: "Roles", singular: "role", icon: "🎭", columns: ["Path", "Created"],
			list: async (c) => arr<Record<string, string>>((await q(c, "iam", "2010-05-08")("ListRoles")).Roles).map((r) => ({ id: r.RoleName!, name: r.RoleName!, cols: { Path: r.Path ?? "", Created: when(r.CreateDate) } })),
			create: { fields: [{ name: "RoleName", label: "Role name", required: true }, { name: "Trust", label: "Trusted service", value: "lambda.amazonaws.com" }],
				run: (c, v) => q(c, "iam", "2010-05-08")("CreateRole", { RoleName: v.RoleName!, AssumeRolePolicyDocument: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: v.Trust || "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }] }) }) },
			describe: async (c, id) => (await q(c, "iam", "2010-05-08")("GetRole", { RoleName: id })).Role,
			remove: (c, id) => q(c, "iam", "2010-05-08")("DeleteRole", { RoleName: id }),
		},
		{
			id: "policies", title: "Policies", singular: "policy", icon: "📃", hint: "Customer-managed policies (AWS-managed ones are attachable by ARN).", columns: ["ARN", "Attachments"],
			list: async (c) => arr<Record<string, string>>((await q(c, "iam", "2010-05-08")("ListPolicies", { Scope: "Local" })).Policies).map((p) => ({ id: p.PolicyName!, name: p.PolicyName!, cols: { ARN: p.Arn ?? "", Attachments: p.AttachmentCount ?? "0" } })),
			create: { fields: [{ name: "PolicyName", label: "Name", required: true }, { name: "PolicyDocument", label: "Document (JSON)", type: "json", value: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "s3:GetObject", Resource: "*" }] }, null, 2) }],
				run: (c, v) => q(c, "iam", "2010-05-08")("CreatePolicy", { PolicyName: v.PolicyName!, PolicyDocument: JSON.stringify(parseJson(v.PolicyDocument!, "Document")) }) },
			describe: async (c, id) => (await q(c, "iam", "2010-05-08")("GetPolicy", { PolicyArn: `arn:aws:iam::${ACCOUNT}:policy/${id}` })).Policy,
			remove: (c, id) => q(c, "iam", "2010-05-08")("DeletePolicy", { PolicyArn: `arn:aws:iam::${ACCOUNT}:policy/${id}` }),
		},
	] },

	kms: { kinds: [{
		id: "keys", title: "Keys", singular: "key", icon: "🗝️", columns: ["Alias", "Description", "State"],
		list: async (c) => {
			const k = j(c, "kms", "TrentService", "1.1");
			const [keys, aliases] = await Promise.all([k("ListKeys", { Limit: 100 }), k("ListAliases", { Limit: 100 })]);
			const alias = new Map(arr<Record<string, string>>(aliases.Aliases).filter((a) => a.TargetKeyId).map((a) => [a.TargetKeyId!, a.AliasName!]));
			const out: Item[] = [];
			for (const key of arr<Record<string, string>>(keys.Keys)) {
				const m = (await k("DescribeKey", { KeyId: key.KeyId })).KeyMetadata as Record<string, string>;
				if (m.KeyManager === "AWS") continue;
				out.push({ id: key.KeyId!, name: alias.get(key.KeyId!)?.replace(/^alias\//, "") || m.Description || `${key.KeyId!.slice(0, 8)}…`, cols: { Alias: alias.get(key.KeyId!) ?? "", Description: m.Description ?? "", State: m.KeyState ?? "" } });
			}
			return out;
		},
		create: { fields: [{ name: "Description", label: "Description", placeholder: "app data key" }, { name: "Alias", label: "Alias (optional)", placeholder: "my-key" }],
			run: async (c, v) => {
				const k = j(c, "kms", "TrentService", "1.1");
				const r = await k("CreateKey", { Description: v.Description ?? "" });
				if (v.Alias) await k("CreateAlias", { AliasName: `alias/${v.Alias.replace(/^alias\//, "")}`, TargetKeyId: (r.KeyMetadata as Record<string, string>).KeyId });
				return r;
			} },
		describe: (c, id) => j(c, "kms", "TrentService", "1.1")("DescribeKey", { KeyId: id }),
		remove: (c, id) => j(c, "kms", "TrentService", "1.1")("ScheduleKeyDeletion", { KeyId: id, PendingWindowInDays: 7 }),
		removeLabel: "Schedule deletion",
		actions: [
			{ label: "Encrypt", fields: [{ name: "Plaintext", label: "Plaintext", type: "textarea", value: "hello", required: true }],
				run: async (c, id, v) => ({ CiphertextBlob: (await j(c, "kms", "TrentService", "1.1")("Encrypt", { KeyId: id, Plaintext: b64(v.Plaintext ?? "") })).CiphertextBlob }) },
			{ label: "Decrypt", fields: [{ name: "CiphertextBlob", label: "Ciphertext (base64)", type: "textarea", required: true }],
				run: async (c, _id, v) => ({ Plaintext: unb64(s((await j(c, "kms", "TrentService", "1.1")("Decrypt", { CiphertextBlob: v.CiphertextBlob!.trim() })).Plaintext)) }) },
		],
	}] },

	cognito: { kinds: [{
		id: "pools", title: "User pools", singular: "user pool", icon: "🪪", columns: ["Id", "Created"],
		list: async (c) => arr<Record<string, unknown>>((await j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("ListUserPools", { MaxResults: 60 })).UserPools).map((p) => ({ id: s(p.Id), name: s(p.Name), cols: { Id: s(p.Id), Created: when(p.CreationDate) } })),
		create: { fields: [{ name: "PoolName", label: "Name", required: true }], run: (c, v) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("CreateUserPool", { PoolName: v.PoolName }) },
		describe: (c, id) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("DescribeUserPool", { UserPoolId: id }),
		remove: (c, id) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("DeleteUserPool", { UserPoolId: id }),
		children: [
			{
				id: "users", title: "Users", singular: "user", icon: "👤", columns: ["Status", "Enabled", "Created"],
				list: async (c, p) => arr<Record<string, unknown>>((await j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("ListUsers", { UserPoolId: p })).Users).map((u) => ({ id: s(u.Username), name: s(u.Username), cols: { Status: s(u.UserStatus), Enabled: s(u.Enabled), Created: when(u.UserCreateDate) } })),
				create: { fields: [{ name: "Username", label: "Username", required: true }, { name: "Email", label: "Email", placeholder: "user@example.com" }, { name: "TemporaryPassword", label: "Temporary password", type: "password", value: "Passw0rd!" }],
					run: (c, v, p) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("AdminCreateUser", { UserPoolId: p, Username: v.Username, TemporaryPassword: v.TemporaryPassword || undefined, UserAttributes: v.Email ? [{ Name: "email", Value: v.Email }] : [], MessageAction: "SUPPRESS" }) },
				describe: (c, id, p) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("AdminGetUser", { UserPoolId: p, Username: id }),
				remove: (c, id, p) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("AdminDeleteUser", { UserPoolId: p, Username: id }),
			},
			{
				id: "clients", title: "App clients", singular: "app client", icon: "📱",
				list: async (c, p) => arr<Record<string, string>>((await j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("ListUserPoolClients", { UserPoolId: p, MaxResults: 60 })).UserPoolClients).map((x) => ({ id: x.ClientId!, name: x.ClientName ?? x.ClientId!, cols: {} })),
				create: { fields: [{ name: "ClientName", label: "Name", required: true }], run: (c, v, p) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("CreateUserPoolClient", { UserPoolId: p, ClientName: v.ClientName }) },
				describe: (c, id, p) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("DescribeUserPoolClient", { UserPoolId: p, ClientId: id }),
				remove: (c, id, p) => j(c, "cognito-idp", "AWSCognitoIdentityProviderService", "1.1")("DeleteUserPoolClient", { UserPoolId: p, ClientId: id }),
			},
		],
	}] },

	acm: { kinds: [{
		id: "certificates", title: "Certificates", singular: "certificate", icon: "📜", columns: ["Domain", "Status"],
		list: async (c) => arr<Record<string, string>>((await j(c, "acm", "CertificateManager", "1.1")("ListCertificates", { MaxItems: 100 })).CertificateSummaryList).map((x) => ({ id: x.CertificateArn!.split("/").pop()!, name: x.DomainName ?? "", cols: { Domain: x.DomainName ?? "", Status: x.Status ?? "" } })),
		create: { fields: [{ name: "DomainName", label: "Domain", required: true, placeholder: "app.example.test" }], run: (c, v) => j(c, "acm", "CertificateManager", "1.1")("RequestCertificate", { DomainName: v.DomainName, ValidationMethod: "DNS" }) },
		describe: (c, id) => j(c, "acm", "CertificateManager", "1.1")("DescribeCertificate", { CertificateArn: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/${id}` }),
		remove: (c, id) => j(c, "acm", "CertificateManager", "1.1")("DeleteCertificate", { CertificateArn: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/${id}` }),
	}] },

	cloudwatch: { kinds: [
		{
			id: "metrics", title: "Metrics", singular: "metric", icon: "📈", columns: ["Namespace", "Dimensions"],
			tree: (items) => items.filter((i) => !i.cols?.Namespace?.startsWith("AWS/")).map((i) => ({ ...i, name: `${i.cols?.Namespace}/${i.name}` })),
			hint: "Metrics appear once a data point is put.",
			// Your own namespaces first: AWS/… ones belong to services and take no custom data.
			list: async (c) => arr<Record<string, unknown>>((await q(c, "monitoring", "2010-08-01")("ListMetrics")).Metrics)
				.map((m) => ({ id: `${s(m.Namespace)}|${s(m.MetricName)}`, name: s(m.MetricName), cols: { Namespace: s(m.Namespace), Dimensions: arr(m.Dimensions).length ? s(m.Dimensions) : "" } }))
				.sort((a, b) => Number(a.cols.Namespace.startsWith("AWS/")) - Number(b.cols.Namespace.startsWith("AWS/")) || a.cols.Namespace.localeCompare(b.cols.Namespace)),
			create: { fields: [{ name: "Namespace", label: "Namespace", value: "MyApp", required: true }, { name: "MetricName", label: "Metric", required: true, value: "Orders" }, { name: "Value", label: "Value", type: "number", value: "1" }],
				run: (c, v) => q(c, "monitoring", "2010-08-01")("PutMetricData", { Namespace: v.Namespace!, "MetricData.member.1.MetricName": v.MetricName!, "MetricData.member.1.Value": v.Value || "1" }) },
			describe: async (c, id) => {
				const [ns, name] = id.split("|");
				const end = new Date(), start = new Date(Date.now() - 3 * 3600_000);
				return q(c, "monitoring", "2010-08-01")("GetMetricStatistics", { Namespace: ns!, MetricName: name!, StartTime: start.toISOString(), EndTime: end.toISOString(), Period: "300", "Statistics.member.1": "Sum", "Statistics.member.2": "Average", "Statistics.member.3": "Maximum" });
			},
			actions: [{ label: "Put data point", fields: [{ name: "Value", label: "Value", type: "number", value: "1", required: true }],
				run: (c, id, v) => {
					const [ns, name] = id.split("|");
					if (ns!.startsWith("AWS/")) throw new Error("AWS/ namespaces belong to AWS services: put data into a namespace of your own (New metric).");
					return q(c, "monitoring", "2010-08-01")("PutMetricData", { Namespace: ns!, "MetricData.member.1.MetricName": name!, "MetricData.member.1.Value": v.Value! });
				} }],
		},
		{
			id: "alarms", title: "Alarms", singular: "alarm", icon: "🚨", columns: ["State", "Metric", "Threshold"],
			list: async (c) => arr<Record<string, unknown>>((await q(c, "monitoring", "2010-08-01")("DescribeAlarms")).MetricAlarms).map((a) => ({ id: s(a.AlarmName), name: s(a.AlarmName), cols: { State: s(a.StateValue), Metric: `${s(a.Namespace)}/${s(a.MetricName)}`, Threshold: `${s(a.ComparisonOperator)} ${s(a.Threshold)}` } })),
			create: { fields: [{ name: "AlarmName", label: "Name", required: true }, { name: "Namespace", label: "Namespace", value: "MyApp" }, { name: "MetricName", label: "Metric", value: "Orders" }, { name: "Threshold", label: "Threshold", type: "number", value: "10" }],
				run: (c, v) => q(c, "monitoring", "2010-08-01")("PutMetricAlarm", { AlarmName: v.AlarmName!, Namespace: v.Namespace!, MetricName: v.MetricName!, Statistic: "Sum", Period: "60", EvaluationPeriods: "1", Threshold: v.Threshold || "10", ComparisonOperator: "GreaterThanThreshold" }) },
			describe: async (c, id) => arr((await q(c, "monitoring", "2010-08-01")("DescribeAlarms", { "AlarmNames.member.1": id })).MetricAlarms)[0],
			remove: (c, id) => q(c, "monitoring", "2010-08-01")("DeleteAlarms", { "AlarmNames.member.1": id }),
		},
	] },

	rds: { kinds: [{
		id: "instances", title: "DB instances", singular: "DB instance", icon: "🐘", columns: ["Engine", "Status", "Endpoint"],
		hint: "Each instance is a database engine in the emulator (it speaks the PostgreSQL or MySQL protocol), on the port its Endpoint shows. The helper or tailcat makes that same port work on your computer: connect with sslmode=require.",
		list: async (c) => listOf((await q(c, "rds", "2014-10-31")("DescribeDBInstances")).DBInstances, "DBInstance").map((d) => ({ id: s(d.DBInstanceIdentifier), name: s(d.DBInstanceIdentifier),
			cols: { Engine: `${s(d.Engine)} ${s(d.EngineVersion)}`.trim(), Status: s(d.DBInstanceStatus), Endpoint: endpoint(d.Endpoint) } })),
		create: { fields: [
			{ name: "DBInstanceIdentifier", label: "Name", required: true, placeholder: "app-db" },
			{ name: "Engine", label: "Engine", type: "select", options: ["postgres", "mysql", "mariadb"], value: "postgres" },
			{ name: "MasterUsername", label: "Master user", value: "app", required: true },
			{ name: "MasterUserPassword", label: "Master password (8+ characters)", type: "password", value: "app-secret-1", required: true },
			{ name: "DBName", label: "Database name", value: "app" },
		], run: (c, v) => q(c, "rds", "2014-10-31")("CreateDBInstance", { DBInstanceIdentifier: v.DBInstanceIdentifier!, Engine: v.Engine!, MasterUsername: v.MasterUsername!, MasterUserPassword: v.MasterUserPassword!, DBInstanceClass: "db.t3.micro", AllocatedStorage: "20", ...(v.DBName ? { DBName: v.DBName } : {}) }) },
		describe: async (c, id) => listOf((await q(c, "rds", "2014-10-31")("DescribeDBInstances", { DBInstanceIdentifier: id })).DBInstances, "DBInstance")[0],
		remove: (c, id) => q(c, "rds", "2014-10-31")("DeleteDBInstance", { DBInstanceIdentifier: id, SkipFinalSnapshot: "true" }),
		actions: [{ label: "Connection command", run: async (c, id) => {
			const d = listOf((await q(c, "rds", "2014-10-31")("DescribeDBInstances", { DBInstanceIdentifier: id })).DBInstances, "DBInstance")[0] ?? {};
			const port = s((d.Endpoint as Record<string, unknown> | undefined)?.Port), e = s(d.Engine);
			return { command: /postgres/.test(e) ? `psql "host=127.0.0.1 port=${port} user=${s(d.MasterUsername)} dbname=${s(d.DBName) || "postgres"} sslmode=require"` : `mysql -h 127.0.0.1 -P ${port} -u ${s(d.MasterUsername)} -p --ssl-mode=REQUIRED`, note: "Run it where the helper (or tailcat forward) runs." };
		} }],
	}] },

	elasticache: { kinds: [{
		id: "clusters", title: "Cache clusters", singular: "cache cluster", icon: "⚡", columns: ["Engine", "Status", "Endpoint"],
		hint: "Each cluster is a cache engine in the emulator (it speaks the Redis or Memcached protocol), on the port its node's Endpoint shows; the helper or tailcat makes that same port work on your computer.",
		list: async (c) => listOf((await q(c, "elasticache", "2015-02-02")("DescribeCacheClusters", { ShowCacheNodeInfo: "true" })).CacheClusters, "CacheCluster").map((d) => ({ id: s(d.CacheClusterId), name: s(d.CacheClusterId),
			cols: { Engine: `${s(d.Engine)} ${s(d.EngineVersion)}`.trim(), Status: s(d.CacheClusterStatus), Endpoint: endpoint(listOf(d.CacheNodes, "CacheNode")[0]?.Endpoint) } })),
		create: { fields: [
			{ name: "CacheClusterId", label: "Name", required: true, placeholder: "app-cache" },
			{ name: "Engine", label: "Engine", type: "select", options: ["redis", "valkey", "memcached"], value: "redis" },
		], run: (c, v) => q(c, "elasticache", "2015-02-02")("CreateCacheCluster", { CacheClusterId: v.CacheClusterId!, Engine: v.Engine!, CacheNodeType: "cache.t3.micro", NumCacheNodes: "1" }) },
		describe: async (c, id) => listOf((await q(c, "elasticache", "2015-02-02")("DescribeCacheClusters", { CacheClusterId: id, ShowCacheNodeInfo: "true" })).CacheClusters, "CacheCluster")[0],
		remove: (c, id) => q(c, "elasticache", "2015-02-02")("DeleteCacheCluster", { CacheClusterId: id }),
	}] },

	cloudformation: { kinds: [{
		id: "stacks", title: "Stacks", singular: "stack", icon: "🏗️", columns: ["Status", "Created"],
		list: async (c) => arr<Record<string, string>>((await q(c, "cloudformation", "2010-05-15")("DescribeStacks")).Stacks).map((x) => ({ id: x.StackName!, name: x.StackName!, cols: { Status: x.StackStatus ?? "", Created: when(x.CreationTime) } })),
		create: { fields: [{ name: "StackName", label: "Name", required: true }, { name: "TemplateBody", label: "Template (JSON or YAML)", type: "textarea", value: JSON.stringify({ Resources: { Queue: { Type: "AWS::SQS::Queue" }, Bucket: { Type: "AWS::S3::Bucket" } } }, null, 2) }],
			run: (c, v) => q(c, "cloudformation", "2010-05-15")("CreateStack", { StackName: v.StackName!, TemplateBody: v.TemplateBody! }) },
		describe: async (c, id) => arr((await q(c, "cloudformation", "2010-05-15")("DescribeStacks", { StackName: id })).Stacks)[0],
		remove: (c, id) => q(c, "cloudformation", "2010-05-15")("DeleteStack", { StackName: id }),
		children: [
			{ id: "resources", title: "Resources", singular: "resource", icon: "🧱", columns: ["Type", "Physical id", "Status"],
				list: async (c, st) => arr<Record<string, string>>((await q(c, "cloudformation", "2010-05-15")("ListStackResources", { StackName: st! })).StackResourceSummaries).map((r) => ({ id: r.LogicalResourceId!, name: r.LogicalResourceId!, cols: { Type: r.ResourceType ?? "", "Physical id": r.PhysicalResourceId ?? "", Status: r.ResourceStatus ?? "" } })) },
			{ id: "events", title: "Events", singular: "event", icon: "🕑", columns: ["Resource", "Status", "Time"],
				list: async (c, st) => arr<Record<string, string>>((await q(c, "cloudformation", "2010-05-15")("DescribeStackEvents", { StackName: st! })).StackEvents).slice(0, 50).map((e) => ({ id: e.EventId!, name: e.LogicalResourceId!, cols: { Resource: e.ResourceType ?? "", Status: `${e.ResourceStatus ?? ""}${e.ResourceStatusReason ? ` (${e.ResourceStatusReason})` : ""}`, Time: when(e.Timestamp) } })) },
		],
	}] },

	apigateway: { kinds: [{
		id: "apis", title: "REST APIs", singular: "REST API", icon: "🚪", columns: ["Id", "Created"],
		list: async (c) => items(await restJson(c, "apigateway", "GET", "/restapis", undefined, { limit: "100" })).map((a) => ({ id: s(a.id), name: s(a.name), cols: { Id: s(a.id), Created: when(a.createdDate) } })),
		create: { fields: [{ name: "name", label: "Name", required: true }, { name: "description", label: "Description" }], run: (c, v) => restJson(c, "apigateway", "POST", "/restapis", { name: v.name, ...(v.description ? { description: v.description } : {}) }) },
		describe: (c, id) => restJson(c, "apigateway", "GET", `/restapis/${id}`),
		remove: (c, id) => restJson(c, "apigateway", "DELETE", `/restapis/${id}`),
		children: [{
			id: "resources", title: "Resources", singular: "resource", icon: "🧭", columns: ["Path", "Methods"],
			list: async (c, api) => items(await restJson(c, "apigateway", "GET", `/restapis/${api}/resources`)).map((r) => ({ id: s(r.id), name: s(r.path), cols: { Path: s(r.path), Methods: Object.keys((r.resourceMethods as object) ?? {}).join(", ") } })),
			create: { fields: [{ name: "pathPart", label: "Path part (under /)", required: true, placeholder: "orders" }],
				run: async (c, v, api) => {
					const root = items(await restJson(c, "apigateway", "GET", `/restapis/${api}/resources`)).find((r) => r.path === "/");
					return restJson(c, "apigateway", "POST", `/restapis/${api}/resources/${root?.id}`, { pathPart: v.pathPart });
				} },
			describe: (c, id, api) => restJson(c, "apigateway", "GET", `/restapis/${api}/resources/${id}`),
			remove: (c, id, api) => restJson(c, "apigateway", "DELETE", `/restapis/${api}/resources/${id}`),
		}],
	}] },

	route53: { kinds: [{
		id: "zones", title: "Hosted zones", singular: "hosted zone", icon: "🧭", columns: ["Id", "Records"],
		list: async (c) => {
			const d = new DOMParser().parseFromString((await c.rest({ service: "route53", path: "/2013-04-01/hostedzone" })).text(), "application/xml");
			return xmlList(d, "HostedZone").map((z) => ({ id: s(z.Id).replace("/hostedzone/", ""), name: s(z.Name), cols: { Id: s(z.Id).replace("/hostedzone/", ""), Records: s(z.ResourceRecordSetCount) } }));
		},
		create: { fields: [{ name: "Name", label: "Domain", required: true, placeholder: "example.test" }],
			run: (c, v) => c.rest({ service: "route53", method: "POST", path: "/2013-04-01/hostedzone", headers: { "content-type": "application/xml" },
				body: `<?xml version="1.0" encoding="UTF-8"?><CreateHostedZoneRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><Name>${xmlEsc(v.Name!)}</Name><CallerReference>${Date.now()}</CallerReference></CreateHostedZoneRequest>` }) },
		describe: async (c, id) => xmlToObj(new DOMParser().parseFromString((await c.rest({ service: "route53", path: `/2013-04-01/hostedzone/${id}` })).text(), "application/xml").documentElement),
		remove: (c, id) => c.rest({ service: "route53", method: "DELETE", path: `/2013-04-01/hostedzone/${id}` }),
		children: [{
			id: "records", title: "Record sets", singular: "record", icon: "📍", columns: ["Type", "TTL", "Values"],
			list: async (c, z) => {
				const d = new DOMParser().parseFromString((await c.rest({ service: "route53", path: `/2013-04-01/hostedzone/${z}/rrset` })).text(), "application/xml");
				return xmlAll(d, "ResourceRecordSet").map((r) => ({ id: `${xmlText(r, "Name")}|${xmlText(r, "Type")}`, name: xmlText(r, "Name"), cols: { Type: xmlText(r, "Type"), TTL: xmlText(r, "TTL"), Values: xmlAll(r, "Value").map((v) => v.textContent).join(", ") } }));
			},
			create: { fields: [{ name: "Name", label: "Name", required: true, placeholder: "api.example.test" }, { name: "Type", label: "Type", type: "select", options: ["A", "AAAA", "CNAME", "TXT", "MX"] }, { name: "Value", label: "Value", required: true, placeholder: "10.0.0.1" }, { name: "TTL", label: "TTL", type: "number", value: "300" }],
				run: (c, v, z) => c.rest({ service: "route53", method: "POST", path: `/2013-04-01/hostedzone/${z}/rrset/`, headers: { "content-type": "application/xml" },
					body: `<?xml version="1.0" encoding="UTF-8"?><ChangeResourceRecordSetsRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ChangeBatch><Changes><Change><Action>UPSERT</Action><ResourceRecordSet><Name>${xmlEsc(v.Name!)}</Name><Type>${v.Type}</Type><TTL>${Number(v.TTL || 300)}</TTL><ResourceRecords><ResourceRecord><Value>${xmlEsc(v.Value!)}</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></Change></Changes></ChangeBatch></ChangeResourceRecordSetsRequest>` }) },
		}],
	}] },

	ses: { kinds: [{
		id: "identities", title: "Identities", singular: "identity", icon: "✉️", columns: ["Type", "Sending"],
		hint: "The emulator captures email: nothing is delivered. As in the SES sandbox, recipients must be verified identities too.",
		list: async (c) => arr<Record<string, unknown>>((await restJson(c, "ses", "GET", "/v2/email/identities")).EmailIdentities).map((x) => ({ id: s(x.IdentityName), name: s(x.IdentityName), cols: { Type: s(x.IdentityType), Sending: x.SendingEnabled ? "enabled" : "disabled" } })),
		create: { fields: [{ name: "EmailIdentity", label: "Email address or domain", required: true, placeholder: "me@example.com" }], run: (c, v) => restJson(c, "ses", "POST", "/v2/email/identities", { EmailIdentity: v.EmailIdentity }) },
		describe: (c, id) => restJson(c, "ses", "GET", `/v2/email/identities/${encodeURIComponent(id)}`),
		remove: (c, id) => restJson(c, "ses", "DELETE", `/v2/email/identities/${encodeURIComponent(id)}`),
		actions: [{ label: "Send email", fields: [{ name: "To", label: "To (a verified identity; empty: this one)", placeholder: "this identity" }, { name: "Subject", label: "Subject", value: "Hello" }, { name: "Body", label: "Body", type: "textarea", value: "Sent from the AWS Emulator console." }],
			run: (c, id, v) => restJson(c, "ses", "POST", "/v2/email/outbound-emails", { FromEmailAddress: id, Destination: { ToAddresses: [v.To || id] }, Content: { Simple: { Subject: { Data: v.Subject ?? "" }, Body: { Text: { Data: v.Body ?? "" } } } } }) }],
	}] },

	ecr: { kinds: [{
		id: "repositories", title: "Repositories", singular: "repository", icon: "📦", columns: ["URI", "Created"],
		list: async (c) => arr<Record<string, unknown>>((await j(c, "ecr", "AmazonEC2ContainerRegistry_V20150921", "1.1")("DescribeRepositories", { maxResults: 100 })).repositories).map((r) => ({ id: s(r.repositoryName), name: s(r.repositoryName), cols: { URI: s(r.repositoryUri), Created: when(r.createdAt) } })),
		create: { fields: [{ name: "repositoryName", label: "Name", required: true, placeholder: "my-app" }], run: (c, v) => j(c, "ecr", "AmazonEC2ContainerRegistry_V20150921", "1.1")("CreateRepository", { repositoryName: v.repositoryName }) },
		describe: async (c, id) => arr((await j(c, "ecr", "AmazonEC2ContainerRegistry_V20150921", "1.1")("DescribeRepositories", { repositoryNames: [id] })).repositories)[0],
		remove: (c, id) => j(c, "ecr", "AmazonEC2ContainerRegistry_V20150921", "1.1")("DeleteRepository", { repositoryName: id, force: true }),
		children: [{
			id: "images", title: "Images", singular: "image", icon: "🖼️", columns: ["Tags", "Pushed"],
			list: async (c, r) => arr<Record<string, unknown>>((await j(c, "ecr", "AmazonEC2ContainerRegistry_V20150921", "1.1")("DescribeImages", { repositoryName: r })).imageDetails).map((i) => ({ id: s(i.imageDigest), name: s(i.imageDigest).slice(0, 19), cols: { Tags: arr(i.imageTags).join(", "), Pushed: when(i.imagePushedAt) } })),
		}],
	}] },
};

/** API Gateway's REST answers list under "item" (the SDKs rename it "items"). */
const items = (r: Record<string, unknown>) => arr<Record<string, unknown>>(r.item ?? r.items);
/** A role the given service may assume (Scheduler checks its target role), made once. */
async function ensureRole(c: AwsClient, name: string, service: string): Promise<string> {
	const iam = q(c, "iam", "2010-05-08");
	try { return s(((await iam("GetRole", { RoleName: name })).Role as Record<string, unknown>).Arn); } catch {}
	const r = await iam("CreateRole", { RoleName: name, AssumeRolePolicyDocument: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: service }, Action: "sts:AssumeRole" }] }) });
	return s((r.Role as Record<string, unknown>).Arn);
}
const smArn = (name: string) => `arn:aws:states:${REGION}:${ACCOUNT}:stateMachine:${name}`;
const xmlEsc = (t: string) => t.replace(/[<>&'"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

// ---------------------------------------------------------------- the sidebar tree
export interface TreeNode { label: string; parts: string[]; icon?: string }
type Lister = (c: AwsClient) => Promise<{ groups: { title?: string; nodes: TreeNode[] }[] }>;

/** Lists for the hand-written pages (views.ts), as tree nodes with their routes. */
const HAND: Record<string, Lister> = {
	s3: async (c) => ({ groups: [{ nodes: xmlAll(new DOMParser().parseFromString((await c.rest({ service: "s3", path: "/" })).text(), "application/xml"), "Bucket").map((b) => ({ label: xmlText(b, "Name"), parts: [xmlText(b, "Name")], icon: "🪣" })) }] }),
	dynamodb: async (c) => ({ groups: [{ nodes: arr<string>((await c.json("dynamodb", "DynamoDB_20120810.ListTables", { Limit: 100 }, "1.0")).TableNames).map((t) => ({ label: t, parts: [t], icon: "🗄️" })) }] }),
	sqs: async (c) => ({ groups: [{ nodes: arr<string>((await c.json("sqs", "AmazonSQS.ListQueues", { MaxResults: 1000 }, "1.0")).QueueUrls).map((u) => { const n = u.split("/").pop()!; return { label: n, parts: [n], icon: "📨" }; }) }] }),
	sns: async (c) => ({ groups: [{ nodes: xmlAll(await c.query("sns", "ListTopics", "2010-03-31"), "TopicArn").map((t) => { const n = (t.textContent ?? "").split(":").pop()!; return { label: n, parts: [n], icon: "📣" }; }) }] }),
	secrets: async (c) => ({ groups: [{ nodes: arr<{ Name: string }>((await c.json("secretsmanager", "secretsmanager.ListSecrets", { MaxResults: 100 })).SecretList).map((x) => ({ label: x.Name, parts: [x.Name], icon: "🔑" })) }] }),
	ssm: async (c) => ({ groups: [{ nodes: arr<{ Name: string }>((await c.json("ssm", "AmazonSSM.DescribeParameters", { MaxResults: 50 })).Parameters).map((x) => ({ label: x.Name, parts: [x.Name], icon: "🧩" })) }] }),
	cwlogs: async (c) => ({ groups: [{ nodes: arr<{ logGroupName: string }>((await c.json("logs", "Logs_20140328.DescribeLogGroups", { limit: 50 })).logGroups).map((x) => ({ label: x.logGroupName, parts: [x.logGroupName], icon: "📄" })) }] }),
};

/** The sidebar's children of a service: its resources (by kind when it has several). */
export async function treeOf(service: string, c: AwsClient): Promise<{ groups: { title?: string; kind?: string; nodes: TreeNode[] }[] }> {
	if (HAND[service]) return HAND[service]!(c);
	const spec = SPECS[service];
	if (!spec) return { groups: [] };
	const groups = await Promise.all(spec.kinds.map(async (k) => ({
		title: spec.kinds.length > 1 ? k.title : undefined, kind: k.id,
		nodes: (k.tree ?? ((x: Item[]) => x))(await k.list(c).catch(() => [] as Item[])).map((it) => ({ label: it.name, parts: [k.id, it.id], icon: k.icon })),
	})));
	return { groups };
}
