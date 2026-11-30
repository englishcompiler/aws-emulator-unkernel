// Pages for services described by specs.ts:
//   /svc                      overview: what it is, how to call it, each kind's list
//   /svc/kind/id              an item: summary, actions, child kinds, raw JSON
//   /svc/kind/id/child/cid    a child item

import { h, mount, confirmButton } from "../dom.ts";
import { pageHead, callout, codeBlock, toggle } from "../ui.ts";
import { serviceById, type ServiceMeta } from "../catalog.ts";
import { AwsError, type AwsClient } from "./client.ts";
import { SPECS, type Kind, type Field, type Item } from "./specs.ts";

type Nav = { go: (page: string, ...parts: string[]) => void; href: (page: string, ...parts: string[]) => string };
export interface GenericCtx { c: AwsClient; nav: Nav; el: HTMLElement; service: string; parts: string[]; rerender: () => void }

export const hasSpec = (service: string) => !!SPECS[service];

export async function renderGeneric(x: GenericCtx) {
	const meta = serviceById(x.service)!;
	const spec = SPECS[x.service]!;
	const [kindId, id, childId, cid] = x.parts;
	const kind = spec.kinds.find((k) => k.id === kindId);
	if (!kind) return overview(x, meta, spec.kinds);
	if (!id) return overview(x, meta, [kind]);
	const child = kind.children?.find((k) => k.id === childId);
	if (child && cid) return detail(x, meta, child, cid, id, [kind.id, id]);
	return detail(x, meta, kind, id, undefined, []);
}

// ---------------------------------------------------------------- pages
async function overview(x: GenericCtx, meta: ServiceMeta, kinds: Kind[]) {
	const sections = await Promise.all(kinds.map((k) => kindSection(x, k, undefined, [])));
	mount(x.el, pageHead(meta.icon, kinds.length === 1 && x.parts.length ? kinds[0]!.title : meta.title, meta.blurb),
		x.parts.length ? h("div", { class: "toolbar" }, h("a", { class: "back", href: x.nav.href(meta.id) }, `← ${meta.title}`)) : null,
		usage(meta),
		...sections);
}

async function detail(x: GenericCtx, meta: ServiceMeta, kind: Kind, id: string, parent: string | undefined, parentParts: string[]) {
	const [desc, children] = await Promise.all([
		kind.describe ? kind.describe(x.c, id, parent).catch((e) => ({ __error: e })) : Promise.resolve(undefined),
		Promise.all((parent === undefined ? kind.children ?? [] : []).map((ck) => kindSection(x, ck, id, [kind.id, id]))),
	]);
	const backParts = parentParts.length ? parentParts : [];
	const backLabel = parentParts.length ? parentParts.at(-1)! : meta.title;
	const err = desc && typeof desc === "object" && "__error" in desc ? (desc as { __error: unknown }).__error : null;
	mount(x.el,
		pageHead(kind.icon, id.includes("|") ? id.split("|").pop()! : id, `${meta.title} · ${kind.singular}${parent ? ` of ${parent}` : ""}`),
		h("div", { class: "toolbar" },
			h("a", { class: "back", href: x.nav.href(meta.id, ...backParts) }, `← ${backLabel}`),
			h("span", { class: "spacer" }),
			kind.remove ? confirmButton(kind.removeLabel ?? `Delete ${kind.singular}`, async () => { await kind.remove!(x.c, id, parent); x.nav.go(meta.id, ...backParts); }) : null),
		err ? errorBlock(err) : desc !== undefined ? summary(desc) : null,
		...(kind.actions ?? []).map((a) => actionPanel(x, a, id, parent)),
		...children,
		desc !== undefined && !err ? toggle("Raw JSON", codeBlock(JSON.stringify(desc, null, 2))) : null);
}

/** A kind's list with its "New …" form; rows open the item. */
async function kindSection(x: GenericCtx, k: Kind, parent: string | undefined, parentParts: string[]): Promise<HTMLElement> {
	let items: Item[] = [], err: unknown = null;
	try { items = await k.list(x.c, parent); } catch (e) { err = e; }
	const cols = k.columns ?? [];
	const form = h("div");
	const newBtn = k.create ? h("button", { class: "btn primary small", type: "button", on: { click: () => {
		if (form.childElementCount) { form.replaceChildren(); return; }
		const f = formFor(k.create!.fields);
		mount(form, h("div", { class: "panel" }, h("h4", null, `New ${k.singular}`), f.el,
			submitRow(`Create ${k.singular}`, async () => {
				const res = await k.create!.run(x.c, f.values(), parent);
				// Some creates return something worth keeping (an access key's secret): show it.
				if (k.id === "keys" && res) { mount(form, callout("🔐", "Save the secret now: it is shown only once."), codeBlock(JSON.stringify(res, null, 2))); return; }
				x.rerender();
			})));
		(form.querySelector("input,textarea,select") as HTMLElement | null)?.focus();
	} } }, `New ${k.singular}`) : null;
	const href = (it: Item) => (k.describe || k.actions || k.remove || k.children ? [...parentParts, k.id, it.id] : null);
	return h("section", { class: "kind" },
		h("div", { class: "head-row" }, h("h3", null, `${k.icon} ${k.title}`, h("span", { class: "count" }, err ? "" : String(items.length))), newBtn),
		k.hint ? h("p", { class: "muted" }, k.hint) : null,
		form,
		err ? errorBlock(err)
			: items.length ? h("div", { class: "db" }, h("table", null,
				h("thead", null, h("tr", null, h("th", null, "Name"), ...cols.map((c) => h("th", null, c)))),
				h("tbody", null, ...items.map((it) => {
					const to = href(it);
					return h("tr", { class: to ? "click" : "", on: to ? { click: () => x.nav.go(x.service, ...to) } : undefined },
						h("td", { class: "strong" }, it.name), ...cols.map((c) => h("td", { class: "muted", title: it.cols?.[c] ?? "" }, it.cols?.[c] ?? "")));
				}))))
			: h("div", { class: "empty" }, `No ${k.title.toLowerCase()} yet.${k.create ? ` Use “New ${k.singular}”.` : ""}`));
}

function actionPanel(x: GenericCtx, a: { label: string; fields?: Field[]; run: (c: AwsClient, id: string, v: Record<string, string>, parent?: string) => Promise<unknown> }, id: string, parent?: string): HTMLElement {
	const f = formFor(a.fields ?? []);
	const out = h("div");
	return h("section", { class: "kind" }, h("h3", null, `⚡ ${a.label}`), f.el,
		submitRow(a.label, async () => {
			const t0 = performance.now();
			const res = await a.run(x.c, id, f.values(), parent);
			mount(out, h("p", { class: "muted" }, `Done in ${(performance.now() - t0).toFixed(0)} ms`), res === undefined || res === "" ? null
				: typeof res === "string" ? h("p", null, res) : Array.isArray(res) ? tableOf(res as Record<string, unknown>[]) : codeBlock(JSON.stringify(res, null, 2)));
			if (/^(put|add|attach|start)/i.test(a.label)) setTimeout(x.rerender, 1200);
		}), out);
}

// ---------------------------------------------------------------- blocks
const errorBlock = (e: unknown) => callout("⚠️", h("b", null, e instanceof AwsError ? e.code : "Error"), " ", String((e as Error).message ?? e).replace(/^[^:]+: /, ""));

function formFor(fields: Field[]) {
	const inputs = fields.map((f) => {
		let el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
		if (f.type === "textarea" || f.type === "json") el = h("textarea", { rows: f.type === "json" ? Math.min(12, (f.value ?? "").split("\n").length + 1) : 4, spellcheck: false, placeholder: f.placeholder ?? "" }, f.value ?? "");
		else if (f.type === "select") el = h("select", null, ...(f.options ?? []).map((o) => h("option", { value: o }, o)));
		else el = h("input", { type: f.type === "password" ? "password" : f.type === "number" ? "number" : "text", placeholder: f.placeholder ?? "", value: f.value ?? "", required: !!f.required });
		return { f, el };
	});
	return {
		el: h("div", { class: "fields" }, ...inputs.map(({ f, el }) => h("label", { class: f.type === "json" || f.type === "textarea" ? "wide" : "" }, f.label, el))),
		values: () => Object.fromEntries(inputs.map(({ f, el }) => [f.name, el.value])) as Record<string, string>,
	};
}

function submitRow(label: string, run: () => Promise<unknown>): HTMLElement {
	const err = h("div", { class: "form-err" });
	const btn = h("button", { class: "btn primary", type: "button" }, label);
	btn.addEventListener("click", async () => {
		const missing = btn.closest(".panel, .kind")?.querySelector("input:invalid") as HTMLInputElement | null;
		if (missing) { missing.reportValidity(); return; }
		btn.disabled = true; err.textContent = "";
		try { await run(); } catch (e) { err.textContent = (e as Error).message; } finally { btn.disabled = false; }
	});
	return h("div", { class: "row" }, btn, err);
}

/** Describe output as a two-column table: wrappers like {"User": {...}} unwrapped, nested values as compact JSON. */
function summary(d: unknown): HTMLElement | null {
	let o = d as Record<string, unknown>;
	while (o && typeof o === "object" && !Array.isArray(o)) {
		const keys = Object.keys(o);
		if (keys.length === 1 && o[keys[0]!] && typeof o[keys[0]!] === "object" && !Array.isArray(o[keys[0]!])) o = o[keys[0]!] as Record<string, unknown>;
		else break;
	}
	if (!o || typeof o !== "object") return null;
	const rows = Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length));
	if (!rows.length) return null;
	return h("div", { class: "db props" }, h("table", null, h("tbody", null, ...rows.slice(0, 40).map(([k, v]) =>
		h("tr", null, h("td", { class: "muted key" }, k), h("td", { class: typeof v === "object" ? "mono" : "" }, typeof v === "object" ? JSON.stringify(v).slice(0, 300) : String(v)))))));
}

function tableOf(rows: Record<string, unknown>[]): HTMLElement {
	const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).slice(0, 8);
	return h("div", { class: "db" }, h("table", null, h("thead", null, h("tr", null, ...cols.map((c) => h("th", null, c)))),
		h("tbody", null, ...rows.map((r) => h("tr", null, ...cols.map((c) => h("td", { class: "mono" }, typeof r[c] === "object" ? JSON.stringify(r[c]) : String(r[c] ?? ""))))))));
}

/** "Use it from your app": the same call from the CLI, Python and JavaScript. */
export function usage(meta: ServiceMeta): HTMLElement {
	const [pkg, client] = meta.js;
	const cmd = meta.example.js.split("(")[0];
	const py = /^\w+/.exec(meta.example.py)?.[0] ?? "client";   // the example's own variable (not "lambda", a Python keyword)
	return toggle("💻 Use it from your app",
		h("p", { class: "muted" }, "With ", h("code", null, "~/.aws/emulator-unkernel/env.sh"), " sourced (Connect page), SDKs find the endpoint and certificate by themselves."),
		h("p", null, h("b", null, "AWS CLI")), codeBlock(meta.example.cli),
		h("p", null, h("b", null, "Python (boto3)")), codeBlock(`import boto3\n${py} = boto3.client("${meta.boto}")\nprint(${meta.example.py})`),
		h("p", null, h("b", null, "JavaScript (AWS SDK v3)")), codeBlock(`import { ${client}, ${cmd} } from "${pkg}";\nconst client = new ${client}({});\nconsole.log(await client.send(new ${meta.example.js}));`),
		h("p", null, h("a", { href: meta.docs, target: "_blank", rel: "noopener" }, `${meta.title} documentation ↗`)));
}
