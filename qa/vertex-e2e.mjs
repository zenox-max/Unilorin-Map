/**
 * Map Studio vertex-editing E2E with real mouse interactions:
 * draw a line, edit vertices (drag / add via midpoint / undo / redo),
 * save to the backend, publish, verify persisted geometry, clean up.
 * Requires QA_ALLOW_SHARED_DB=1 (writes drafts to the backend under test).
 */
import { chromium } from "@playwright/test";

const APP = process.env.QA_BASE || "http://127.0.0.1:5173/";
const API = process.env.QA_API || "http://127.0.0.1:8788";
const EMAIL = process.env.QA_ADMIN_EMAIL || "admin@unilorin.local";
const PASSWORD = process.env.QA_ADMIN_PASSWORD || "";
const log = (...a) => console.log(...a);
if (process.env.QA_ALLOW_SHARED_DB !== "1") { console.error("Refusing to run without QA_ALLOW_SHARED_DB=1 (isolated DB only)."); process.exit(2); }
if (!PASSWORD) { console.error("QA_ADMIN_PASSWORD is required."); process.exit(2); }

const apiLogin = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) }).then((r) => r.json());
const auth = { Authorization: `Bearer ${apiLogin.token}` };
const baselineIds = new Set((await fetch(`${API}/api/studio/features`, { headers: auth }).then((r) => r.json())).features?.map((f) => f.id) ?? []);

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"] });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 768 } })).newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));

// sign in via the admin dialog
await page.goto(APP + "#/admin/login", { waitUntil: "load" });
await page.waitForTimeout(2500);
await page.locator('input[aria-label="Administrator email"]').fill(EMAIL);
await page.locator('input[aria-label="Administrator password"]').fill(PASSWORD);
await page.getByRole("button", { name: /sign in as administrator/i }).click();
for (let i = 0; i < 60 && !(await page.evaluate(() => !!localStorage.getItem("unilorin-studio-token-v1"))); i++) await page.waitForTimeout(1000);
log("signed in:", await page.evaluate(() => !!localStorage.getItem("unilorin-studio-token-v1")));

await page.goto(APP + "#/studio", { waitUntil: "load" });
await page.waitForTimeout(4000);

// draw a line with the Line tool
await page.evaluate(() => document.querySelector('[data-tool="road"]').click());
await page.waitForTimeout(300);
const canvas = page.locator(".maplibregl-canvas").first();
const box = await canvas.boundingBox();
const pts = [[box.x + 700, box.y + 350], [box.x + 800, box.y + 380], [box.x + 900, box.y + 360]];
for (const [x, y] of pts) { await page.mouse.click(x, y); await page.waitForTimeout(250); }
await page.mouse.dblclick(pts[pts.length - 1][0], pts[pts.length - 1][1]);
await page.waitForTimeout(1200);
log("draft road created, vertices on map:", await page.locator(".studio-vertex").count());

// select the feature, then Edit vertices
await page.evaluate(() => document.querySelector('[data-tool="select"]').click());
await page.waitForTimeout(400);
const editVisible = async () => page.getByRole("button", { name: /^Edit vertices/ }).first().isVisible().catch(() => false);
if (!(await editVisible())) {
  // open the "Places & features" panel and pick the road we just drew
  const opener = page.getByRole("button", { name: /Places & features/i }).first();
  if (await opener.isVisible().catch(() => false)) await opener.click();
  await page.waitForTimeout(800);
  const row = page.locator(".studio-feature-row").filter({ hasText: "studio-road" }).first();
  if (await row.isVisible().catch(() => false)) { await row.click(); log("clicked feature row"); }
  else log("feature row not found; rows:", await page.locator(".studio-feature-row").count());
}
await page.waitForTimeout(500);
const editBtn = page.getByRole("button", { name: /^Edit vertices/ }).first();
if (await editBtn.isVisible().catch(() => false)) { await editBtn.click(); log("clicked Edit vertices"); }
else log("Edit vertices button not visible");
await page.waitForTimeout(600);
let vcount = await page.locator(".studio-vertex:not(.studio-vertex--mid)").count();
let mcount = await page.locator(".studio-vertex--mid").count();
log("vertex markers:", vcount, "midpoints:", mcount);

// drag the first vertex 40px right / 30px down, with undo/redo evidence
const v0 = page.locator(".studio-vertex:not(.studio-vertex--mid)").first();
const pos = async () => { const b = await page.locator(".studio-vertex:not(.studio-vertex--mid)").first().boundingBox().catch(() => null); return b ? [Math.round(b.x), Math.round(b.y)] : null; };
if (await v0.isVisible().catch(() => false)) {
  const before = await pos();
  const vb = await v0.boundingBox();
  await page.mouse.move(vb.x + vb.width / 2, vb.y + vb.height / 2);
  await page.mouse.down();
  await page.mouse.move(vb.x + vb.width / 2 + 20, vb.y + vb.height / 2 + 15, { steps: 5 });
  await page.mouse.move(vb.x + vb.width / 2 + 40, vb.y + vb.height / 2 + 30, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(700);
  const afterDrag = await pos();
  log("vertex marker pos: before", JSON.stringify(before), "afterDrag", JSON.stringify(afterDrag));
}

// add a vertex via a midpoint, then remove it with the Delete key
const mid = page.locator(".studio-vertex--mid").first();
if (await mid.isVisible().catch(() => false)) { await mid.click(); await page.waitForTimeout(700); }
const vcountAfterAdd = await page.locator(".studio-vertex:not(.studio-vertex--mid)").count();
const lastVertex = page.locator(".studio-vertex:not(.studio-vertex--mid)").last();
if (await lastVertex.isVisible().catch(() => false)) { await lastVertex.click(); await page.waitForTimeout(300); await page.keyboard.press("Delete"); await page.waitForTimeout(500); }
const vcountAfterDelete = await page.locator(".studio-vertex:not(.studio-vertex--mid)").count();
log("vertices: after midpoint add", vcountAfterAdd, "after Delete", vcountAfterDelete);

// undo / redo (markers re-render, so re-query each time)
const afterEdits = await pos();
await page.keyboard.press("Control+z");
await page.waitForTimeout(600);
const afterUndo = await pos();
await page.keyboard.press("Control+Shift+z");
await page.waitForTimeout(600);
const afterRedo = await pos();
log("undo/redo marker pos: afterEdits", JSON.stringify(afterEdits), "afterUndo", JSON.stringify(afterUndo), "afterRedo", JSON.stringify(afterRedo));

// save
const postPromise = page.waitForResponse((r) => /\/api\/studio\/features/.test(r.url()) && r.request().method() === "POST", { timeout: 60000 }).catch(() => null);
await page.locator("#studioPublishBtn").click();
await page.waitForTimeout(800);
const confirm = page.getByRole("button", { name: /^Save changes$/ }).last();
if (await confirm.isVisible().catch(() => false)) await confirm.click().catch(() => {});
const post = await postPromise;
log("save response:", post ? post.status() : "none");

// verify persisted geometry through the API
const list = await fetch(`${API}/api/studio/features`, { headers: auth }).then((r) => r.json());
const newOnes = (list.features ?? []).filter((f) => !baselineIds.has(f.id) && (f.kind === "road" || f.kind === "path"));
log("new road/path features on backend:", newOnes.length);
for (const f of newOnes) log(" ", f.id, f.properties?.name ?? "(unnamed)", f.geometry?.type, (f.geometry?.coordinates ?? []).length, "coords");

// publish + verify public feed, then delete
for (const f of newOnes) {
  const pub = await fetch(`${API}/api/studio/publish`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify({ ids: [f.id], label: "qa vertex" }) });
  const feed = await fetch(`${API}/api/public/features?perPage=500`).then((r) => r.json());
  const hit = (feed.features ?? []).find((x) => x.id === f.id);
  log("publish", f.id, pub.status, "in public feed:", !!hit, hit ? `${hit.geometry?.type} ${(hit.geometry?.coordinates ?? []).length} coords` : "");
  const del = await fetch(`${API}/api/studio/features/${encodeURIComponent(f.id)}`, { method: "DELETE", headers: auth });
  log("cleanup delete", f.id, del.status);
}
log("page errors:", JSON.stringify(pageErrors.slice(0, 5)));
await browser.close();
