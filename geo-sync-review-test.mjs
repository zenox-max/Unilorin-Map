import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const PATH_ID = "sync-review-path";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 160)));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k); });
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
const wait = (ms) => page.waitForTimeout(ms);
const geoState = () => page.evaluate((id) => {
  const svc = window.__UNILORIN_MODULES__?.services?.get("geographic-sync");
  if (!svc) return null;
  return { rec: svc.getRecord(id) ?? null, report: svc.routingGraph.reportFor(id), summary: svc.summary() };
}, PATH_ID);

// Seed a disconnected footpath (far from every campus place/segment)
await page.evaluate(() => {
  const now = new Date().toISOString();
  localStorage.setItem("unilorin-studio-draft-v1", JSON.stringify([{
    id: "sync-review-path", kind: "path",
    geometry: { type: "LineString", coordinates: [[4.56, 8.39], [4.565, 8.395], [4.57, 8.40]] },
    properties: { name: "Disconnected Test Path", road_type: "footway", pedestrian: "yes", vehicle: "no", verification: "provisional" },
    source: "studio", updated_at: now,
  }]));
});
await page.locator('.sidebar-link[data-view="studio"]').click();
await wait(1800);
await page.locator("#studioPublishBtn").click();
await wait(900);
await page.locator(".modal-card").getByRole("button", { name: "Publish", exact: true }).click();
await wait(3000);
const st1 = await geoState();
const retryEnabled1 = await page.locator("#studioSyncRetryBtn").isEnabled().catch(() => false);
log("1 disconnected line publishes but is Needs review (not routable)", st1?.rec?.status === "needs-review" && st1?.report?.routableFoot === false && st1?.summary?.byStatus["needs-review"] === 1 && retryEnabled1, `status=${st1?.rec?.status} routable=${st1?.report?.routableFoot} retryEnabled=${retryEnabled1} msg="${st1?.rec?.message}"`);

// Fix the geometry in the draft (connect Library → Senate), reload, retry from the panel
await page.locator("#studioExitBtn").click();
await wait(1000);
await page.evaluate(async () => {
  const res = await fetch("/places.geojson");
  const data = await res.json();
  const c = (name) => { const p = data.features.find((f) => f.properties.common_name === name).properties; return [p.centroid_lng, p.centroid_lat]; };
  const lib = c("University Library"), sen = c("Senate Building");
  const feats = JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]");
  for (const f of feats) if (f.id === "sync-review-path") f.geometry.coordinates = [lib, [(lib[0] + sen[0]) / 2, (lib[1] + sen[1]) / 2], sen];
  localStorage.setItem("unilorin-studio-draft-v1", JSON.stringify(feats));
});
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6500);
await page.locator('.sidebar-link[data-view="studio"]').click();
await wait(1800);
await page.locator('.studio-rail__btn[data-panel="sync"]').click();
await wait(500);
await page.locator("#studioSyncRetryBtn").click();
await wait(3000);
const st2 = await geoState();
log("2 retry after connecting geometry → Synchronized + routable", st2?.rec?.status === "synchronized" && st2?.report?.routableFoot === true, `status=${st2?.rec?.status} routable=${st2?.report?.routableFoot}`);
console.log(`SUMMARY: ${results.filter(Boolean).length}/${results.length} passed`);
await ctx.close();
await browser.close();
