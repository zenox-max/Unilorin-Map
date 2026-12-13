import { chromium } from "@playwright/test";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/";
const BASE = "http://127.0.0.1:5173/";
const BUILDING_ID = "sync-test-building-1";
const PATH_ID = "sync-test-path-1";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 160)));
// Mock auth (same pattern as studio-id-test): with a backend URL configured, Studio requires a session.
await page.route("**/api/auth/me", (r) => r.fulfill({
  status: 200, contentType: "application/json",
  body: JSON.stringify({
    user: { id: 1, email: "test@example.com", role: "editor" },
    experience: "user",
    permissions: ["map.view", "map.navigate", "places.view", "places.create", "places.suggest", "reviews.create", "ratings.create", "media.upload", "profile.view", "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish"],
  }),
}));
// Mock the Studio backend too: with a backend URL configured, the geo-sync backend adapter would call it with the fake test token (401 → failed).
await page.route("**/api/studio/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k); });
await page.evaluate(() => {
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("unilorin-studio-user-v1", JSON.stringify({ id: 1, email: "test@example.com", role: "editor" }));
});
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
const wait = (ms) => page.waitForTimeout(ms);
// Two sidebar instances (admin/user nav) match the studio link — click the visible one.
const openStudio = () => page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="studio"]')];
  (btns.find((b) => b.offsetParent !== null) ?? btns[0])?.click();
});

// Seed a Studio draft exactly as the editor would produce it (stable IDs,
// confirmed category metadata) — a road between two real places + a building.
await page.evaluate(async () => {
  const res = await fetch("/places.geojson");
  const data = await res.json();
  const find = (name) => data.features.find((f) => f.properties.common_name === name);
  const lib = find("University Library").properties;
  const senate = find("Senate Building").properties;
  const libPt = [lib.centroid_lng, lib.centroid_lat];
  const senPt = [senate.centroid_lng, senate.centroid_lat];
  const mid = [(libPt[0] + senPt[0]) / 2, (libPt[1] + senPt[1]) / 2];
  const now = new Date().toISOString();
  const d = 0.0006, h = 0.0004;
  const ring = [
    [libPt[0] - d, libPt[1] - h], [libPt[0] + d, libPt[1] - h],
    [libPt[0] + d, libPt[1] + h], [libPt[0] - d, libPt[1] + h],
    [libPt[0] - d, libPt[1] - h],
  ];
  const features = [
    {
      id: "sync-test-building-1", kind: "building",
      geometry: { type: "Polygon", coordinates: [ring] },
      properties: { name: "Sync Test Hall", category: "facility", levels: 2, verification: "provisional" },
      source: "studio", updated_at: now,
    },
    {
      id: "sync-test-path-1", kind: "path",
      geometry: { type: "LineString", coordinates: [libPt, mid, senPt] },
      properties: { name: "Sync Test Walkway", road_type: "footway", pedestrian: "yes", vehicle: "no", verification: "provisional" },
      source: "studio", updated_at: now,
    },
  ];
  localStorage.setItem("unilorin-studio-draft-v1", JSON.stringify(features));
});
const geoState = () => page.evaluate((ids) => {
  const svc = window.__UNILORIN_MODULES__?.services?.get("geographic-sync");
  if (!svc) return null;
  return {
    building: svc.getRecord(ids.building) ?? null,
    path: svc.getRecord(ids.path) ?? null,
    pathReport: svc.routingGraph.reportFor(ids.path),
    summary: svc.summary(),
    systems: svc.systemIds(),
  };
}, { building: BUILDING_ID, path: PATH_ID });
// Poll until the async publish pipeline reaches the expected state (fixed sleeps raced it under load).
const waitForSync = (buildingStatus) => page.waitForFunction(({ bId, pId, want }) => {
  const svc = window.__UNILORIN_MODULES__?.services?.get("geographic-sync");
  const b = svc?.getRecord(bId);
  const p = svc?.getRecord(pId);
  return svc && b?.status === want && p?.status === "synchronized" && svc.routingGraph.reportFor(pId)?.routableFoot === true;
}, { bId: BUILDING_ID, pId: PATH_ID, want: buildingStatus }, { timeout: 30000 }).catch(() => {});

// 1. Open Studio: seeded draft loads, both features listed (no manual registration anywhere)
await openStudio();
await wait(1800);
const listText1 = (await page.locator("#studioFeatureList").textContent().catch(() => "")) || "";
log("1 studio opens seeded draft features", /Sync Test Hall/.test(listText1) && /Sync Test Walkway/.test(listText1), "");
await page.screenshot({ path: OUT + "geosync-studio-draft.png" });

// 2. Automatic category detection: renaming to “…Hospital” suggests Health; editor applies it
// Places/features list lives in its own rail panel now (not the left sidebar).
await page.locator('.studio-rail__btn[data-panel="features"]').click();
await wait(500);
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Sync Test Hall" }).click();
await wait(900);
await page.locator("#studioInspector .studio-field input").first().fill("Sync Test Hospital");
await wait(700);
const suggestionText = (await page.locator(".studio-category-suggestion").textContent().catch(() => "")) || "";
const t2a = /Suggested category: Health/.test(suggestionText);
await page.locator(".studio-category-suggestion .button").click();
await wait(400);
const catVal = await page.locator("#studioInspector select").first().evaluate((el) => el.value).catch(() => "");
const t2b = catVal === "health";
await page.locator("#studioInspector").getByRole("button", { name: "Save feature" }).click();
await wait(900);
log("2 category suggestion applied (Hospital → health)", t2a && t2b, `suggestion="${suggestionText.trim().slice(0, 60)}" category=${catVal}`);

// 3. Publish → automatic pipeline registers both features with every dependent system
await page.locator("#studioPublishBtn").click();
await wait(900);
await page.locator(".modal-card").getByRole("button", { name: "Save changes", exact: true }).click();
await waitForSync("synchronized");
const st3 = await geoState();
const bSys = (st3?.building?.systems ?? []).map((s) => s.system);
const t3 = !!st3
  && st3.building?.status === "synchronized"
  && st3.path?.status === "synchronized"
  && bSys.includes("search-index") && bSys.includes("buildings-3d") && bSys.includes("map-layers")
  && st3.pathReport?.routableFoot === true
  && st3.summary?.routerRebuildNeeded === true
  && (st3.systems ?? []).includes("routing-graph");
log("3 publish pipeline: synced + routable + rebuild flagged", t3, `building=${st3?.building?.status} path=${st3?.path?.status} routableFoot=${st3?.pathReport?.routableFoot} systems=${(st3?.systems ?? []).join(",")}`);
const syncPanelText = (await page.locator("#studioSync").textContent().catch(() => "")) || "";
log("3b synchronization panel shows statuses", /synchronized/i.test(syncPanelText), syncPanelText.replace(/\s+/g, " ").slice(0, 160));
await page.screenshot({ path: OUT + "geosync-after-publish.png" });

// 4. Building appears in global search + place details with the confirmed category
await page.locator("#studioExitBtn").click();
await wait(1300);
const searchInput = page.getByPlaceholder(/Search UNILORIN/);
await searchInput.click();
await searchInput.fill("Sync Test Hospital");
await wait(1200);
const t4a = (await page.locator(".search-results").textContent().catch(() => "")).includes("Sync Test Hospital");
await page.locator(".search-result", { hasText: "Sync Test Hospital" }).first().click().catch(() => {});
await wait(1300);
const detailTitle = (await page.locator(".location-panel__title").textContent().catch(() => "")) || "";
const detailSub = (await page.locator(".location-panel__subtitle").textContent().catch(() => "")) || "";
log("4 building searchable + details (Health)", t4a && /Sync Test Hospital/.test(detailTitle) && /Health/.test(detailSub), `title="${detailTitle}" sub="${detailSub}"`);
await page.keyboard.press("Escape");
await wait(600);

// 5. Road/path appears on the main map surface (saved paths) without manual registration
await page.locator(".sidebar-link", { hasText: "Saved & add place" }).click();
await wait(1000);
const savedText = (await page.locator(".saved-places").textContent().catch(() => "")) || "";
log("5 published path listed in My places (main map layer data)", /Sync Test Walkway/.test(savedText), "");
await page.locator(".saved-places__head .back-btn").click().catch(() => {});
await wait(700);

// 6. Restart: both features remain — search finds the building, routing graph rebuilds itself
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6500);
const st6 = await geoState();
const t6a = st6?.pathReport?.routableFoot === true && st6?.building?.status === "synchronized";
await searchInput.click();
await searchInput.fill("Sync Test Hospital");
await wait(1200);
const t6b = (await page.locator(".search-results").textContent().catch(() => "")).includes("Sync Test Hospital");
log("6 restart persistence: graph rebuilt + search intact", t6a && t6b, `routableFoot=${st6?.pathReport?.routableFoot} building=${st6?.building?.status}`);

// 7. Removal sync: delete the building from the draft, re-publish → gone from search everywhere
await page.evaluate(() => {
  const raw = localStorage.getItem("unilorin-studio-draft-v1");
  const feats = (JSON.parse(raw || "[]")).filter((f) => f.id !== "sync-test-building-1");
  localStorage.setItem("unilorin-studio-draft-v1", JSON.stringify(feats));
});
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6500);
await openStudio();
await wait(1500);
await page.locator("#studioPublishBtn").click();
await wait(900);
await page.locator(".modal-card").getByRole("button", { name: "Save changes", exact: true }).click();
await page.waitForFunction(({ bId, pId }) => {
  const svc = window.__UNILORIN_MODULES__?.services?.get("geographic-sync");
  return svc && !svc.getRecord(bId) && svc.routingGraph.reportFor(pId)?.routableFoot === true;
}, { bId: BUILDING_ID, pId: PATH_ID }, { timeout: 30000 }).catch(() => {});
const st7 = await geoState();
const t7a = st7?.building === null && st7?.pathReport?.routableFoot === true;
await page.locator("#studioExitBtn").click();
await wait(1200);
await searchInput.click();
await searchInput.fill("Sync Test Hospital");
await wait(1200);
const resultsText = (await page.locator(".search-results").textContent().catch(() => "")) || "";
const t7b = !resultsText.includes("Sync Test Hospital");
log("7 removal propagates (search record gone, path still routable)", t7a && t7b, `buildingRecord=${st7?.building?.status ?? "none"} searchCleared=${t7b}`);
await page.screenshot({ path: OUT + "geosync-after-removal.png" });

console.log(`SUMMARY: ${results.filter(Boolean).length}/${results.length} passed`);
await ctx.close();
await browser.close();
