/// <reference lib="webworker" />
// The tabs' meeting point (a SharedWorker, one per browser profile and site):
// keeps the list of unaws tabs and their roles, and hands a MessagePort from
// one tab to another so a connection can go straight between them.
// A tab holds a Web Lock for its lifetime; the lock coming free is how this
// worker learns the tab is gone (closed, crashed or reloaded), however
// throttled it was before.

interface Tab { id: string; role: string; info: unknown; port: MessagePort }
const tabs = new Map<string, Tab>();

const broadcast = () => {
	const list = [...tabs.values()].map(({ id, role, info }) => ({ id, role, info }));
	for (const t of tabs.values()) t.port.postMessage({ t: "roster", tabs: list });
};

(self as unknown as SharedWorkerGlobalScope).onconnect = (e) => {
	const port = e.ports[0]!;
	let me: Tab | null = null;
	port.onmessage = (ev) => {
		const m = ev.data as { t: string; id?: string; role?: string; info?: unknown; to?: string; port?: number };
		if (m.t === "join" && m.id) {
			const holder = [...tabs.values()].find((t) => t.role === m.role && t.id !== m.id);
			const role = m.role && holder ? "" : (m.role ?? "");
			if (role !== m.role) port.postMessage({ t: "taken", role: m.role, by: holder?.id });
			me = { id: m.id, role, info: m.info, port };
			tabs.set(m.id, me);
			broadcast();
			const id = m.id;
			void navigator.locks.request(`unaws-tab-${id}`, () => { if (tabs.get(id)?.port === port) { tabs.delete(id); broadcast(); } });
		} else if (m.t === "info" && me) { me.info = m.info; broadcast(); }
		else if (m.t === "role" && me) {
			const holder = [...tabs.values()].find((t) => t.role === m.role && t !== me);
			if (m.role && holder) port.postMessage({ t: "taken", role: m.role, by: holder.id });
			else { me.role = m.role ?? ""; broadcast(); }
		} else if (m.t === "leave" && me) { if (tabs.get(me.id) === me) tabs.delete(me.id); me = null; broadcast(); }
		else if (m.t === "connect") {
			const p = ev.ports[0]!;
			const target = [...tabs.values()].find((t) => t.role === m.to);
			if (!target) { p.postMessage({ e: 1 }); p.close(); return; }
			target.port.postMessage({ t: "incoming", port: m.port }, [p]);
		}
	};
	port.start();
};
