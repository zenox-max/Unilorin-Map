import { chromium } from "@playwright/test";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/";
const BASE = "http://127.0.0.1:5173/";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
await page.route("**/api/auth/me", (r) => r.fulfill({
  status: 200, contentType: "application/json",
  body: JSON.stringify({
    user: { id: 1, email: "test@example.com", role: "editor" },
    experience: "user",
    permissions: ["map.view", "map.navigate", "places.view", "places.create", "places.suggest", "reviews.create", "ratings.create", "media.upload", "profile.view", "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish"],
  }),
}));

page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 180)));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k); });
await page.evaluate(() => {
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("ilorin-studio-user-v1".replace("ilorin", "unilorin"), JSON.stringify({ id: 1, email: "test@example.com", role: "editor" }));
  // Step 8/9 assert the authored model on the main-map 3D layer, which only syncs in Photorealistic mode.
  localStorage.setItem("unilorin-settings-v2", JSON.stringify({ photoreal3d: true }));
});

await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.waitForFunction(() => { const s = document.querySelector("#splash"); if (!s) return true; const cs = getComputedStyle(s); return cs.opacity === "0" || cs.visibility === "hidden" || cs.display === "none" || cs.pointerEvents === "none"; }, { timeout: 30000 }).catch(() => {});
const wait = (ms) => page.waitForTimeout(ms);
// Geometry operations live in a collapsed inspector section now — expand it before using its controls.
const openGeometrySection = async () => {
  const head = page.locator('button[data-studio-section="geometry"]');
  if ((await head.getAttribute("aria-expanded").catch(() => "")) === "false") await head.click();
  await wait(350);
};
const draft = () => page.evaluate(() => JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]"));
const byName = (feats, name) => feats.find((f) => f.properties?.name === name);
const proj = (pt) => page.evaluate(([lng, lat]) => { const p = window.__UNILORIN_MAP__.project([lng, lat]); return { x: p.x, y: p.y }; }, pt);

// Seed: reference walkway + rough offset copy, a wiggly path, a skewed quad building, two rectangular halls
await page.evaluate(async () => {
  const res = await fetch("/places.geojson");
  const data = await res.json();
  const cent = (name) => { const p = data.features.find((f) => f.properties.common_name === name).properties; return [p.centroid_lng, p.centroid_lat]; };
  const lib = cent("University Library"), sen = cent("Senate Building");
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const off = (p, dlng, dlat) => [p[0] + dlng, p[1] + dlat];
  const now = new Date().toISOString();
  const rect = (c, hx, hy) => [[c[0] - hx, c[1] - hy], [c[0] + hx, c[1] - hy], [c[0] + hx, c[1] + hy], [c[0] - hx, c[1] + hy], [c[0] - hx, c[1] - hy]];
  const skewC = off(sen, 0.0016, -0.0016);
  const skew = [[skewC[0] - 0.0011, skewC[1] - 0.0007], [skewC[0] + 0.0008, skewC[1] - 0.0003], [skewC[0] + 0.0013, skewC[1] + 0.0007], [skewC[0] - 0.0006, skewC[1] + 0.0011], [skewC[0] - 0.0011, skewC[1] - 0.0007]];
  const wigglyBase = off(sen, 0.0022, 0.0004);
  const wigglyEnd = off(wigglyBase, 0.0018, 0.0008);
  const wiggly = [wigglyBase, lerp(wigglyBase, wigglyEnd, 0.25).map((v, i) => v + (i === 1 ? 0.00022 : 0)), lerp(wigglyBase, wigglyEnd, 0.5).map((v, i) => v + (i === 1 ? -0.00022 : 0)), lerp(wigglyBase, wigglyEnd, 0.75).map((v, i) => v + (i === 1 ? 0.00022 : 0)), wigglyEnd];
  const refWalk = [lib, lerp(lib, sen, 0.33), lerp(lib, sen, 0.66), sen];
  const rough = [lib, off(lerp(lib, sen, 0.33), 0, 0.00012), off(lerp(lib, sen, 0.66), 0, 0.00012), sen];
  const feats = [
    { id: "ov-ref-walk", kind: "path", geometry: { type: "LineString", coordinates: refWalk }, properties: { name: "Reference Walkway", road_type: "footway", pedestrian: "yes", vehicle: "no", verification: "provisional" }, source: "studio", updated_at: now },
    { id: "ov-rough-path", kind: "path", geometry: { type: "LineString", coordinates: rough }, properties: { name: "Rough Path", road_type: "footway", pedestrian: "yes", vehicle: "no", verification: "provisional" }, source: "studio", updated_at: now },
    { id: "ov-wiggly", kind: "path", geometry: { type: "LineString", coordinates: wiggly }, properties: { name: "Wiggly Path", road_type: "footway", pedestrian: "yes", vehicle: "no", verification: "provisional" }, source: "studio", updated_at: now },
    { id: "ov-skew-hall", kind: "building", geometry: { type: "Polygon", coordinates: [skew] }, properties: { name: "Skew Hall", category: "facility", levels: 2, verification: "provisional" }, source: "studio", updated_at: now },
    { id: "ov-model-hall", kind: "building", geometry: { type: "Polygon", coordinates: [rect(off(lib, -0.0012, -0.0016), 0.00028, 0.0002)] }, properties: { name: "Model Hall", category: "lecture_hall", levels: 3, verification: "provisional" }, source: "studio", updated_at: now },
    { id: "ov-hole-hall", kind: "building", geometry: { type: "Polygon", coordinates: [rect(off(sen, -0.0018, 0.0012), 0.00045, 0.0003)] }, properties: { name: "Hole Hall", category: "facility", levels: 1, verification: "provisional" }, source: "studio", updated_at: now },
  ];
  localStorage.setItem("unilorin-studio-draft-v1", JSON.stringify(feats));
  window.__OV_SEED__ = { lib, sen };
});

const cornerErr = (ring) => {
  const pts = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring;
  const mx = 111320 * Math.cos((pts[0][1] * Math.PI) / 180), my = 110540;
  const L = pts.map((p) => [(p[0] - pts[0][0]) * mx, (p[1] - pts[0][1]) * my]);
  let sum = 0;
  for (let i = 0; i < L.length; i++) {
    const a = L[(i - 1 + L.length) % L.length], c = L[i], b = L[(i + 1) % L.length];
    const a1 = Math.atan2(a[1] - c[1], a[0] - c[0]) * 180 / Math.PI;
    const a2 = Math.atan2(b[1] - c[1], b[0] - c[0]) * 180 / Math.PI;
    let ang = Math.abs(a1 - a2); if (ang > 180) ang = 360 - ang;
    sum += Math.abs(ang - 90);
  }
  return sum / L.length;
};
const distToChordMax = (coords) => {
  const a = coords[0], b = coords[coords.length - 1];
  const mx = 111320 * Math.cos((a[1] * Math.PI) / 180), my = 110540;
  const A = [0, 0], B = [(b[0] - a[0]) * mx, (b[1] - a[1]) * my];
  const dx = B[0] - A[0], dy = B[1] - A[1], len2 = dx * dx + dy * dy || 1;
  let m = 0;
  for (const p of coords.slice(1, -1)) {
    const P = [(p[0] - a[0]) * mx, (p[1] - a[1]) * my];
    const t = Math.max(0, Math.min(1, ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / len2));
    m = Math.max(m, Math.hypot(P[0] - (A[0] + t * dx), P[1] - (A[1] + t * dy)));
  }
  return m;
};
const meanDistToPolyline = (pts, line) => {
  const mx = 111320 * Math.cos((pts[0][1] * Math.PI) / 180), my = 110540;
  const toL = (p) => [(p[0] - pts[0][0]) * mx, (p[1] - pts[0][1]) * my];
  const L = line.map(toL);
  let sum = 0;
  for (const p of pts) {
    const P = toL(p);
    let best = Infinity;
    for (let i = 1; i < L.length; i++) {
      const A = L[i - 1], B = L[i];
      const dx = B[0] - A[0], dy = B[1] - A[1], len2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / len2));
      best = Math.min(best, Math.hypot(P[0] - (A[0] + t * dx), P[1] - (A[1] + t * dy)));
    }
    sum += best;
  }
  return sum / pts.length;
};
const ringArea = (ring) => {
  const mx = 111320 * Math.cos((ring[0][1] * Math.PI) / 180), my = 110540;
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    s += (a[0] * mx) * (b[1] * my) - (b[0] * mx) * (a[1] * my);
  }
  return Math.abs(s) / 2;
};

// Open Studio
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="studio"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await page.locator(".studio").waitFor({ state: "visible", timeout: 20000 }).catch(() => {});
await wait(1200);
const t0 = await page.locator(".studio").isVisible();
log("0 studio opens with overhaul build", t0);

// 1. Straighten (S) with preview, undo, redo
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Wiggly Path" }).click();
await wait(900);
const wigglyBefore = byName(await draft(), "Wiggly Path")?.geometry?.coordinates ?? [];
const devBefore = distToChordMax(wigglyBefore);
await page.keyboard.press("s");
await wait(700);
const preview1 = await page.locator("#studioPreviewBar").isVisible();
await page.keyboard.press("Enter");
await wait(900);
const wigglyAfter = byName(await draft(), "Wiggly Path")?.geometry?.coordinates ?? [];
const devAfter = distToChordMax(wigglyAfter);
await page.keyboard.press("Control+z");
await wait(800);
const devUndo = distToChordMax(byName(await draft(), "Wiggly Path")?.geometry?.coordinates ?? []);
await page.keyboard.press("Control+Shift+z");
await wait(800);
const devRedo = distToChordMax(byName(await draft(), "Wiggly Path")?.geometry?.coordinates ?? []);
log("1 straighten preview + apply + undo/redo", preview1 && devBefore > 10 && devAfter < 2 && devUndo > 10 && devRedo < 2, `dev ${devBefore.toFixed(1)}→${devAfter.toFixed(1)} undo=${devUndo.toFixed(1)} redo=${devRedo.toFixed(1)} preview=${preview1}`);

// 2. Square (Q) a skewed building
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Skew Hall" }).click();
await wait(900);
const skewBefore = cornerErr(byName(await draft(), "Skew Hall")?.geometry?.coordinates?.[0] ?? []);
await page.keyboard.press("q");
await wait(700);
const preview2 = await page.locator("#studioPreviewBar").isVisible();
await page.keyboard.press("Enter");
await wait(900);
const skewRingAfter = byName(await draft(), "Skew Hall")?.geometry?.coordinates?.[0] ?? [];
const skewAfter = cornerErr(skewRingAfter);
log("2 square (Q) reduces corner error", preview2 && skewAfter < skewBefore - 3, `corner err ${skewBefore.toFixed(1)}°→${skewAfter.toFixed(1)}° preview=${preview2}`);

// 3. Freehand tracing
const pathsBefore3 = (await draft()).filter((f) => f.kind === "path").length;
await page.evaluate(() => document.querySelector(".studio-inspector__back")?.click());
await wait(400);
await page.locator(".studio-presetpanel__item", { hasText: "Footpath" }).first().click();
await wait(400);
await page.locator("#studioFreehandBtn").click();
await wait(300);
await page.mouse.move(640, 420);
await page.mouse.down();
await page.mouse.move(760, 450, { steps: 8 });
await page.mouse.move(860, 500, { steps: 8 });
await page.mouse.move(940, 470, { steps: 8 });
await page.mouse.up();
await wait(1200);
const paths3 = (await draft()).filter((f) => f.kind === "path");
const traced = paths3[paths3.length - 1];
await page.locator("#studioFreehandBtn").click();
await wait(300);
log("3 freehand trace creates a multi-vertex path", paths3.length === pathsBefore3 + 1 && (traced?.geometry?.coordinates?.length ?? 0) >= 4, `paths ${pathsBefore3}→${paths3.length} pts=${traced?.geometry?.coordinates?.length}`);

// 4. Align to Visible Path against edited reference, endpoints preserved
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Rough Path" }).click();
await wait(900);
const roughBefore = byName(await draft(), "Rough Path")?.geometry?.coordinates ?? [];
const refLine = byName(await draft(), "Reference Walkway")?.geometry?.coordinates ?? [];
const meanBefore = meanDistToPolyline(roughBefore, refLine);
await openGeometrySection();
await page.locator(".studio-op-align-ref").selectOption("edited");
await page.locator(".studio-op-btn", { hasText: "Align to Visible Path" }).click();
await wait(900);
const previewText4 = (await page.locator("#studioPreviewText").textContent().catch(() => "")) || "";
const preview4 = await page.locator("#studioPreviewBar").isVisible();
await page.locator("#studioPreviewApply").click();
await wait(1000);
const roughAfter = byName(await draft(), "Rough Path")?.geometry?.coordinates ?? [];
const meanAfter = meanDistToPolyline(roughAfter, refLine);
const endsKept = JSON.stringify(roughAfter[0]) === JSON.stringify(roughBefore[0]) && JSON.stringify(roughAfter[roughAfter.length - 1]) === JSON.stringify(roughBefore[roughBefore.length - 1]);
log("4 align to visible path (preview + apply)", preview4 && /coverage/.test(previewText4) && endsKept && meanAfter < meanBefore, `preview="${previewText4.slice(0, 110)}" ends=${endsKept} meanDist ${meanBefore.toFixed(1)}→${meanAfter.toFixed(1)}m`);

// 5. Split Reference Walkway then merge back (shared endpoints restored)
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Reference Walkway" }).first().click();
await wait(900);
await openGeometrySection();
await page.locator(".studio-ops .button", { hasText: "Split line" }).click();
await wait(1000);
const parts5 = (await draft()).filter((f) => f.properties?.name === "Reference Walkway");
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Reference Walkway" }).nth(1).click();
await wait(700);
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Reference Walkway" }).nth(0).click({ modifiers: ["Shift"] });
await wait(800);
await page.locator("#studioInspector .button", { hasText: "Merge selected" }).click();
await wait(1000);
const merged5 = (await draft()).filter((f) => f.properties?.name === "Reference Walkway");
const ends5 = merged5[0]?.geometry?.coordinates;
const endsOk = ends5 && JSON.stringify(ends5[0]) === JSON.stringify(refLine[0]) && JSON.stringify(ends5[ends5.length - 1]) === JSON.stringify(refLine[refLine.length - 1]);
log("5 split + join restores single connected line", parts5.length === 2 && merged5.length === 1 && endsOk, `parts=${parts5.length} merged=${merged5.length} endsKept=${endsOk}`);

// 6. Hole (courtyard) in Hole Hall
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Hole Hall" }).click();
await wait(900);
const holeHall = byName(await draft(), "Hole Hall");
const hc = holeHall.geometry.coordinates[0];
const hcx = hc.reduce((s, p) => s + p[0], 0) / hc.length;
const hcy = hc.reduce((s, p) => s + p[1], 0) / hc.length;
await openGeometrySection();
await page.locator(".studio-ops .button", { hasText: "Add hole" }).click();
await wait(500);
for (const [dx, dy] of [[-0.0003, -0.0002], [0.0003, -0.0002], [0.0003, 0.0002]]) {
  const sp = await proj([hcx + dx, hcy + dy]);
  await page.mouse.click(sp.x, sp.y);
  await wait(250);
}
const spLast = await proj([hcx - 0.0003, hcy + 0.0002]);
await page.mouse.click(spLast.x, spLast.y, { clickCount: 2 });
await wait(1100);
const holeAfter = byName(await draft(), "Hole Hall");
const rings6 = holeAfter?.geometry?.coordinates?.length ?? 0;
log("6 courtyard hole added to building", rings6 === 2, `rings=${rings6}`);

// 7. Rotate Model Hall footprint by 30° (previewed)
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Model Hall" }).click();
await wait(900);
const mhBefore = byName(await draft(), "Model Hall")?.geometry?.coordinates?.[0] ?? [];
const areaBefore7 = ringArea(mhBefore);
await openGeometrySection();
await page.locator(".studio-op-rotate").fill("30");
await page.locator(".studio-op-btn", { hasText: "Rotate by angle" }).click();
await wait(700);
const preview7 = await page.locator("#studioPreviewBar").isVisible();
await page.keyboard.press("Enter");
await wait(900);
const mhAfter = byName(await draft(), "Model Hall")?.geometry?.coordinates?.[0] ?? [];
const areaAfter7 = ringArea(mhAfter);
const moved7 = JSON.stringify(mhBefore) !== JSON.stringify(mhAfter);
log("7 rotate footprint preserves area", preview7 && moved7 && Math.abs(areaAfter7 - areaBefore7) / areaBefore7 < 0.1, `preview=${preview7} moved=${moved7} area ${Math.round(areaBefore7)}→${Math.round(areaAfter7)}`);

// 8. 3D modelling workspace: dimensions, roof, materials, windows, door, details, save
await page.locator('button[data-studio-section="model3d"]').click();
await wait(500);
await page.locator(".studio-model-open").click();
await wait(2500);
const editorVisible = await page.locator(".bm-editor").isVisible();
const canvasBox = await page.locator(".bm-canvas").boundingBox().catch(() => null);
await page.screenshot({ path: OUT + "studio-overhaul-3d-editor.png" });
const setNum = async (sel, val) => page.evaluate(([s2, v2]) => {
  const el = document.querySelector(s2);
  el.value = v2;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}, [sel, String(val)]);
await setNum(".bm-height", 18);
await setNum(".bm-floors", 5);
await page.locator(".bm-roof-type").selectOption("gable");
await setNum(".bm-roof-height", 3.2);
await page.locator('.bm-material-preset[data-part="wall"]').selectOption("brick");
await page.locator('.bm-material-preset[data-part="roof"]').selectOption("ceramic-roof");
await page.evaluate(() => {
  const setColor = (sel, v) => { const el = document.querySelector(sel); if (el) { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); } };
  setColor('.bm-material-color[data-part="wall"]', "#9c5a45");
  setColor('.bm-material-color[data-part="roof"]', "#7d4436");
});
await setNum(".bm-windows-rows", 3);
await setNum(".bm-door-width", 2.2);
await page.locator(".bm-balconies").check();
await wait(1200);
await page.screenshot({ path: OUT + "studio-overhaul-3d-modelled.png" });
await page.locator(".bm-save").click();
await wait(1500);
const modelState = await page.evaluate(() => {
  const models = JSON.parse(localStorage.getItem("unilorin-building-models-v1") || "[]");
  const m = models.find((x) => x.featureId === "ov-model-hall");
  const layer = window.__UNILORIN_BUILDING_LAYER__;
  return {
    found: !!m,
    heightM: m?.heightM, floors: m?.floors, roof: m?.roof?.type,
    wallPreset: m?.materials?.wall?.preset, wallColor: m?.materials?.wall?.color,
    windowsRows: m?.windows?.rows, balconies: m?.components?.balconies,
    version: m?.version,
    groups: layer?.debug?.groups ?? -1,
  };
});
const saveStateText = (await page.locator(".bm-editor__savestate").textContent().catch(() => "")) || "";
await page.locator(".bm-editor__close").click();
await wait(800);
const editorClosed = !(await page.locator(".bm-editor").isVisible().catch(() => false));
log("8 3D editor: height/floors/roof/materials/windows/details saved + on map layer",
  editorVisible && canvasBox && canvasBox.width > 200 && modelState.found && modelState.heightM === 18 && modelState.floors === 5 && modelState.roof === "gable" && modelState.wallPreset === "brick" && modelState.windowsRows === 3 && modelState.balconies === true && modelState.groups >= 1 && editorClosed,
  `state=${JSON.stringify(modelState)} save="${saveStateText}" canvas=${canvasBox ? Math.round(canvasBox.width) + "x" + Math.round(canvasBox.height) : "none"}`);

// 9. Main map 3D: pitch the map, model visible in place, screenshot
await page.locator("#studioExitBtn").click();
await wait(1200);
await page.evaluate((centre) => {
  window.__UNILORIN_MAP__.flyTo({ center: centre, zoom: 18, pitch: 55, bearing: -20, duration: 1500 });
}, [hc[0][0], hc[0][1]]);
await wait(2500);
await page.evaluate(() => { const m = JSON.parse(localStorage.getItem("unilorin-building-models-v1") || "[]"); const hall = (JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]")).find((f) => f.id === "ov-model-hall"); const c = hall.geometry.coordinates[0][0]; window.__UNILORIN_MAP__.flyTo({ center: [c[0] + 0.0012, c[1] - 0.0004], zoom: 18, pitch: 55, bearing: -20, duration: 1200 }); });
await wait(2500);
const layerState9 = await page.evaluate(() => {
  const m = window.__UNILORIN_MAP__;
  const has = !!m?.getLayer?.("studio-building-models");
  return { has, vis: has ? m.getLayoutProperty("studio-building-models", "visibility") : "no-layer", debug: window.__UNILORIN_BUILDING_DEBUG__ };
});
await page.screenshot({ path: OUT + "studio-overhaul-main3d.png" });
log("9 authored model renders on the main 3D map", layerState9.has && (layerState9.vis === "visible" || layerState9.vis === undefined) && (layerState9.debug?.groups ?? 0) >= 1, JSON.stringify(layerState9));

// 10. Persistence across restart + keyboard map (? help, 1/2 tools)
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6500);
const feats10 = await draft();
const rough10 = byName(feats10, "Rough Path")?.geometry?.coordinates ?? [];
const model10 = await page.evaluate(() => {
  const models = JSON.parse(localStorage.getItem("unilorin-building-models-v1") || "[]");
  const m = models.find((x) => x.featureId === "ov-model-hall");
  return m ? { heightM: m.heightM, roof: m.roof.type, version: m.version } : null;
});
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="studio"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await page.locator(".studio").waitFor({ state: "visible", timeout: 15000 });
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Model Hall" }).first().click();
await wait(1200);
await page.keyboard.press("?");
await wait(600);
const helpOpen10 = await page.locator("#studioPanel").isVisible() && (await page.locator("#studioPanelTitle").textContent().catch(() => "")) === "Help";
await page.keyboard.press("1");
await wait(400);
const placeActive10 = await page.locator('.studio__header [data-tool="place"]').evaluate((el) => el.classList.contains("tool-btn--active")).catch(() => false);
await page.keyboard.press("2");
await wait(400);
const roadActive10 = await page.locator('.studio__header [data-tool="road"]').evaluate((el) => el.classList.contains("tool-btn--active")).catch(() => false);
const roughPersist10 = rough10.length >= 2 && meanDistToPolyline(rough10, refLine) < 3;
log("10 persistence (geometry + model) and keyboard shortcuts", roughPersist10 && model10?.heightM === 18 && model10?.roof === "gable" && helpOpen10 && placeActive10 && roadActive10,
  `model=${JSON.stringify(model10)} help=${helpOpen10} place=${placeActive10} road=${roadActive10}`);

console.log(`SUMMARY: ${results.filter(Boolean).length}/${results.length} passed`);
await ctx.close();
await browser.close();
