// README screenshots from the live site: boot, seed a few resources through
// the page's own console client, capture pages.   node scripts/screenshots.ts [SITE]

import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const SITE = process.argv[2] ?? "https://englishcompiler.github.io/unaws/";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
const page = await ctx.newPage();
const log = (m: string) => console.error(`[shots] ${m}`);
mkdirSync("docs/img", { recursive: true });

await page.goto(`${SITE}#/home`);
// The chooser first: how to connect, with the recommendation for "on this computer".
await page.locator(".choice.recommended").waitFor();
await page.waitForTimeout(400);
await page.screenshot({ path: "docs/img/choose.png" });
log("choose");
await page.locator("button", { hasText: "Start in this tab" }).click();
await page.waitForFunction(() => /Running/.test(document.querySelector(".top-status")?.textContent ?? ""), null, { timeout: 180_000 });
await page.evaluate(() => { location.hash = "#/s3"; });
await page.waitForFunction(() => (globalThis as Record<string, unknown>).awsConsole, null, { timeout: 30_000 });
log("seeding");
await page.evaluate(async () => {
	const c = (globalThis as unknown as { awsConsole: { rest(r: object): Promise<unknown>; json(s: string, t: string, i: object, v?: string): Promise<unknown>; send(r: object): Promise<unknown> } }).awsConsole;
	const put = (b: string, k: string, body: string, type = "text/plain") => c.rest({ service: "s3", method: "PUT", path: `/${b}/${k}`, headers: { "content-type": type }, body });
	for (const b of ["product-images", "invoices-2026", "app-config"]) await c.rest({ service: "s3", method: "PUT", path: `/${b}` });
	for (const [k, t] of [["hero.png", "image/png"], ["catalog/sofa.jpg", "image/jpeg"], ["catalog/lamp.jpg", "image/jpeg"], ["thumbnails/sofa-200.jpg", "image/jpeg"], ["README.txt", "text/plain"]]) await put("product-images", k!, "x".repeat(2000 + k!.length * 97), t);
	const ddb = (op: string, i: object) => c.json("dynamodb", `DynamoDB_20120810.${op}`, i, "1.0");
	await ddb("CreateTable", { TableName: "orders", AttributeDefinitions: [{ AttributeName: "orderId", AttributeType: "S" }], KeySchema: [{ AttributeName: "orderId", KeyType: "HASH" }], BillingMode: "PAY_PER_REQUEST" });
	await ddb("CreateTable", { TableName: "customers", AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }], KeySchema: [{ AttributeName: "id", KeyType: "HASH" }], BillingMode: "PAY_PER_REQUEST" });
	for (let i = 0; i < 40; i++) { try { await ddb("PutItem", { TableName: "orders", Item: { orderId: { S: "x" } } }); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
	const items = [["A-1001", "Ada Lovelace", 129.5, "shipped"], ["A-1002", "Alan Turing", 42, "paid"], ["A-1003", "Grace Hopper", 310.25, "pending"], ["A-1004", "Katherine Johnson", 18.99, "shipped"], ["A-1005", "Edsger Dijkstra", 77, "paid"]] as const;
	await ddb("DeleteItem", { TableName: "orders", Key: { orderId: { S: "x" } } });
	for (const [id, name, total, status] of items) await ddb("PutItem", { TableName: "orders", Item: { orderId: { S: id }, customer: { S: name }, total: { N: String(total) }, status: { S: status }, items: { N: String(1 + (id.charCodeAt(5) % 4)) } } });
	for (const q of ["order-events", "email-outbox"]) await c.json("sqs", "AmazonSQS.CreateQueue", { QueueName: q }, "1.0");
	await c.json("events", "AWSEvents.CreateEventBus", { Name: "shop" }, "1.1");
	await c.json("secretsmanager", "secretsmanager.CreateSecret", { Name: "prod/db-password", SecretString: "correct-horse-battery-staple", ClientRequestToken: crypto.randomUUID() });
});
const shot = async (name: string, hash: string, ready: string, after?: () => Promise<void>) => {
	await page.evaluate((h) => { location.hash = h; }, hash);
	await page.locator(ready).first().waitFor({ timeout: 60_000 });
	if (after) await after();
	await page.waitForTimeout(600);
	await page.screenshot({ path: `docs/img/${name}.png` });
	log(name);
};
// Expand the trees that tell the story.
for (const s of ["S3", "DynamoDB", "Lambda"]) await page.locator(".sidebar .nav-item.svc", { hasText: s }).locator(".chev").click();
await shot("s3", "#/s3/product-images", ".page td:has-text('hero.png')");
await shot("dynamodb", "#/dynamodb/orders", ".page td:has-text('Grace Hopper')");
await shot("lambda", "#/lambda", ".page button:has-text('New function')", async () => {
	await page.locator(".page button", { hasText: "New function" }).click();
	await page.locator(".panel input").first().fill("resize-image");
	await page.locator(".panel button", { hasText: "Create function" }).click();
	await page.locator(".page tr.click", { hasText: "resize-image" }).click();
	const inv = page.locator("section.kind", { hasText: "⚡ Invoke" });
	await inv.locator("textarea").fill('{\n  "bucket": "product-images",\n  "key": "catalog/sofa.jpg"\n}');
	await inv.locator("button.primary").click();
	await inv.locator("text=Done in").waitFor({ timeout: 90_000 });
	await inv.locator(".code").scrollIntoViewIfNeeded();
});
await shot("home", "#/home", ".dir-card", async () => { await page.locator(".scroller").evaluate((el) => { el.scrollTop = 0; }); });
await browser.close();
process.exit(0);
