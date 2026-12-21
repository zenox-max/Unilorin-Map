/**
 * Map Studio end-to-end: sign in, draw a point on the map, name it,
 * press "Save changes", verify the feature reaches the backend and
 * survives a reload, then clean it up through the API.
 */
import { chromium } from "@playwright/test";

const APP = process.env.QA_BASE || "http://127.0.0.1:5173/";
const API = process.env.QA_API || "http://127.0.0.1:8788";
const log = (...a) => console.log(...a);

// Safety gate (same rule as api-audit.mjs): this test writes drafts to the backend.
if (process.env.QA_ALLOW_SHARED_DB !== "1") {
  console.error("Refusing to run: set QA_ALLOW_SHARED_DB=1 only when the backend under test uses an isolated test database.");
  process.exit(2);
}

// Baseline: remember what already exists so cleanup only removes what this run creates.
const apiLogin = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" }) }).then((r) => r.json());
const baselineIds = new Set((await fetch(`${API}/api/studio/features`, { headers: { Authorization: `Bearer ${apiLogin.token}` } }).then((r) => r.json())).features?.map((f) => f.id) ?? []);

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"] });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 768 } })).newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));

// 1) sign in through the admin dialog
await page.goto(APP + "#/admin/login", { waitUntil: "load" });
await page.waitForTimeout(2500);
await page.locator('input[aria-label="Administrator email"]').fill("admin@unilorin.local");
await page.locator('input[aria-label="Administrator password"]').fill(process.env.QA_ADMIN_PASSWORD || "");
await page.getByRole("button", { name: /sign in as administrator/i }).click();
let token = false;
for (let i = 0; i < 60; i++) {
  await page.waitForTimeout(1500);
  token = await page.evaluate(() => !!localStorage.getItem("unilorin-studio-token-v1"));
  if (token) break;
  const statusText = await page.locator(".community-card .survey-hint").last().innerText().catch(() => "");
  if (/invalid|failed|error/i.test(statusText)) { console.log("login status:", statusText.slice(0, 160)); break; }
}
log("signed in:", token);

// 2) open studio and pick the point tool
await page.goto(APP + "#/studio", { waitUntil: "load" });
await page.waitForTimeout(4000);
const diag = await page.evaluate(() => {
  const b = document.querySelector('[data-tool="place"]');
  const studio = document.querySelector(".studio");
  const cs = studio ? getComputedStyle(studio) : null;
  const r = b.getBoundingClientRect();
  const s = studio ? studio.getBoundingClientRect() : null;
  return { buttonRect: { w: r.width, h: r.height, x: r.x, y: r.y }, studioDisplay: cs?.display, studioVisibility: cs?.visibility, studioRect: s ? { w: s.width, h: s.height, x: s.x, y: s.y } : null, hash: location.hash, viewport: { w: innerWidth, h: innerHeight } };
});
log("studio diag:", JSON.stringify(diag));
await page.locator('[data-tool="place"]').click();
await page.waitForTimeout(400);

// 3) click the map canvas centre
const canvas = page.locator(".maplibregl-canvas").first();
const box = await canvas.boundingBox();
await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2 - 60);
await page.waitForTimeout(1200);

// 4) inspect the studio inspector for a name field
const pane = page.locator("#studioInspectorPane");
log("inspector pane visible:", await pane.isVisible().catch(() => false));
const fieldInfo = await page.evaluate(() => {
  const panel = document.querySelector("#studioInspector");
  if (!panel) return [];
  return [...panel.querySelectorAll("input, textarea, select")].map((el) => ({ tag: el.tagName.toLowerCase(), type: el.type, name: el.placeholder || el.getAttribute("aria-label") || el.id }));
});
log("inspector fields:", JSON.stringify(fieldInfo).slice(0, 400));

// 5) name the new place
const nameInput = page.locator('#studioInspector input[placeholder="Name"]').first();
if (await nameInput.isVisible().catch(() => false)) {
  await nameInput.fill("QA Studio Place");
  await nameInput.press("Tab");
  await page.waitForTimeout(400);
}

// 6) Save changes and capture the backend request
page.on("request", (r) => { if (/\/api\/studio\/features/.test(r.url()) && r.method() === "POST") log("POST body names:", (r.postData() || "").match(/"name":"[^"]*"/g)?.slice(0, 5)); });
const reqPromise = page.waitForRequest((r) => /\/api\/studio\/features/.test(r.url()) && r.method() === "POST", { timeout: 30000 }).catch(() => null);
const respPromise = page.waitForResponse((r) => /\/api\/studio\/features/.test(r.url()) && r.request().method() === "POST", { timeout: 30000 }).catch(() => null);
await page.locator("#studioPublishBtn").click();
await page.waitForTimeout(500);
// the save dialog may ask to confirm
const confirm = page.getByRole("button", { name: /save|publish|confirm/i }).filter({ hasNot: page.locator("#studioPublishBtn") }).first();
if (await confirm.isVisible().catch(() => false)) {
  log("confirm dialog button:", await confirm.innerText().catch(() => ""));
  await confirm.click().catch(() => {});
}
const req = await reqPromise;
const resp = await respPromise;
log("bulk request fired:", !!req, req ? req.url() : "");
log("bulk response:", resp ? resp.status() : "none");

// 7) verify through the API
const login = apiLogin;
const list = await fetch(`${API}/api/studio/features`, { headers: { Authorization: `Bearer ${login.token}` } }).then((r) => r.json());
log("backend features:", JSON.stringify((list.features ?? []).map((f) => ({ id: f.id, name: f.properties?.name, state: f.publishState }))).slice(0, 400));
const mine = (list.features ?? []).filter((f) => f.properties?.name === "QA Studio Place");
log("backend has QA Studio Place:", mine.length, mine.map((f) => f.id).join(","));

// 8) persistence across reload
await page.reload({ waitUntil: "load" });
await page.waitForTimeout(3500);
const ls = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes("studio")));
const persisted = await page.evaluate(() => JSON.stringify(localStorage).includes("QA Studio Place"));
log("studio localStorage keys:", JSON.stringify(ls), "draft persists after reload:", persisted);

// 9) cleanup through the API: delete everything this run created
const after = await fetch(`${API}/api/studio/features`, { headers: { Authorization: `Bearer ${login.token}` } }).then((r) => r.json());
const created = (after.features ?? []).filter((f) => !baselineIds.has(f.id));
for (const f of created) {
  const del = await fetch(`${API}/api/studio/features/${encodeURIComponent(f.id)}`, { method: "DELETE", headers: { Authorization: `Bearer ${login.token}` } });
  if (del.status !== 200) log("cleanup failed", f.id, del.status);
}
log("cleanup deleted", created.length, "features created by this run");
log("page errors:", JSON.stringify(pageErrors.slice(0, 5)));
await browser.close();
