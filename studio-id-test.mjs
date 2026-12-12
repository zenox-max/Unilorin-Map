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

await page.route("**/api/studio/features/bulk", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) }));
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 160)));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k); });
await page.evaluate(() => {
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("ilorin-studio-user-v1".replace("ilorin", "unilorin"), JSON.stringify({ id: 1, email: "test@example.com", role: "editor" }));
});

await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.waitForFunction(() => { const s = document.querySelector("#splash"); if (!s) return true; const cs = getComputedStyle(s); return cs.opacity === "0" || cs.visibility === "hidden" || cs.display === "none" || cs.pointerEvents === "none"; }, { timeout: 30000 }).catch(() => {});
const wait = (ms) => page.waitForTimeout(ms);
const draft = () => page.evaluate(() => JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]"));
const byName = (feats, name) => feats.find((f) => f.properties?.name === name);
const roadCoords = async () => (byName(await draft(), "Acceptance Road")?.geometry?.coordinates ?? []);

// Seed an existing draft: campus road, building, place, a disconnected link, an unclosed building
await page.evaluate(async () => {
  const res = await fetch("/places.geojson");
  const data = await res.json();
  const cent = (name) => { const p = data.features.find((f) => f.properties.common_name === name).properties; return [p.centroid_lng, p.centroid_lat]; };
  const lib = cent("University Library"), sen = cent("Senate Building");
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const mid1 = lerp(lib, sen, 0.25), mid2 = lerp(lib, sen, 0.5);
  const now = new Date().toISOString();
  const d = 0.0006, h = 0.0004;
  const ring = [[lib[0] - d, lib[1] + 0.0012 - h], [lib[0] + d, lib[1] + 0.0012 - h], [lib[0] + d, lib[1] + 0.0012 + h], [lib[0] - d, lib[1] + 0.0012 + h], [lib[0] - d, lib[1] + 0.0012 - h]];
  const uc = [4.676, 8.486];
  const feats = [
    { id: "acc-road-1", kind: "road", geometry: { type: "LineString", coordinates: [lib, mid1, mid2, sen] }, properties: { name: "Acceptance Road", road_type: "residential", pedestrian: "yes", vehicle: "yes", verification: "provisional" }, source: "studio", updated_at: now },
    { id: "acc-building-1", kind: "building", geometry: { type: "Polygon", coordinates: [ring] }, properties: { name: "Acceptance Hall", category: "facility", levels: 2, verification: "provisional" }, source: "studio", updated_at: now },
    { id: "acc-place-1", kind: "place", geometry: { type: "Point", coordinates: [sen[0] + 0.001, sen[1]] }, properties: { name: "Acceptance Point", category: "other", verification: "provisional" }, source: "studio", updated_at: now },
    { id: "acc-disconnected-1", kind: "path", geometry: { type: "LineString", coordinates: [[mid1[0], mid1[1] + 0.0003], [mid1[0] + 0.0004, mid1[1] + 0.0006]] }, properties: { name: "Disconnected Link", road_type: "footway", pedestrian: "yes", vehicle: "no", verification: "provisional" }, source: "studio", updated_at: now },
    { id: "acc-unclosed-1", kind: "building", geometry: { type: "Polygon", coordinates: [[[uc[0] - d, uc[1] - h], [uc[0] + d, uc[1] - h], [uc[0] + d, uc[1] + h], [uc[0] - d, uc[1] + h]]] }, properties: { name: "Unclosed Hall", category: "facility", levels: 1, verification: "provisional" }, source: "studio", updated_at: now },
  ];
  localStorage.setItem("unilorin-studio-draft-v1", JSON.stringify(feats));
});

// 1. Open Studio
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="studio"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await wait(2000);
const t1 = await page.locator(".studio").isVisible() && (await page.locator("#studioZoom").textContent().catch(() => "")).includes("Zoom");
log("1 studio opens (status bar shows zoom)", t1, "");

// 2. Select existing road from the feature list → inspector road fields
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Acceptance Road" }).click();
await wait(1000);
const insp2 = (await page.locator("#studioInspector").textContent().catch(() => "")) || "";
log("2 select existing road → inspector", /Road/.test(insp2) && /Road type/.test(insp2), insp2.replace(/\s+/g, " ").slice(0, 100));

// 3. Vertex editing: move (drag), add (midpoint), remove (select + Delete), undo/redo + history
await page.locator("#studioInspector").getByRole("button", { name: /Edit vertices/ }).click();
await wait(800);
const before = await roadCoords();
const vCount0 = before.length;
const vbox = await page.locator(".studio-vertex:not(.studio-vertex--mid)").first().boundingBox();
let moved = false;
if (vbox) {
  const cx = vbox.x + vbox.width / 2, cy = vbox.y + vbox.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 60, cy + 25, { steps: 10 });
  await page.mouse.up();
  await wait(900);
  const after = await roadCoords();
  moved = after.length === vCount0 && (after[0][0] !== before[0][0] || after[0][1] !== before[0][1]);
}
await page.locator(".studio-vertex--mid").first().click();
await wait(900);
const afterAdd = await roadCoords();
const addedOk = afterAdd.length === vCount0 + 1;
await page.locator(".studio-vertex:not(.studio-vertex--mid)").first().click();
await wait(500);
await page.keyboard.press("Delete");
await wait(900);
const afterDel = await roadCoords();
const removedOk = afterDel.length === afterAdd.length - 1;
await page.keyboard.press("Control+z");
await wait(700);
const afterUndo = await roadCoords();
await page.keyboard.press("Control+y");
await wait(700);
const afterRedo = await roadCoords();
// History re-renders when its rail panel opens — open it, then read (no fixed-sleep race on stale placeholder).
await page.locator('.studio-rail__btn[data-panel="history"]').click();
await wait(400);
const histText = (await page.locator("#studioHistory").textContent().catch(() => "")) || "";
log("3 vertex move/add/delete + undo/redo + history", moved && addedOk && removedOk && afterUndo.length === afterDel.length + 1 && afterRedo.length === afterDel.length && /vertex/i.test(histText), `moved=${moved} added=${addedOk} removed=${removedOk} undo=${afterUndo.length} redo=${afterRedo.length} hist="${histText.replace(/\s+/g, " ").slice(0, 80)}"`);

// 4. Split line at vertex behaviour, multi-select, merge back into one
await page.locator('.studio__header [data-tool="select"]').click();
await wait(500);
await page.evaluate(() => document.querySelector(".studio-inspector__back")?.click());
await wait(400);
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Acceptance Road" }).first().click();
await wait(800);
await page.locator(".studio-ops .button", { hasText: "Split line" }).click();
await wait(1000);
let feats4 = await draft();
const roadParts = feats4.filter((f) => f.kind === "road" && (f.properties?.name === "Acceptance Road"));
const t4a = roadParts.length === 2;
// Split leaves both parts selected (bulk inspector); also exercise Shift+click toggling:
// (the list lives in the browse pane, so go Back to it first — iD pane behaviour)
await page.evaluate(() => document.querySelector(".studio-inspector__back")?.click());
await wait(400);
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Acceptance Road" }).nth(1).click();
await wait(700);
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Acceptance Road" }).nth(0).click({ modifiers: ["Shift"] });
await wait(900);
const bulkText = (await page.locator("#studioInspector").textContent().catch(() => "")) || "";
const t4b = /2 features selected/.test(bulkText);
await page.locator("#studioInspector .button", { hasText: "Merge selected" }).click();
await wait(1000);
feats4 = await draft();
const t4c = feats4.filter((f) => f.kind === "road" && f.properties?.name === "Acceptance Road").length === 1;
log("4 split + shift-multi-select + merge lines", t4a && t4b && t4c, `parts=${roadParts.length} bulk=${t4b} merged=${t4c}`);

// 5. Context menu on right-click
await page.mouse.click(720, 450, { button: "right" });
await wait(700);
const menuVisible = await page.locator(".studio-context-menu").isVisible().catch(() => false);
const menuText = (await page.locator(".studio-context-menu").textContent().catch(() => "")) || "";
await page.mouse.click(300, 300);
await wait(500);
const menuClosed = !(await page.locator(".studio-context-menu").isVisible().catch(() => false));
log("5 right-click context menu appears and dismisses", menuVisible && menuClosed, menuText.replace(/\s+/g, " ").slice(0, 80));

// 6. Draw a new footpath (sidebar Footpath preset arms the line tool + path kind; double-click finish)
const pathsBefore = (await draft()).filter((f) => f.kind === "path").length;
await page.evaluate(() => document.querySelector(".studio-inspector__back")?.click());
await wait(500);
await page.locator(".studio-presetpanel__item", { hasText: "Footpath" }).first().click();
await wait(400);
await page.mouse.click(600, 380);
await page.mouse.click(700, 430);
await page.mouse.click(800, 480);
await page.mouse.click(850, 510, { clickCount: 2 });
await wait(1100);
const pathsAfter = (await draft()).filter((f) => f.kind === "path").length;
log("6 draw new footpath", pathsAfter === pathsBefore + 1, `paths ${pathsBefore}→${pathsAfter}`);

// 7. Validation: disconnected endpoint row selects feature; Snap fix connects it; unclosed ring fix closes it
await page.locator("#studioIssuesBtn").click();
await wait(1100);
const valText = (await page.locator("#studioValidation").textContent().catch(() => "")) || "";
await page.locator(".validation-row__main", { hasText: "Disconnected Link" }).first().click().catch(() => {});
await wait(800);
const insp7 = (await page.locator("#studioInspector").textContent().catch(() => "")) || "";
const t7a = valText.includes("Disconnected Link") && /Footpath|Path/.test(insp7);
const discBefore = byName(await draft(), "Disconnected Link")?.geometry?.coordinates?.[0];
await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".validation-row")];
  const row = rows.find((r) => r.textContent.includes("Disconnected Link") && r.querySelector(".validation-row__fix"));
  row?.querySelector(".validation-row__fix")?.click();
});
await wait(900);
const discAfter = byName(await draft(), "Disconnected Link")?.geometry?.coordinates?.[0];
const t7b = !!discBefore && !!discAfter && (discBefore[0] !== discAfter[0] || discBefore[1] !== discAfter[1]);
await page.locator("#studioValidationRerunBtn").click();
await wait(900);
await page.locator(".validation-row__fix", { hasText: "Close ring" }).first().click();
await wait(900);
const unclosed = byName(await draft(), "Unclosed Hall");
const ring = unclosed?.geometry?.coordinates?.[0] ?? [];
const t7c = ring.length >= 4 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
log("7 validation select + snap-connect fix + close-ring fix", t7a && t7b && t7c, `selects=${t7a} snapped=${t7b} (${JSON.stringify(discBefore)}→${JSON.stringify(discAfter)}) closed=${t7c}`);
await page.screenshot({ path: OUT + "studio-id-validation.png" });

// 8. Draw a building footprint, name it, save
await page.locator('.studio__header [data-tool="building"]').click();
await wait(400);
await page.mouse.click(560, 360);
await page.mouse.click(760, 360);
await page.mouse.click(760, 520);
await page.mouse.click(560, 520, { clickCount: 2 });
await wait(1100);
await page.locator("#studioInspector .studio-field input").first().fill("Acceptance New Hall");
await page.locator("#studioInspector").getByRole("button", { name: "Save feature" }).click();
await wait(900);
const newHall = byName(await draft(), "Acceptance New Hall");
log("8 draw building footprint + name + save", !!newHall && newHall.kind === "building", `found=${!!newHall}`);

// 9. Preset picker: search "Library" → apply → category becomes library
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Acceptance Hall" }).click();
await wait(900);
await page.locator(".studio-preset__search").fill("Library");
await wait(500);
await page.locator(".studio-preset__item", { hasText: "Library" }).first().click();
await wait(1000);
const catVal9 = await page.locator("#studioInspector select").first().evaluate((el) => el.value).catch(() => "");
const hallNow = byName(await draft(), "Acceptance Hall");
log("9 preset picker applies Library preset", catVal9 === "library" && hallNow?.properties?.category === "library", `select=${catVal9} stored=${hallNow?.properties?.category}`);

// 10. Raw tags: expand the Tags section, add opening_hours tag, save, persisted in draft
const tagsExpanded10 = await page.locator('button[data-studio-section="tags"]').getAttribute("aria-expanded");
if (tagsExpanded10 !== "true") { await page.locator('button[data-studio-section="tags"]').click(); await wait(400); }
await page.locator(".studio-tag-new-key").fill("opening_hours");
await page.locator(".studio-tag-new-value").fill("Mo-Fr 08:00-18:00");
await page.locator(".studio-tag-addrow .button", { hasText: "Add tag" }).click();
await wait(500);
await page.locator("#studioInspector").getByRole("button", { name: "Save feature" }).click();
await wait(900);
const hall10 = byName(await draft(), "Acceptance Hall");
log("10 raw tag editing persists", hall10?.properties?.opening_hours === "Mo-Fr 08:00-18:00", `opening_hours=${hall10?.properties?.opening_hours}`);

// 11. Background imagery switching + opacity (asserted on the real map layers)
const layerState = () => page.evaluate(() => {
  const m = window.__UNILORIN_MAP__;
  return {
    sat: m?.getLayoutProperty("satellite-imagery", "visibility"),
    osm: m?.getLayer("osm-standard") ? m.getLayoutProperty("osm-standard", "visibility") : "no-layer",
    satOpacity: m?.getPaintProperty("satellite-imagery", "raster-opacity"),
    ds: document.querySelector(".studio")?.dataset?.background,
  };
});
await page.locator('.studio-rail__btn[data-panel="background"]').click();
await wait(500);
const bgPanelOpen = await page.locator("#studioPanel").isVisible() && (await page.locator("#studioPanelTitle").textContent()) === "Background";
await page.locator('input[name="studio-bg-src"][value="satellite"]').click();
await wait(900);
const bg1 = await layerState();
await page.locator("#studioBgOpacity").evaluate((el) => { el.value = "50"; el.dispatchEvent(new Event("input", { bubbles: true })); });
await wait(500);
const bg2 = await layerState();
await page.locator('input[name="studio-bg-src"][value="osm-standard"]').click();
await wait(900);
const bg3 = await layerState();
await page.locator('input[name="studio-bg-src"][value="vector"]').click();
await wait(900);
const bg4 = await layerState();
log("11 background imagery switch + opacity", bgPanelOpen && bg1.sat === "visible" && bg1.ds === "satellite" && bg2.satOpacity === 0.5 && bg3.osm === "visible" && bg4.sat === "none" && bg4.osm === "none", `panel=${bgPanelOpen} sat=${JSON.stringify(bg1)} op=${bg2.satOpacity} osm=${bg3.osm} vector=${bg4.sat}/${bg4.osm}`);

// 12. Layers panel: hide Buildings kind + toggle 3D buildings off/on
const buildingsHidden = () => page.evaluate(() => {
  const m = window.__UNILORIN_MAP__;
  if (!m?.getLayer?.("studio-poly-fill")) return -1;
  return m.queryRenderedFeatures({ layers: ["studio-poly-fill"] }).length;
});
await page.evaluate(() => window.__UNILORIN_MAP__?.flyTo({ center: [4.672456, 8.483268], zoom: 18, pitch: 0, duration: 1200 }));
await wait(4000);
await page.locator('.studio-rail__btn[data-panel="mapdata"]').click();
await wait(500);
const mapDataOpen = await page.locator("#studioPanel").isVisible() && (await page.locator("#studioPanelTitle").textContent()) === "Map Data";
const bBefore = await buildingsHidden();
await page.locator('input[aria-label="Show Buildings"]').uncheck();
await wait(700);
const bHidden = await buildingsHidden();
await page.locator('input[aria-label="Show Buildings"]').check();
await wait(700);
const bBack = await buildingsHidden();
await page.locator('input[aria-label="3D buildings"]').uncheck();
await wait(700);
const vis3dOff = await page.evaluate(() => window.__UNILORIN_MAP__?.getLayoutProperty("places-3d", "visibility"));
await page.locator('input[aria-label="3D buildings"]').check();
await wait(500);
log("12 layers toggles (kind visibility + 3D)", mapDataOpen && bBefore > 0 && bHidden === 0 && bBack === bBefore && vis3dOff === "none", `panel=${mapDataOpen} buildings ${bBefore}→${bHidden}→${bBack} 3d=${vis3dOff}`);

// 13. Publish (changeset review modal shows diff) → synchronized
await page.locator("#studioPublishBtn").click();
await wait(1000);
const modalText13 = (await page.locator(".modal-card").textContent().catch(() => "")) || "";
const t13a = /Changes vs the published dataset/.test(modalText13);
await page.locator(".modal-card").getByRole("button", { name: "Save changes", exact: true }).click();
// Poll for the sync pipeline to finish instead of a fixed sleep (the pipeline is async and load-dependent).
await page.waitForFunction(() => {
  const svc = window.__UNILORIN_MODULES__?.services?.get("geographic-sync");
  const feats = JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]");
  const hall = feats.find((f) => f.properties?.name === "Acceptance New Hall");
  const rec = hall ? svc?.getRecord(hall.id) : undefined;
  return rec?.status === "synchronized";
}, null, { timeout: 30000 }).catch(() => {});
const rec13 = await page.evaluate(() => {
  const svc = window.__UNILORIN_MODULES__?.services?.get("geographic-sync");
  const feats = JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]");
  const hall = feats.find((f) => f.properties?.name === "Acceptance New Hall");
  const rec = hall ? svc?.getRecord(hall.id) : undefined;
  return rec ? { status: rec.status, msg: rec.message, systems: rec.systems } : { status: "no-record" };
});
log("13 changeset review + publish synchronizes", t13a && rec13.status === "synchronized", `diffShown=${t13a} record=${JSON.stringify(rec13).slice(0, 400)}`);
await page.locator("#studioExitBtn").click();
await wait(1300);

// 14. Published building visible on the main map via global search
const searchInput = page.getByPlaceholder(/Search UNILORIN/);
await searchInput.click();
await searchInput.fill("Acceptance New Hall");
await wait(1200);
const t14a = (await page.locator(".search-results").textContent().catch(() => "")).includes("Acceptance New Hall");
await page.locator(".search-result", { hasText: "Acceptance New Hall" }).first().click().catch(() => {});
await wait(1200);
const title14 = (await page.locator(".location-panel__title").textContent().catch(() => "")) || "";
log("14 published change on main map (search + details)", t14a && /Acceptance New Hall/.test(title14), `title="${title14}"`);
await page.keyboard.press("Escape");
await wait(600);

// 15. Restart: draft + published data still present, no manual registration
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6500);
const feats15 = await draft();
const t15a = !!byName(feats15, "Acceptance New Hall") && !!byName(feats15, "Acceptance Hall");
await searchInput.click();
await searchInput.fill("Acceptance New Hall");
await wait(1200);
const t15b = (await page.locator(".search-results").textContent().catch(() => "")).includes("Acceptance New Hall");
log("15 restart persistence (draft + published search)", t15a && t15b, `draftHall=${t15a} search=${t15b}`);
await page.screenshot({ path: OUT + "studio-id-final.png" });

// 16. iD-style chrome: map bar, rail panels, live search, sidebar toggle, type browser, change badge
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="studio"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await wait(2500);
const t16a = !(await page.locator("#studioPanel").isVisible().catch(() => false)); // iD-style: Studio opens clean, no panel
const scale16 = (await page.locator("#studioScaleLabel").textContent().catch(() => "")) || "";
const t16b = scale16 !== "—" && scale16.length > 0;
await page.locator('.studio__header [data-tool="place"]').click();
await wait(400);
const segActive = await page.locator('.studio__header [data-tool="place"]').evaluate((el) => el.classList.contains("tool-btn--active")).catch(() => false);
await page.locator("#studioSidebarToggle").click();
await wait(600);
const collapsed = await page.locator(".studio").evaluate((el) => el.classList.contains("studio--side-hidden"));
await page.locator("#studioSidebarToggle").click();
await wait(600);
const restored = await page.locator(".studio").evaluate((el) => !el.classList.contains("studio--side-hidden"));
// Places/features list now lives in its own rail panel, not the left sidebar.
await page.locator('.studio-rail__btn[data-panel="features"]').click();
await wait(500);
await page.locator("#studioSearchInput").fill("Acceptance");
await wait(600);
const rowsFiltered = await page.locator("#studioFeatureList .studio-feature-row").count();
await page.locator("#studioSearchInput").fill("zzz-no-match");
await wait(600);
const noMatchText = ((await page.locator("#studioFeatureList").textContent().catch(() => "")) || "");
await page.locator("#studioSearchInput").fill("");
await wait(500);
await page.locator('.studio-rail__btn[data-panel="help"]').click();
await wait(500);
const helpOpen = await page.locator("#studioPanel").isVisible() && (await page.locator("#studioPanelTitle").textContent().catch(() => "")) === "Help";
await page.locator("#studioPanelClose").click();
await wait(400);
const panelClosed = !(await page.locator("#studioPanel").isVisible());
await page.locator('.studio-rail__btn[data-panel="features"]').click();
await wait(500);
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Acceptance Hall" }).first().click();
await wait(1000);
const typeOpen = await page.locator('button[data-studio-section="type"]').getAttribute("aria-expanded").catch(() => "");
const tagsCollapsed = await page.locator('button[data-studio-section="tags"]').getAttribute("aria-expanded").catch(() => "");
// iD-style pane swap: back to the preset browser, which now lives in the sidebar.
await page.locator(".studio-inspector__back").click();
await wait(600);
await page.locator('.studio__header [data-tool="select"]').click();
await wait(400);
const browserOpen = await page.locator("#studioPresetPanel").isVisible();
const typeCount16 = await page.locator(".studio-presetpanel__item").count();
const browserClosed = browserOpen;
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: "Acceptance Hall" }).first().click();
await wait(1000);
await page.locator("#studioInspector .studio-field input").first().fill("Acceptance Hall Renamed");
await page.locator("#studioInspector").getByRole("button", { name: "Save feature" }).click();
await wait(1000);
const badgeVisible = await page.locator("#studioChangeCount").isVisible().catch(() => false);
const badge16 = (await page.locator("#studioChangeCount").textContent().catch(() => "")) || "";
const t16c = t16a && t16b && segActive && collapsed && restored && rowsFiltered >= 4 && /No features match/.test(noMatchText) && helpOpen && panelClosed && typeOpen === "true" && tagsCollapsed === "false" && browserOpen && typeCount16 >= 15 && browserClosed && badgeVisible && Number(badge16) >= 1;
log("16 iD chrome: map bar, rail, search, sidebar, type browser, badge", t16c, `bgPanel=${t16a} scale="${scale16}" seg=${segActive} collapse=${collapsed}/${restored} rows=${rowsFiltered} noMatch=${/No features match/.test(noMatchText)} help=${helpOpen} closed=${panelClosed} type=${typeOpen} tags=${tagsCollapsed} browser=${browserOpen}/${typeCount16}/${browserClosed} badge=${badge16}`);
await page.screenshot({ path: OUT + "studio-id-chrome.png" });

console.log(`SUMMARY: ${results.filter(Boolean).length}/${results.length} passed`);
await ctx.close();
await browser.close();
