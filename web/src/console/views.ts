// The resource console: one page per service, Notion-style blocks over the
// in-page AWS client (client.ts). Loaded on first visit to a service page.

import { h, mount, confirmButton, fmtBytes, fmtTime } from "../dom.ts";
import { pageHead, callout, codeBlock, consoleContext, type Route } from "../ui.ts";
import { state } from "../store.ts";
import { AwsClient, AwsError, uriEncode, xmlText, xmlAll } from "./client.ts";
import { serviceById } from "../catalog.ts";
import { renderGeneric, hasSpec, usage } from "./generic.ts";
import { treeOf } from "./specs.ts";

type Nav = { go: (page: string, ...parts: string[]) => void; href: (page: string, ...parts: string[]) => string };
type Ctx = { c: AwsClient; nav: Nav; el: HTMLElement; route: Route; rerender: () => void };

let client: AwsClient | null = null;
function getClient(): AwsClient | null {
	if (client) return client;
	const { machine, started } = consoleContext();
	if (!machine || !started) return null;
	client = new AwsClient(machine as unknown as { connect(p: number): Promise<unknown> }, started.caPem, started.credentials);
	(globalThis as Record<string, unknown>).awsConsole = client;   // for the browser console: awsConsole.json(...), .rest(...)
	return client;
}

const PAGES: Record<string, { icon: string; title: string; render: (x: Ctx) => Promise<void> }> = {
	s3: { icon: "🪣", title: "S3", render: s3 },
	dynamodb: { icon: "🗄️", title: "DynamoDB", render: dynamodb },
	sqs: { icon: "📨", title: "SQS", render: sqs },
	sns: { icon: "📣", title: "SNS", render: sns },
	secrets: { icon: "🔑", title: "Secrets Manager", render: secrets },
	ssm: { icon: "🧩", title: "Parameter Store", render: ssm },
	cwlogs: { icon: "📄", title: "CloudWatch Logs", render: cwlogs },
	request: { icon: "🧪", title: "API request", render: request },
};

export function renderService(route: Route, el: HTMLElement, nav: Nav): { update?: () => void; cleanup?: () => void } {
	const meta = serviceById(route.page) ?? { ...REQUEST_META };
	const hand = PAGES[route.page];
	let alive = true, waiting = false;
	const run = async () => {
		const c = getClient();
		if (!c) {
			waiting = true;
			mount(el, pageHead(meta.icon, meta.title, meta.blurb), callout("⏳", state.phase === "failed" ? `The emulator failed to start: ${state.problem}` : "Waiting for the emulator to start…"));
			return;
		}
		waiting = false;
		const rerender = () => { if (alive) void run(); };
		try {
			if (hand) {
				await hand.render({ c, nav, el, route, rerender });
				// Service home pages: what it is and how to call it from an app.
				if (!route.parts.length && alive && route.page !== "request") {
					const head = el.querySelector(".page-head");
					if (head) { head.querySelector(".page-sub")?.replaceChildren(meta.blurb, h("br"), h("span", { class: "muted" }, head.querySelector(".page-sub")?.textContent ?? "")); head.after(usage(meta)); }
				}
			} else if (hasSpec(route.page)) await renderGeneric({ c, nav, el, service: route.page, parts: route.parts, rerender });
		} catch (e) {
			if (!alive) return;
			mount(el, pageHead(meta.icon, route.parts.at(-1) ?? meta.title), errorBlock(e), h("p", null, h("a", { href: nav.href(route.page) }, `← Back to ${meta.title}`)));
		}
	};
	void run();
	return { update: () => { if (waiting && state.phase === "running") void run(); }, cleanup: () => { alive = false; } };
}

const REQUEST_META = { id: "request", icon: "🧪", title: "API request", category: "Tools", blurb: "Call any of the emulator's services, signed for you.", cli: "", boto: "", js: ["", ""] as [string, string], example: { cli: "", py: "", js: "" }, docs: "" };

/** The sidebar's resource tree for a service (loaded with the console). */
export async function serviceTree(service: string) {
	const c = getClient();
	return c ? treeOf(service, c) : null;
}

// ---------------------------------------------------------------- blocks
const errorBlock = (e: unknown) => callout("⚠️", h("b", null, e instanceof AwsError ? e.code : "Error"), " ", (e as Error).message.replace(/^[^:]+: /, ""));

interface Col<T> { title: string; value: (row: T) => Node | string; cls?: string }
function table<T>(cols: Col<T>[], rows: T[], opts: { onRow?: (row: T) => void; empty?: string } = {}): HTMLElement {
	if (!rows.length) return h("div", { class: "empty" }, opts.empty ?? "Nothing here yet.");
	return h("div", { class: "db" }, h("table", null,
		h("thead", null, h("tr", null, ...cols.map((c) => h("th", { class: c.cls }, c.title)))),
		h("tbody", null, ...rows.map((r) => h("tr", { class: opts.onRow ? "click" : "", on: opts.onRow ? { click: () => opts.onRow!(r) } : undefined },
			...cols.map((c) => h("td", { class: c.cls }, c.value(r))))))));
}

/** An inline "New …" form: fields, a submit button, an error line. */
function inlineForm(fields: HTMLElement[], label: string, submit: () => Promise<unknown>): HTMLElement {
	const err = h("div", { class: "form-err" });
	const btn = h("button", { class: "btn primary", type: "submit" }, label);
	return h("form", { class: "inline-form", on: { submit: async (e) => {
		e.preventDefault();
		btn.disabled = true; err.textContent = "";
		try { await submit(); } catch (x) { err.textContent = (x as Error).message; } finally { btn.disabled = false; }
	} } }, ...fields, btn, err);
}
const input = (placeholder: string, value = "", extra: Record<string, unknown> = {}) => h("input", { placeholder, value, ...extra });
const textarea = (value: string, rows = 6, placeholder = "") => h("textarea", { rows, spellcheck: false, placeholder }, value);
const select = (opts: string[], value?: string) => h("select", null, ...opts.map((o) => h("option", { value: o, selected: o === value }, o)));
const toolbar = (...items: (Node | null | false)[]) => h("div", { class: "toolbar" }, ...items);
const back = (nav: Nav, page: string, label: string, ...parts: string[]) => h("a", { class: "back", href: nav.href(page, ...parts) }, `← ${label}`);
function download(name: string, data: Uint8Array, type = "application/octet-stream") {
	const a = document.createElement("a");
	a.href = URL.createObjectURL(new Blob([data as BlobPart], { type }));
	a.download = name.split("/").pop() || "download";
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const pretty = (s: string) => { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; } };

// ---------------------------------------------------------------- S3
async function s3({ c, nav, el, route, rerender }: Ctx) {
	const [bucket, prefix = ""] = route.parts;
	if (!bucket) {
		const doc = new DOMParser().parseFromString((await c.rest({ service: "s3", path: "/" })).text(), "application/xml");
		const buckets = xmlAll(doc, "Bucket").map((b) => ({ name: xmlText(b, "Name"), created: xmlText(b, "CreationDate") }));
		const name = input("new-bucket-name", "", { pattern: "[a-z0-9.-]{3,63}", required: true });
		mount(el, pageHead("🪣", "S3", `${buckets.length} bucket${buckets.length === 1 ? "" : "s"}`),
			inlineForm([name], "New bucket", async () => { await c.rest({ service: "s3", method: "PUT", path: `/${uriEncode(name.value.trim())}` }); rerender(); }),
			table([{ title: "Name", value: (b) => h("span", { class: "strong" }, `🪣 ${b.name}`) }, { title: "Created", value: (b) => fmtTime(b.created), cls: "muted" }],
				buckets, { onRow: (b) => nav.go("s3", b.name), empty: "No buckets yet." }));
		return;
	}
	const res = await c.rest({ service: "s3", path: `/${uriEncode(bucket)}`, query: { "list-type": "2", delimiter: "/", "max-keys": "500", ...(prefix ? { prefix } : {}) } });   // an empty prefix= makes the emulator list nothing
	const doc = new DOMParser().parseFromString(res.text(), "application/xml");
	const folders = xmlAll(doc, "CommonPrefixes").map((p) => xmlText(p, "Prefix"));
	const objects = xmlAll(doc, "Contents").map((o) => ({ key: xmlText(o, "Key"), size: Number(xmlText(o, "Size")), modified: xmlText(o, "LastModified") })).filter((o) => o.key !== prefix);
	const file = h("input", { type: "file", multiple: true, class: "file" });
	const status = h("span", { class: "muted" });
	file.addEventListener("change", async () => {
		for (const f of Array.from(file.files ?? [])) {
			status.textContent = `Uploading ${f.name}…`;
			await c.rest({ service: "s3", method: "PUT", path: `/${uriEncode(bucket)}/${uriEncode(prefix + f.name, true)}`, headers: { "content-type": f.type || "application/octet-stream" }, body: new Uint8Array(await f.arrayBuffer()) });
		}
		rerender();
	});
	type Row = { kind: "folder" | "object"; key: string; size?: number; modified?: string };
	const rows: Row[] = [...folders.map((k) => ({ kind: "folder" as const, key: k })), ...objects.map((o) => ({ kind: "object" as const, ...o }))];
	const crumbs = prefix.split("/").filter(Boolean);
	mount(el, pageHead("🪣", bucket, h("span", null, h("a", { href: nav.href("s3", bucket) }, bucket), ...crumbs.map((p, i) => [" / ", h("a", { href: nav.href("s3", bucket, crumbs.slice(0, i + 1).join("/") + "/") }, p)]))),
		toolbar(back(nav, "s3", "Buckets"),
			h("label", { class: "btn primary" }, "Upload", file), status,
			h("span", { class: "spacer" }),
			!prefix && !rows.length ? confirmButton("Delete bucket", async () => { await c.rest({ service: "s3", method: "DELETE", path: `/${uriEncode(bucket)}` }); nav.go("s3"); }) : null),
		table<Row>([
			{ title: "Name", value: (r) => h("span", { class: "strong" }, r.kind === "folder" ? `📁 ${r.key.slice(prefix.length)}` : `📄 ${r.key.slice(prefix.length)}`) },
			{ title: "Size", value: (r) => (r.size === undefined ? "" : fmtBytes(r.size)), cls: "num muted" },
			{ title: "Modified", value: (r) => fmtTime(r.modified), cls: "muted" },
			{ title: "", value: (r) => r.kind === "object" ? h("span", { on: { click: (e) => e.stopPropagation() } }, confirmButton("Delete", async () => { await c.rest({ service: "s3", method: "DELETE", path: `/${uriEncode(bucket)}/${uriEncode(r.key, true)}` }); rerender(); }, "btn subtle small")) : "", cls: "act" },
		], rows, {
			empty: "Empty. Upload a file to start.",
			onRow: async (r) => {
				if (r.kind === "folder") return nav.go("s3", bucket, r.key);
				const o = await c.rest({ service: "s3", path: `/${uriEncode(bucket)}/${uriEncode(r.key, true)}` });
				download(r.key, o.body, o.headers["content-type"]);
			},
		}));
}

// ---------------------------------------------------------------- DynamoDB
type AV = Record<string, unknown>;
const avShort = (v: AV | undefined): string => {
	if (!v) return "";
	const [t, x] = Object.entries(v)[0] ?? [];
	if (t === "S" || t === "N") return String(x);
	if (t === "BOOL") return String(x);
	if (t === "NULL") return "null";
	return JSON.stringify(x).slice(0, 80);
};
async function dynamodb({ c, nav, el, route, rerender }: Ctx) {
	const ddb = <T = AV>(op: string, input: unknown) => c.json<T>("dynamodb", `DynamoDB_20120810.${op}`, input, "1.0");
	const [name] = route.parts;
	if (!name) {
		const { TableNames = [] } = await ddb<{ TableNames?: string[] }>("ListTables", { Limit: 100 });
		const tn = input("table-name", "", { required: true }), pk = input("partition key", "pk", { required: true }), pkt = select(["S", "N", "B"]), sk = input("sort key (optional)"), skt = select(["S", "N", "B"]);
		mount(el, pageHead("🗄️", "DynamoDB", `${TableNames.length} table${TableNames.length === 1 ? "" : "s"}`),
			inlineForm([tn, pk, pkt, sk, skt], "New table", async () => {
				const attrs = [{ AttributeName: pk.value.trim(), AttributeType: pkt.value }], keys = [{ AttributeName: pk.value.trim(), KeyType: "HASH" }];
				if (sk.value.trim()) { attrs.push({ AttributeName: sk.value.trim(), AttributeType: skt.value }); keys.push({ AttributeName: sk.value.trim(), KeyType: "RANGE" }); }
				await ddb("CreateTable", { TableName: tn.value.trim(), AttributeDefinitions: attrs, KeySchema: keys, BillingMode: "PAY_PER_REQUEST" });
				rerender();
			}),
			table([{ title: "Table", value: (t: string) => h("span", { class: "strong" }, `🗄️ ${t}`) }], TableNames, { onRow: (t) => nav.go("dynamodb", t), empty: "No tables yet." }));
		return;
	}
	const { Table: t } = await ddb<{ Table: { TableStatus: string; ItemCount?: number; KeySchema: { AttributeName: string; KeyType: string }[] } }>("DescribeTable", { TableName: name });
	if (t.TableStatus !== "ACTIVE") {
		// A new table answers Scan only once it is ACTIVE (as on AWS).
		mount(el, pageHead("🗄️", name, t.TableStatus.toLowerCase()), toolbar(back(nav, "dynamodb", "Tables")), callout("⏳", `The table is ${t.TableStatus.toLowerCase()}; this page refreshes until it is active.`));
		setTimeout(rerender, 1500);
		return;
	}
	const scan = await ddb<{ Items?: AV[]; Count?: number; LastEvaluatedKey?: unknown }>("Scan", { TableName: name, Limit: 50 });
	const keys = t.KeySchema.map((k) => k.AttributeName);
	const items = (scan.Items ?? []) as Record<string, AV>[];
	const cols = [...keys, ...Array.from(new Set(items.flatMap((i) => Object.keys(i)))).filter((k) => !keys.includes(k)).slice(0, 10)];
	const editor = h("div");
	const openEditor = (item?: Record<string, AV>) => {
		const ta = textarea(JSON.stringify(item ?? Object.fromEntries(keys.map((k) => [k, { S: "" }])), null, 2), 10);
		mount(editor, h("div", { class: "panel" }, h("h3", null, item ? "Edit item" : "New item"), h("p", { class: "muted" }, "DynamoDB JSON, e.g. {\"pk\": {\"S\": \"a\"}, \"n\": {\"N\": \"1\"}}"), ta,
			inlineForm([], "Save", async () => { await ddb("PutItem", { TableName: name, Item: JSON.parse(ta.value) }); rerender(); }),
			item ? confirmButton("Delete item", async () => { await ddb("DeleteItem", { TableName: name, Key: Object.fromEntries(keys.map((k) => [k, item[k]])) }); rerender(); }) : null));
		editor.scrollIntoView({ block: "nearest" });
	};
	mount(el, pageHead("🗄️", name, `${t.TableStatus.toLowerCase()} · key ${t.KeySchema.map((k) => `${k.AttributeName} (${k.KeyType === "HASH" ? "partition" : "sort"})`).join(", ")} · ${scan.Count ?? 0} item${scan.Count === 1 ? "" : "s"} shown${scan.LastEvaluatedKey ? " (first 50)" : ""}`),
		toolbar(back(nav, "dynamodb", "Tables"), h("button", { class: "btn primary", type: "button", on: { click: () => openEditor() } }, "New item"), h("span", { class: "spacer" }),
			confirmButton("Delete table", async () => { await ddb("DeleteTable", { TableName: name }); nav.go("dynamodb"); })),
		editor,
		table(cols.map((k) => ({ title: k, value: (i: Record<string, AV>) => avShort(i[k]), cls: keys.includes(k) ? "strong" : "" })), items, { onRow: (i) => openEditor(i), empty: "No items. Add one with “New item”." }));
}

// ---------------------------------------------------------------- SQS
async function sqs({ c, nav, el, route, rerender }: Ctx) {
	const q = <T = Record<string, unknown>>(op: string, input: unknown) => c.json<T>("sqs", `AmazonSQS.${op}`, input, "1.0");
	const [name] = route.parts;
	if (!name) {
		const { QueueUrls = [] } = await q<{ QueueUrls?: string[] }>("ListQueues", { MaxResults: 1000 });
		const qn = input("queue-name (end with .fifo for FIFO)", "", { required: true });
		mount(el, pageHead("📨", "SQS", `${QueueUrls.length} queue${QueueUrls.length === 1 ? "" : "s"}`),
			inlineForm([qn], "New queue", async () => {
				const n = qn.value.trim();
				await q("CreateQueue", { QueueName: n, ...(n.endsWith(".fifo") ? { Attributes: { FifoQueue: "true", ContentBasedDeduplication: "true" } } : {}) });
				rerender();
			}),
			table([{ title: "Queue", value: (u: string) => h("span", { class: "strong" }, `📨 ${u.split("/").pop()}`) }, { title: "URL", value: (u: string) => u, cls: "muted mono" }], QueueUrls,
				{ onRow: (u) => nav.go("sqs", u.split("/").pop()!), empty: "No queues yet." }));
		return;
	}
	const { QueueUrl } = await q<{ QueueUrl: string }>("GetQueueUrl", { QueueName: name });
	const { Attributes = {} } = await q<{ Attributes?: Record<string, string> }>("GetQueueAttributes", { QueueUrl, AttributeNames: ["All"] });
	const body = textarea("", 3, "Message body"), group = input("message group id", "default");
	const msgs = h("div");
	const peek = async () => {
		const { Messages = [] } = await q<{ Messages?: { MessageId: string; Body: string; ReceiptHandle: string; Attributes?: Record<string, string> }[] }>("ReceiveMessage",
			{ QueueUrl, MaxNumberOfMessages: 10, VisibilityTimeout: 0, WaitTimeSeconds: 0, AttributeNames: ["SentTimestamp"] });
		mount(msgs, table([
			{ title: "Body", value: (m) => h("span", { class: "mono" }, m.Body.slice(0, 200)) },
			{ title: "Sent", value: (m) => fmtTime(Number(m.Attributes?.SentTimestamp)), cls: "muted" },
			{ title: "", value: (m) => h("span", { on: { click: (e) => e.stopPropagation() } }, confirmButton("Delete", async () => { await q("DeleteMessage", { QueueUrl, ReceiptHandle: m.ReceiptHandle }); await peek(); }, "btn subtle small")), cls: "act" },
		], Messages, { empty: "No messages visible." }));
	};
	const fifo = name.endsWith(".fifo");
	mount(el, pageHead("📨", name, `${Attributes.ApproximateNumberOfMessages ?? 0} visible · ${Attributes.ApproximateNumberOfMessagesNotVisible ?? 0} in flight · visibility ${Attributes.VisibilityTimeout ?? "?"} s`),
		toolbar(back(nav, "sqs", "Queues"), h("button", { class: "btn", type: "button", on: { click: () => void peek() } }, "Peek messages"), h("span", { class: "spacer" }),
			confirmButton("Purge", async () => { await q("PurgeQueue", { QueueUrl }); rerender(); }, "btn subtle"),
			confirmButton("Delete queue", async () => { await q("DeleteQueue", { QueueUrl }); nav.go("sqs"); })),
		h("h3", null, "Send a message"),
		inlineForm(fifo ? [body, group] : [body], "Send", async () => { await q("SendMessage", { QueueUrl, MessageBody: body.value, ...(fifo ? { MessageGroupId: group.value } : {}) }); body.value = ""; await peek(); }),
		h("h3", null, "Messages"), msgs,
		h("h3", null, "Attributes"),
		h("div", { class: "db" }, h("table", null, h("tbody", null, ...Object.entries(Attributes).map(([k, v]) => h("tr", null, h("td", { class: "muted" }, k), h("td", { class: "mono" }, v)))))));
	await peek();
}

// ---------------------------------------------------------------- SNS
async function sns({ c, nav, el, route, rerender }: Ctx) {
	const V = "2010-03-31";
	const [name] = route.parts;
	const topics = async () => xmlAll(await c.query("sns", "ListTopics", V), "TopicArn").map((t) => t.textContent ?? "");
	if (!name) {
		const arns = await topics();
		const tn = input("topic-name", "", { required: true });
		mount(el, pageHead("📣", "SNS", `${arns.length} topic${arns.length === 1 ? "" : "s"}`),
			inlineForm([tn], "New topic", async () => { await c.query("sns", "CreateTopic", V, { Name: tn.value.trim() }); rerender(); }),
			table([{ title: "Topic", value: (a: string) => h("span", { class: "strong" }, `📣 ${a.split(":").pop()}`) }, { title: "ARN", value: (a: string) => a, cls: "muted mono" }], arns,
				{ onRow: (a) => nav.go("sns", a.split(":").pop()!), empty: "No topics yet." }));
		return;
	}
	const arn = (await topics()).find((a) => a.split(":").pop() === name);
	if (!arn) throw new Error(`No topic named ${name}`);
	const subs = xmlAll(await c.query("sns", "ListSubscriptionsByTopic", V, { TopicArn: arn }), "member").map((m) => ({ protocol: xmlText(m, "Protocol"), endpoint: xmlText(m, "Endpoint"), arn: xmlText(m, "SubscriptionArn") }));
	const msg = textarea("", 3, "Message"), subj = input("subject (optional)");
	const proto = select(["sqs", "http", "https", "email", "lambda"]), ep = input("endpoint (e.g. a queue ARN)", "", { required: true });
	const sent = h("div", { class: "muted" });
	mount(el, pageHead("📣", name, h("span", { class: "mono" }, arn)),
		toolbar(back(nav, "sns", "Topics"), h("span", { class: "spacer" }), confirmButton("Delete topic", async () => { await c.query("sns", "DeleteTopic", V, { TopicArn: arn }); nav.go("sns"); })),
		h("h3", null, "Publish"),
		inlineForm([msg, subj], "Publish", async () => {
			const d = await c.query("sns", "Publish", V, { TopicArn: arn, Message: msg.value, ...(subj.value ? { Subject: subj.value } : {}) });
			sent.textContent = `Published ${xmlText(d, "MessageId")}`; msg.value = "";
		}), sent,
		h("h3", null, "Subscriptions"),
		inlineForm([proto, ep], "Subscribe", async () => { await c.query("sns", "Subscribe", V, { TopicArn: arn, Protocol: proto.value, Endpoint: ep.value.trim() }); rerender(); }),
		table([{ title: "Protocol", value: (s: typeof subs[0]) => s.protocol }, { title: "Endpoint", value: (s) => s.endpoint, cls: "mono" },
			{ title: "", value: (s) => confirmButton("Unsubscribe", async () => { await c.query("sns", "Unsubscribe", V, { SubscriptionArn: s.arn }); rerender(); }, "btn subtle small"), cls: "act" }], subs, { empty: "No subscriptions." }));
}

// ---------------------------------------------------------------- Secrets Manager
async function secrets({ c, nav, el, route, rerender }: Ctx) {
	// CreateSecret and PutSecretValue need a ClientRequestToken: SDKs add one, raw calls must.
	const sm = <T = Record<string, unknown>>(op: string, input: unknown) => c.json<T>("secretsmanager", `secretsmanager.${op}`, input);
	const [name] = route.parts;
	if (!name) {
		const { SecretList = [] } = await sm<{ SecretList?: { Name: string; LastChangedDate?: number; Description?: string }[] }>("ListSecrets", { MaxResults: 100 });
		const n = input("secret name", "", { required: true }), v = input("secret value", "", { required: true, type: "password" });
		mount(el, pageHead("🔑", "Secrets Manager", `${SecretList.length} secret${SecretList.length === 1 ? "" : "s"}`),
			inlineForm([n, v], "New secret", async () => { await sm("CreateSecret", { Name: n.value.trim(), SecretString: v.value, ClientRequestToken: crypto.randomUUID() }); rerender(); }),
			table([{ title: "Name", value: (s: typeof SecretList[0]) => h("span", { class: "strong" }, `🔑 ${s.Name}`) }, { title: "Changed", value: (s) => fmtTime(s.LastChangedDate), cls: "muted" }],
				SecretList, { onRow: (s) => nav.go("secrets", s.Name), empty: "No secrets yet." }));
		return;
	}
	const v = await sm<{ SecretString?: string; VersionId?: string; CreatedDate?: number }>("GetSecretValue", { SecretId: name });
	const val = h("pre", { class: "secret masked" }, v.SecretString ?? "(binary)");
	const nv = textarea("", 3, "New value");
	mount(el, pageHead("🔑", name, `version ${v.VersionId ?? "?"} · ${fmtTime(v.CreatedDate)}`),
		toolbar(back(nav, "secrets", "Secrets"), h("button", { class: "btn", type: "button", on: { click: () => val.classList.toggle("masked") } }, "Show / hide"), h("span", { class: "spacer" }),
			confirmButton("Delete secret", async () => { await sm("DeleteSecret", { SecretId: name, ForceDeleteWithoutRecovery: true }); nav.go("secrets"); })),
		val,
		h("h3", null, "New version"),
		inlineForm([nv], "Save", async () => { await sm("PutSecretValue", { SecretId: name, SecretString: nv.value, ClientRequestToken: crypto.randomUUID() }); rerender(); }));
}

// ---------------------------------------------------------------- Parameter Store
async function ssm({ c, nav, el, route, rerender }: Ctx) {
	const p = <T = Record<string, unknown>>(op: string, input: unknown) => c.json<T>("ssm", `AmazonSSM.${op}`, input);
	const [name] = route.parts;
	if (!name) {
		const { Parameters = [] } = await p<{ Parameters?: { Name: string; Type: string; Version: number; LastModifiedDate?: number }[] }>("DescribeParameters", { MaxResults: 50 });
		const n = input("/app/setting", "", { required: true }), v = input("value", "", { required: true }), t = select(["String", "SecureString", "StringList"]);
		mount(el, pageHead("🧩", "Parameter Store", `${Parameters.length} parameter${Parameters.length === 1 ? "" : "s"}`),
			inlineForm([n, v, t], "New parameter", async () => { await p("PutParameter", { Name: n.value.trim(), Value: v.value, Type: t.value, Overwrite: true }); rerender(); }),
			table([{ title: "Name", value: (x: typeof Parameters[0]) => h("span", { class: "strong mono" }, x.Name) }, { title: "Type", value: (x) => x.Type, cls: "muted" },
				{ title: "Version", value: (x) => String(x.Version), cls: "num muted" }, { title: "Modified", value: (x) => fmtTime(x.LastModifiedDate), cls: "muted" }],
				Parameters, { onRow: (x) => nav.go("ssm", x.Name), empty: "No parameters yet." }));
		return;
	}
	const { Parameter } = await p<{ Parameter: { Name: string; Value: string; Type: string; Version: number } }>("GetParameter", { Name: name, WithDecryption: true });
	const nv = input("new value", Parameter.Value);
	mount(el, pageHead("🧩", name, `${Parameter.Type} · version ${Parameter.Version}`),
		toolbar(back(nav, "ssm", "Parameters"), h("span", { class: "spacer" }), confirmButton("Delete parameter", async () => { await p("DeleteParameter", { Name: name }); nav.go("ssm"); })),
		codeBlock(Parameter.Value),
		h("h3", null, "Update"),
		inlineForm([nv], "Save", async () => { await p("PutParameter", { Name: name, Value: nv.value, Type: Parameter.Type, Overwrite: true }); rerender(); }));
}

// ---------------------------------------------------------------- CloudWatch Logs
async function cwlogs({ c, nav, el, route, rerender }: Ctx) {
	const l = <T = Record<string, unknown>>(op: string, input: unknown) => c.json<T>("logs", `Logs_20140328.${op}`, input);
	const [group, stream] = route.parts;
	if (!group) {
		const { logGroups = [] } = await l<{ logGroups?: { logGroupName: string; storedBytes?: number; creationTime?: number }[] }>("DescribeLogGroups", { limit: 50 });
		const n = input("/my/app", "", { required: true });
		mount(el, pageHead("📄", "CloudWatch Logs", `${logGroups.length} log group${logGroups.length === 1 ? "" : "s"}`),
			inlineForm([n], "New log group", async () => { await l("CreateLogGroup", { logGroupName: n.value.trim() }); rerender(); }),
			table([{ title: "Log group", value: (g: typeof logGroups[0]) => h("span", { class: "strong mono" }, g.logGroupName) }, { title: "Stored", value: (g) => fmtBytes(g.storedBytes ?? 0), cls: "num muted" },
				{ title: "Created", value: (g) => fmtTime(g.creationTime), cls: "muted" }], logGroups, { onRow: (g) => nav.go("cwlogs", g.logGroupName), empty: "No log groups yet." }));
		return;
	}
	if (!stream) {
		const { logStreams = [] } = await l<{ logStreams?: { logStreamName: string; lastEventTimestamp?: number }[] }>("DescribeLogStreams", { logGroupName: group, orderBy: "LastEventTime", descending: true, limit: 50 });
		const n = input("stream name", "", { required: true });
		mount(el, pageHead("📄", group, `${logStreams.length} stream${logStreams.length === 1 ? "" : "s"}`),
			toolbar(back(nav, "cwlogs", "Log groups"), h("span", { class: "spacer" }), confirmButton("Delete log group", async () => { await l("DeleteLogGroup", { logGroupName: group }); nav.go("cwlogs"); })),
			inlineForm([n], "New stream", async () => { await l("CreateLogStream", { logGroupName: group, logStreamName: n.value.trim() }); rerender(); }),
			table([{ title: "Stream", value: (s: typeof logStreams[0]) => h("span", { class: "strong mono" }, s.logStreamName) }, { title: "Last event", value: (s) => fmtTime(s.lastEventTimestamp), cls: "muted" }],
				logStreams, { onRow: (s) => nav.go("cwlogs", group, s.logStreamName), empty: "No streams." }));
		return;
	}
	const { events = [] } = await l<{ events?: { timestamp: number; message: string }[] }>("GetLogEvents", { logGroupName: group, logStreamName: stream, limit: 200, startFromHead: false });
	const m = input("log message", "", { required: true });
	mount(el, pageHead("📄", stream, group),
		toolbar(back(nav, "cwlogs", group, group), h("button", { class: "btn", type: "button", on: { click: rerender } }, "Refresh")),
		inlineForm([m], "Put event", async () => { await l("PutLogEvents", { logGroupName: group, logStreamName: stream, logEvents: [{ timestamp: Date.now(), message: m.value }] }); rerender(); }),
		events.length ? h("pre", { class: "log" }, events.map((e) => `${new Date(e.timestamp).toISOString()}  ${e.message}`).join("\n")) : h("div", { class: "empty" }, "No events."));
}

// ---------------------------------------------------------------- API request
async function request({ c, el }: Ctx) {
	const proto = select(["json 1.1", "json 1.0", "query", "rest"], "query");
	const service = input("signing name, e.g. sts, kinesis, lambda", "sts", { required: true });
	const target = input("X-Amz-Target / Action, e.g. GetCallerIdentity", "GetCallerIdentity");
	const version = input("API version (query), e.g. 2011-06-15", "2011-06-15");
	const method = select(["GET", "POST", "PUT", "DELETE", "HEAD"], "GET");
	const path = input("path (rest), e.g. /2015-03-31/functions/", "/");
	const body = textarea("{}", 8, "JSON body, or form params as k=v&k2=v2 for query");
	const out = h("div");
	mount(el, pageHead("🧪", "API request", "Call any of the emulator's services. The request is signed for you (SigV4, us-east-1)."),
		callout("💡", "JSON services take a target like ", h("code", null, "Kinesis_20131202.ListStreams"), "; query services an Action and Version; REST services a method and path."),
		inlineForm([proto, service, target, version, method, path, body], "Send", async () => {
			const t0 = performance.now();
			let status = 0, text = "";
			const p = proto.value;
			if (p.startsWith("json")) {
				const r = await c.send({ service: service.value.trim(), method: "POST", headers: { "content-type": `application/x-amz-json-${p.slice(5)}`, "x-amz-target": target.value.trim() }, body: body.value || "{}" });
				status = r.status; text = r.text();
			} else if (p === "query") {
				const params = new URLSearchParams(body.value.trim().startsWith("{") ? "" : body.value);
				const r = await c.send({ service: service.value.trim(), method: "POST", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
					body: new URLSearchParams({ Action: target.value.trim(), Version: version.value.trim(), ...Object.fromEntries(params) }).toString() });
				status = r.status; text = r.text();
			} else {
				const [pth, qs = ""] = path.value.split("?");
				const r = await c.send({ service: service.value.trim(), method: method.value, path: pth, query: Object.fromEntries(new URLSearchParams(qs)), headers: { "content-type": "application/json" }, body: ["GET", "HEAD", "DELETE"].includes(method.value) ? undefined : body.value });
				status = r.status; text = r.text();
			}
			mount(out, h("h3", null, `HTTP ${status} · ${(performance.now() - t0).toFixed(0)} ms`), codeBlock(pretty(text) || "(empty body)"));
		}),
		out);
}
