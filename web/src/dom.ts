// A tiny DOM builder: no framework, no virtual DOM. Pages rebuild their own
// subtree when their data changes, which is cheap at these sizes.

type Child = Node | string | number | false | null | undefined | Child[];
type Props = Record<string, unknown> & { class?: string; style?: string; on?: Record<string, (e: Event) => void> };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	if (props) for (const [k, v] of Object.entries(props)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "on") for (const [ev, fn] of Object.entries(v as Record<string, (e: Event) => void>)) el.addEventListener(ev, fn);
		else if (k === "class") el.className = v as string;
		else if (k in el && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
		else el.setAttribute(k, v === true ? "" : String(v));
	}
	append(el, children);
	return el;
}

function append(el: Node, children: Child[]) {
	for (const c of children) {
		if (c === null || c === undefined || c === false) continue;
		if (Array.isArray(c)) append(el, c);
		else el.appendChild(typeof c === "object" ? c : document.createTextNode(String(c)));
	}
}

/** Replace an element's children. */
export const mount = (el: Element, ...children: Child[]) => { el.replaceChildren(); append(el, children); };

/** A button that asks for a second click before it acts (no blocking confirm() dialogs). */
export function confirmButton(label: string, action: () => unknown, cls = "btn danger"): HTMLButtonElement {
	let armed = false, timer = 0;
	const b = h("button", { class: cls, type: "button" }, label);
	b.addEventListener("click", async () => {
		if (!armed) {
			armed = true;
			b.textContent = "Click again to confirm";
			timer = window.setTimeout(() => { armed = false; b.textContent = label; }, 3000);
			return;
		}
		clearTimeout(timer);
		b.disabled = true;
		try { await action(); } finally { b.disabled = false; armed = false; b.textContent = label; }
	});
	return b;
}

export const fmtBytes = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
export const fmtTime = (d: string | number | Date | undefined) => {
	if (d === undefined || d === "") return "";
	const t = typeof d === "number" ? new Date(d < 1e12 ? d * 1000 : d) : new Date(d);
	return isNaN(+t) ? String(d) : t.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

export function copyText(b: HTMLButtonElement, text: string) {
	void navigator.clipboard?.writeText(text).then(() => { const was = b.textContent; b.textContent = "Copied"; setTimeout(() => (b.textContent = was), 1200); });
}
