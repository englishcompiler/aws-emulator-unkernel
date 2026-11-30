// The databases this tab's emulator runs. RDS and ElastiCache start engines
// that speak the PostgreSQL, MySQL and Redis protocols inside the machine, each listening on
// its own port, which the API reports as the Endpoint. Asking the API (not
// scanning ports) gives names and engines, and forwards only what the
// emulator meant to expose.

import type { DbEndpoint } from "./mesh.ts";
import type { AwsClient } from "./console/client.ts";

export async function listDbs(c: AwsClient): Promise<DbEndpoint[]> {
	const { xmlAll, xmlText } = await import("./console/client.ts");
	const out: DbEndpoint[] = [];
	const child = (el: Element, tag: string) => Array.from(el.children).find((k) => k.localName === tag);
	const leaf = (el: Element | undefined, tag: string) => (el ? child(el, tag)?.textContent ?? "" : "");
	const [rds, clusters, cache] = await Promise.allSettled([
		c.query("rds", "DescribeDBInstances", "2014-10-31"),
		c.query("rds", "DescribeDBClusters", "2014-10-31"),
		c.query("elasticache", "DescribeCacheClusters", "2015-02-02", { ShowCacheNodeInfo: "true" }),
	]);
	if (rds.status === "fulfilled") for (const d of xmlAll(rds.value, "DBInstance")) {
		if (leaf(d, "DBClusterIdentifier")) continue;   // a cluster member: the cluster's endpoint covers it
		const port = Number(leaf(child(d, "Endpoint"), "Port"));
		out.push({ kind: "rds", id: leaf(d, "DBInstanceIdentifier"), engine: leaf(d, "Engine"), port, status: leaf(d, "DBInstanceStatus"), user: leaf(d, "MasterUsername") || undefined, dbName: leaf(d, "DBName") || undefined });
	}
	if (clusters.status === "fulfilled") for (const d of xmlAll(clusters.value, "DBCluster")) {
		out.push({ kind: "rds", id: leaf(d, "DBClusterIdentifier"), engine: leaf(d, "Engine"), port: Number(leaf(d, "Port")), status: leaf(d, "Status"), user: leaf(d, "MasterUsername") || undefined, dbName: leaf(d, "DatabaseName") || undefined });
	}
	if (cache.status === "fulfilled") for (const d of xmlAll(cache.value, "CacheCluster")) {
		const node = xmlAll(d, "CacheNode")[0];
		const port = Number(node ? leaf(child(node, "Endpoint"), "Port") : xmlText(d, "Port"));
		out.push({ kind: "elasticache", id: leaf(d, "CacheClusterId"), engine: leaf(d, "Engine"), port, status: leaf(d, "CacheClusterStatus") });
	}
	return out.filter((d) => d.port > 0 && d.port < 65536);
}

/**
 * Keep a list current: refresh after activity (debounced), every 2 s while
 * something is being created or changed, and every 30 s otherwise.
 */
export function watchDbs(client: () => Promise<AwsClient | null>, onActivity: (f: () => void) => void, onChange: (dbs: DbEndpoint[]) => void): { refresh(): void } {
	let last = "", timer = 0, running = false, again = false;
	const run = async () => {
		if (running) { again = true; return; }
		running = true;
		let next = 30_000;
		try {
			const c = await client();
			if (c) {
				const dbs = await listDbs(c);
				const key = JSON.stringify(dbs);
				if (key !== last) { last = key; onChange(dbs); }
				if (dbs.some((d) => d.status !== "available")) next = 2000;
			}
		} catch { next = 5000; }
		running = false;
		clearTimeout(timer);
		timer = window.setTimeout(run, again ? 0 : next);
		again = false;
	};
	onActivity(() => { clearTimeout(timer); timer = window.setTimeout(run, 800); });
	void run();
	return { refresh: () => { clearTimeout(timer); void run(); } };
}

export const engineLabel = (d: DbEndpoint) => ({ postgres: "PostgreSQL", "aurora-postgresql": "Aurora PostgreSQL", mysql: "MySQL", "aurora-mysql": "Aurora MySQL", mariadb: "MariaDB", redis: "Redis", valkey: "Valkey", memcached: "Memcached" } as Record<string, string>)[d.engine] ?? d.engine;

/** A command that connects to it from the app's machine (local port after any remap). */
export function connectCommand(d: DbEndpoint, port = d.port): string {
	const user = d.user ?? "postgres";
	if (/postgres/.test(d.engine)) return `psql "host=127.0.0.1 port=${port} user=${user} dbname=${d.dbName ?? "postgres"} sslmode=require"`;
	if (/mysql|mariadb/.test(d.engine)) return `mysql -h 127.0.0.1 -P ${port} -u ${d.user ?? "admin"} -p --ssl-mode=REQUIRED`;
	if (/redis|valkey/.test(d.engine)) return `redis-cli -h 127.0.0.1 -p ${port} ping`;
	if (/memcached/.test(d.engine)) return `printf 'stats\\r\\nquit\\r\\n' | nc 127.0.0.1 ${port}`;
	return `nc -vz 127.0.0.1 ${port}`;
}
