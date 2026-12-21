/**
 * Map Studio end-to-end lifecycle (isolated backend + Vite dev server):
 * admin login, draft seeding/recovery, point + road drawing, inspector save,
 * vertex drag/add/whole-feature move/delete, undo/redo, localStorage autosave,
 * reload persistence, Save changes dialog -> backend bulk upsert + publish
 * version snapshot, reload after publish, export, GeoJSON round-trip import,
 * duplicate skipping, invalid import handling, and cleanup.
 *
 * Destructive: publishes and deletes features. Only run against an isolated
 * backend/database whose features table is empty.
 *   QA_BASE=http://127.0.0.1:5174/ QA_API=http://127.0.0.1:8789 QA_ALLOW_SHARED_DB=1 node qa/studio-lifecycle-e2e.mjs
 */
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const APP = (process.env.QA_BASE || "http://127.0.0.1:5174/").replace(/\/?$/, "/");
const API = (process.env.QA_API || "http://127.0.0.1:8789").replace(/\/$/, "");
if (process.env.QA_ALLOW_SHARED_DB !== "1") {
  console.error("Refusing to run: set QA_ALLOW_SHARED_DB=1 only when the backend under test uses an isolated test database.");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const INVALID_FILE = join(here, "fixtures", "not-geojson.txt");
const STAMP = Date.now();
const PLACE_NAME = `QA Studio Place ${STAMP}`;
const ROAD_NAME = `QA Studio Road ${STAMP}`;
const failures = [];
let createdIds = [];
let auth = {};
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
  if (!ok) failures.push(name + (detail ? `: ${detail}` : ""));
}
async function jsonReq(url, init) {
  const res = await fetch(API + url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { res, body };
}
const post = (url, payload, headers = {}) =>
  jsonReq(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload) });

const login = await post("/api/auth/login", { email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" });
check("API admin login", login.res.status === 200 && !!login.body?.token, `HTTP ${login.res.status}`);
auth = { Authorization: `Bearer ${login.body.token}` };

async function cleanup() {
  for (const id of createdIds) {
    const r = await fetch(`${API}/api/studio/features/${encodeURIComponent(id)}`, { method: "DELETE", headers: auth }).catch(() => null);
    if (r && r.status !== 200 && r.status !== 404) console.error("cleanup delete failed", id, r.status);
  }
  createdIds = [];
}

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, acceptDownloads: true });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 300)));

async function draft() {
  return await page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]"); } catch { return []; }
  });
}
async function publishedSnapshot() {
  return await page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem("unilorin-studio-published-v1") || "[]"); } catch { return []; }
  });
}
async function waitDraft(predicate, arg, timeout = 15000) {
  const src = `(${predicate.toString()})`;
  await page.waitForFunction(
    ([src, a]) => {
      try {
        const d = JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]");
        const featureById = (list, id) => list.find((f) => f.id === id);
        const args = Array.isArray(a) ? a : [a];
        // eslint-disable-next-line no-new-func
        return !!new Function("d", "featureById", "args", `return (${src})(d, ...args);`)(d, featureById, args);
      } catch { return false; }
    },
    [src, arg],
    { timeout },
  );
}
const waitToast = (text, timeout = 15000) => page.waitForFunction(
  (t) => (document.querySelector(".toast")?.textContent || "").includes(t),
  text,
  { timeout },
);
function stableJson(v) {
  if (Array.isArray(v)) return v.map(stableJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stableJson(v[k])]));
  return v;
}
function sameCoords(a, b) {
  return JSON.stringify(stableJson(a)) === JSON.stringify(stableJson(b));
}
function featureById(list, id) {
  return list.find((f) => f.id === id);
}

// Capture network activity during publish.
const publishResponses = [];
page.on("response", (r) => {
  const u = r.url();
  if (r.request().method() === "POST" && (/\/api\/studio\/features\/bulk$/.test(u) || /\/api\/studio\/publish$/.test(u))) {
    publishResponses.push({ url: u.replace(API, ""), status: r.status() });
  }
});

try {
  // Precondition: isolated DB has no features (cleanup deletes only what this run publishes).
  const pre = await jsonReq("/api/studio/features", { headers: auth });
  const preFeatures = pre.body?.features ?? [];
  check("precondition: isolated features table empty", pre.res.status === 200 && preFeatures.length === 0, `HTTP ${pre.res.status} count=${preFeatures.length}`);
  if (preFeatures.length !== 0) {
    console.error("Aborting: isolated features table is not empty.");
    process.exitCode = 1;
  } else {
    // 1) Admin login through the real dialog.
    await page.goto(APP + "#/admin/login", { waitUntil: "load" });
    await page.locator('input[aria-label="Administrator email"]').waitFor({ timeout: 30000 });
    await page.locator('input[aria-label="Administrator email"]').fill("admin@unilorin.local");
    await page.locator('input[aria-label="Administrator password"]').fill(process.env.QA_ADMIN_PASSWORD || "");
    await page.getByRole("button", { name: /sign in as administrator/i }).click();
    await page.waitForFunction(() => !!localStorage.getItem("unilorin-studio-token-v1"), null, { timeout: 30000 });
    check("UI admin login persists token", true);

    // Studio autosaves the whole draft to the backend after every change
    // (commitStudioChange -> scheduleServerPush -> bulk upsert). Keep the
    // isolated backend empty while editing so the publish assertions below are
    // deterministic; the publish step unblocks the endpoint again.
    await page.route("**/api/studio/features/bulk", (route) => route.abort());

    // 2) Open Studio; wait for the seeded draft.
    await page.goto(APP + "#/studio", { waitUntil: "load" });
    await page.locator(".studio:not([hidden])").waitFor({ timeout: 30000 });
    await waitDraft((d) => Array.isArray(d) && d.length > 0, null, 30000);
    const baseline = await draft();
    check("Studio loads seeded draft", baseline.length > 0, `count=${baseline.length}`);

    // Simulate a published baseline so change counts track only QA edits.
    await page.evaluate(() => localStorage.setItem("unilorin-studio-published-v1", localStorage.getItem("unilorin-studio-draft-v1")));
    await page.reload({ waitUntil: "load" });
    await page.locator(".studio:not([hidden])").waitFor({ timeout: 30000 });
    await waitDraft((d, n) => Array.isArray(d) && d.length === n, baseline.length, 30000);
    await page.waitForTimeout(500);
    const statusText = await page.locator("#studioDraftStatus").innerText();
    const badgeHidden = await page.locator("#studioChangeCount").evaluate((el) => el.hidden);
    check("reload recovers draft and shows zero unpublished changes", /Draft recovered/i.test(statusText) && badgeHidden, `status="${statusText}" badgeHidden=${badgeHidden}`);
    const baselineIds = new Set(baseline.map((f) => f.id));

    // 3) Draw a place point, name it, Save feature.
    await page.locator('[data-tool="place"]').click();
    const canvasBox = await page.locator(".maplibregl-canvas").first().boundingBox();
    check("map canvas has a usable bounding box", !!canvasBox && canvasBox.width > 400 && canvasBox.height > 300, JSON.stringify(canvasBox));
    const px = (fx, fy) => ({ x: canvasBox.x + canvasBox.width * fx, y: canvasBox.y + canvasBox.height * fy });
    const p1 = px(0.58, 0.36);
    await page.mouse.click(p1.x, p1.y);
    await waitDraft((d, n) => d.length === n, baseline.length + 1);
    let d1 = await draft();
    const pointFeat = d1.find((f) => !baselineIds.has(f.id));
    check("Point tool click creates a place feature", !!pointFeat && pointFeat.kind === "place" && pointFeat.geometry?.type === "Point" && pointFeat.source === "studio", JSON.stringify(pointFeat && { id: pointFeat.id, kind: pointFeat.kind, geom: pointFeat.geometry }));
    await page.locator('#studioInspector input[placeholder="Name"]').waitFor({ timeout: 15000 });
    await page.locator('#studioInspector input[placeholder="Name"]').fill(PLACE_NAME);
    await page.getByRole("button", { name: "Save feature", exact: true }).click();
    await waitDraft((d, id) => (featureById(d, id)?.properties?.name || "").startsWith("QA Studio Place"), pointFeat.id);
    d1 = await draft();
    let savedPoint = featureById(d1, pointFeat.id);
    check("Save feature commits the inspector name to the draft", savedPoint?.properties?.name === PLACE_NAME, JSON.stringify(savedPoint?.properties?.name));
    const autosaveStatus = await page.locator("#studioDraftStatus").innerText();
    check("draft autosave status updates after edit", /Draft autosaved/i.test(autosaveStatus), autosaveStatus);

    // Undo/redo the inspector save.
    await page.keyboard.press("Control+z");
    await waitDraft((d, id) => (featureById(d, id)?.properties?.name || "") === "", pointFeat.id);
    await page.keyboard.press("Control+Shift+z");
    await waitDraft((d, id, nm) => featureById(d, id)?.properties?.name === nm, [pointFeat.id, PLACE_NAME]);
    check("Undo/redo restores the saved feature name", true);

    // 4) Draw a 3-vertex road and save its name.
    await page.locator('[data-tool="road"]').click();
    const r1 = px(0.60, 0.52), r2 = px(0.69, 0.57), r3 = px(0.79, 0.63);
    for (const p of [r1, r2, r3]) { await page.mouse.click(p.x, p.y); await page.waitForTimeout(120); }
    await page.keyboard.press("Enter");
    await waitDraft((d, n) => d.length === n, baseline.length + 2);
    let d2 = await draft();
    const roadFeat = d2.find((f) => !baselineIds.has(f.id) && f.kind === "road");
    check("Road tool + Enter creates a LineString road", !!roadFeat && roadFeat.geometry?.type === "LineString" && roadFeat.geometry.coordinates.length === 3, JSON.stringify(roadFeat && { id: roadFeat.id, pts: roadFeat.geometry?.coordinates?.length }));
    await page.locator('#studioInspector input[placeholder="Name"]').waitFor({ timeout: 15000 });
    await page.locator('#studioInspector input[placeholder="Name"]').fill(ROAD_NAME);
    await page.getByRole("button", { name: "Save feature", exact: true }).click();
    await waitDraft((d, id, nm) => featureById(d, id)?.properties?.name === nm, [roadFeat.id, ROAD_NAME]);
    const badgeCount = await page.locator("#studioChangeCount").innerText();
    check("change badge counts the 2 added QA features", badgeCount === "2", `badge=${badgeCount}`);

    // 5) Vertex editing: drag vertex, add midpoint vertex, move whole feature, delete vertex, undo/redo.
    await page.getByRole("button", { name: "Edit vertices", exact: true }).click();
    await page.locator(".studio-vertex").first().waitFor({ timeout: 15000 });
    const vertexSel = ".studio-vertex:not(.studio-vertex--mid)";
    let vertexCount = await page.locator(vertexSel).count();
    check("edit mode renders 3 vertex handles for the road", vertexCount === 3, `vertices=${vertexCount}`);

    const coordsBefore = (await draft()).find((f) => f.id === roadFeat.id).geometry.coordinates;
    const v0 = await page.locator(vertexSel).first().boundingBox();
    await page.mouse.move(v0.x + v0.width / 2, v0.y + v0.height / 2);
    await page.mouse.down();
    await page.mouse.move(v0.x + v0.width / 2 + 38, v0.y + v0.height / 2 - 24, { steps: 10 });
    await page.mouse.up();
    await waitDraft((d, id, before) => {
      const f = d.find((x) => x.id === id);
      return !!f && JSON.stringify(f.geometry.coordinates) !== JSON.stringify(before);
    }, [roadFeat.id, coordsBefore]);
    const coordsAfterVertex = (await draft()).find((f) => f.id === roadFeat.id).geometry.coordinates;
    check("dragging a vertex reshapes geometry and autosaves", coordsAfterVertex.length === 3 && !sameCoords(coordsAfterVertex[0], coordsBefore[0]), JSON.stringify(coordsAfterVertex[0]));

    const midBox = await page.locator(".studio-vertex--mid").first().boundingBox();
    await page.mouse.click(midBox.x + midBox.width / 2, midBox.y + midBox.height / 2);
    await waitDraft((d, id) => (d.find((x) => x.id === id)?.geometry?.coordinates?.length ?? 0) === 4, roadFeat.id);
    check("clicking a midpoint inserts a 4th vertex", true);
    const coordsAfterAdd = (await draft()).find((f) => f.id === roadFeat.id).geometry.coordinates;

    const handleBox = await page.locator(".studio-move-handle").first().boundingBox();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + handleBox.width / 2 + 28, handleBox.y + handleBox.height / 2 + 22, { steps: 10 });
    await page.mouse.up();
    await waitDraft((d, id, before) => {
      const f = d.find((x) => x.id === id);
      if (!f) return false;
      return f.geometry.coordinates.every((pt, i) => JSON.stringify(pt) !== JSON.stringify(before[i]));
    }, [roadFeat.id, coordsAfterAdd]);
    const coordsAfterMove = (await draft()).find((f) => f.id === roadFeat.id).geometry.coordinates;
    check("dragging the move handle translates every vertex", coordsAfterMove.length === 4 && coordsAfterMove.every((pt, i) => !sameCoords(pt, coordsAfterAdd[i])), JSON.stringify(coordsAfterMove.map((p) => p.map((n) => +n.toFixed(5)))));

    // Click first vertex then Delete key removes it.
    await page.locator(vertexSel).first().click();
    await page.waitForTimeout(150);
    await page.keyboard.press("Delete");
    await waitDraft((d, id) => (d.find((x) => x.id === id)?.geometry?.coordinates?.length ?? 0) === 3, roadFeat.id);
    check("select vertex + Delete removes it", true);
    await page.keyboard.press("Control+z");
    await waitDraft((d, id) => (d.find((x) => x.id === id)?.geometry?.coordinates?.length ?? 0) === 4, roadFeat.id);
    await page.keyboard.press("Control+Shift+z");
    await waitDraft((d, id) => (d.find((x) => x.id === id)?.geometry?.coordinates?.length ?? 0) === 3, roadFeat.id);
    check("Undo/redo restores deleted vertex", true);
    const roadGeometryBeforeReload = (await draft()).find((f) => f.id === roadFeat.id).geometry;

    // 6) Reload: draft persistence before publishing (backend still empty).
    await page.reload({ waitUntil: "load" });
    await page.locator(".studio:not([hidden])").waitFor({ timeout: 30000 });
    await waitDraft((d, id, nm) => {
      const f = featureById(d, id);
      return !!f && f.properties?.name === nm;
    }, [roadFeat.id, ROAD_NAME], 30000);
    const draftAfterReload = await draft();
    check("reload recovers both QA features and saved road geometry", draftAfterReload.length === baseline.length + 2
      && sameCoords(featureById(draftAfterReload, pointFeat.id).geometry, savedPoint.geometry)
      && sameCoords(featureById(draftAfterReload, roadFeat.id).geometry, roadGeometryBeforeReload), `count=${draftAfterReload.length}`);
    const statusReload2 = await page.locator("#studioDraftStatus").innerText();
    check("draft status confirms recovered draft after reload", /Draft recovered/i.test(statusReload2), statusReload2);

    // 7) Save changes dialog -> bulk upsert + publish.
    await page.unroute("**/api/studio/features/bulk");
    await page.waitForTimeout(1200); // let any pending autosave timer settle
    publishResponses.length = 0;
    const publishWait = page.waitForResponse((r) => /\/api\/studio\/publish$/.test(r.url()) && r.request().method() === "POST", { timeout: 60000 });
    await page.locator("#studioPublishBtn").click();
    await page.locator(".save-dialog").waitFor({ timeout: 15000 });
    const summary = await page.locator(".save-dialog__summary").innerText();
    check("save dialog shows 2 added, 0 modified, 0 deleted", /2 added/i.test(summary) && /0 modified/i.test(summary) && /0 deleted/i.test(summary), summary);
    await page.locator('.modal-card input[aria-label="Save comment"]').fill("QA lifecycle publish");
    await page.locator('.modal-card input[aria-label="Save source"]').fill("qa-studio-lifecycle-e2e");
    await page.locator(".modal-card button.button--primary").filter({ hasText: "Save changes" }).click();
    const publishResp = await publishWait;
    check("POST /api/studio/publish succeeds", publishResp.status() === 200, `HTTP ${publishResp.status()}`);
    await waitToast("Publish complete", 20000);
    const bulkPosts = publishResponses.filter((x) => x.url.endsWith("/api/studio/features/bulk"));
    const pubPosts = publishResponses.filter((x) => x.url.endsWith("/api/studio/publish"));
    check("changed features were upserted individually then published", bulkPosts.length === 2 && bulkPosts.every((x) => x.status === 200) && pubPosts.length === 1 && pubPosts[0].status === 200, JSON.stringify(publishResponses));
    createdIds = [pointFeat.id, roadFeat.id];

    // Verify backend state + version snapshot.
    const list = await jsonReq("/api/studio/features", { headers: auth });
    const serverFeats = list.body?.features ?? [];
    const sp = serverFeats.find((f) => f.id === pointFeat.id);
    const sr = serverFeats.find((f) => f.id === roadFeat.id);
    check("backend has both published features with names/geometries", serverFeats.length === 2
      && sp?.publishState === "published" && sp?.properties?.name === PLACE_NAME
      && sr?.publishState === "published" && sr?.properties?.name === ROAD_NAME
      && sameCoords(sr?.geometry, roadGeometryBeforeReload), JSON.stringify({ feats: serverFeats.map((f) => ({ id: f.id, state: f.publishState, name: f.properties?.name })), server: sr?.geometry, local: roadGeometryBeforeReload }));
    const pubFeed = await jsonReq("/api/public/features");
    const publicFeats = pubFeed.body?.features ?? [];
    check("public feed exposes both published features", publicFeats.length === 2 && publicFeats.some((f) => f.id === pointFeat.id) && publicFeats.some((f) => f.id === roadFeat.id), `count=${publicFeats.length}`);
    const vers = await jsonReq("/api/studio/versions", { headers: auth });
    const latest = (vers.body?.versions ?? [])[0];
    check("publish created a version snapshot containing 2 features", latest?.size === 2 && /Published from Studio/i.test(latest?.label || ""), JSON.stringify(latest && { id: latest.id, label: latest.label, size: latest.size }));

    // 8) Post-publish local state. No reload here: opening Studio while signed
    //    in pulls the server-authoritative feature set and replaces the local
    //    draft (the seeded baseline is local-only), which is a separate
    //    behaviour from what this lifecycle test covers.
    const postPublishDraft = await draft();
    const postPublishPublished = await publishedSnapshot();
    check("post-publish draft keeps QA features", !!featureById(postPublishDraft, pointFeat.id) && !!featureById(postPublishDraft, roadFeat.id), `draft=${postPublishDraft.length}`);
    check("post-publish published snapshot keeps QA features", !!featureById(postPublishPublished, pointFeat.id) && !!featureById(postPublishPublished, roadFeat.id), `published=${postPublishPublished.length}`);
    check("post-publish draft keeps the full seeded baseline", postPublishDraft.length === baseline.length + 2, `draft=${postPublishDraft.length} expected=${baseline.length + 2}`);
    const badgeHiddenAfterPublish = await page.locator("#studioChangeCount").evaluate((el) => el.hidden);
    check("change badge is hidden after publish", badgeHiddenAfterPublish, `badgeHidden=${badgeHiddenAfterPublish}`);

    // Imports commit changes too: block backend autosave again for the
    // export/import phase so the isolated database stays at the 2 published rows.
    await page.route("**/api/studio/features/bulk", (route) => route.abort());

    // 9) Export current draft GeoJSON.
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      page.locator("#studioExportBtn").click(),
    ]);
    const downloadName = download.suggestedFilename();
    check("Export downloads unilorin_studio_YYYY-MM-DD.geojson", /^unilorin_studio_\d{4}-\d{2}-\d{2}\.geojson$/.test(downloadName), downloadName);
    const exportPath = await download.path();
    const exported = JSON.parse(readFileSync(exportPath, "utf8"));
    const exportedPlace = featureById(exported.features ?? [], pointFeat.id);
    const exportedRoad = featureById(exported.features ?? [], roadFeat.id);
    check("exported GeoJSON contains both QA features with properties/geometry", exported.type === "FeatureCollection"
      && exported.features?.length === baseline.length + 2
      && exportedPlace?.properties?.kind === "place" && exportedPlace?.properties?.name === PLACE_NAME
      && exportedRoad?.properties?.kind === "road" && exportedRoad?.properties?.source === "studio"
      && sameCoords(exportedRoad?.geometry, roadGeometryBeforeReload), `features=${exported.features?.length}`);

    // 10) Import the same file: all features are duplicates; one listener = one undo entry.
    const countBeforeDupImport = (await draft()).length;
    await page.locator("#studioImportInput").setInputFiles({ name: "roundtrip-duplicates.geojson", mimeType: "application/geo+json", buffer: Buffer.from(JSON.stringify(exported)) });
    await waitToast(`Imported 0 features; skipped ${exported.features.length} duplicates/invalid`);
    await page.waitForTimeout(400);
    check("re-importing the export skips every duplicate", (await draft()).length === countBeforeDupImport, `draft=${(await draft()).length}`);
    await page.locator('.studio-rail__btn[data-panel="history"]').click();
    await page.locator("#studioPanel:not([hidden])").waitFor({ timeout: 10000 });
    const importHistoryRows = await page.locator("#studioHistory .studio-history__row", { hasText: "Import GeoJSON" }).count();
    check("duplicate import pushes exactly one undo/history entry (D3 regression)", importHistoryRows === 1, `rows=${importHistoryRows}`);

    // 11) Import a modified round-trip file with 2 new IDs: properties/kinds/geometry preserved.
    const importedPlaceId = `${pointFeat.id}-imported`;
    const importedRoadId = `${roadFeat.id}-imported`;
    const roundTrip = {
      type: "FeatureCollection",
      features: [exportedPlace, exportedRoad].filter(Boolean).map((f) => ({
        type: "Feature",
        id: f.id === pointFeat.id ? importedPlaceId : importedRoadId,
        geometry: JSON.parse(JSON.stringify(f.geometry)),
        properties: { ...f.properties, name: `${f.properties.name} Imported` },
      })),
    };
    const countBeforeRoundTrip = (await draft()).length;
    await page.locator("#studioImportInput").setInputFiles({ name: "roundtrip-new-ids.geojson", mimeType: "application/geo+json", buffer: Buffer.from(JSON.stringify(roundTrip)) });
    await waitToast("Imported 2 features; skipped 0 duplicates/invalid");
    await waitDraft((d, n) => d.length === n, countBeforeRoundTrip + 2, 10000);
    const afterRoundTrip = await draft();
    const impP = featureById(afterRoundTrip, importedPlaceId);
    const impR = featureById(afterRoundTrip, importedRoadId);
    check("round-trip import preserves kinds, geometry and renamed properties", impP?.kind === "place" && impR?.kind === "road"
      && impP?.properties?.name === `${PLACE_NAME} Imported` && impR?.properties?.name === `${ROAD_NAME} Imported`
      && sameCoords(impP?.geometry, exportedPlace.geometry) && sameCoords(impR?.geometry, exportedRoad.geometry)
      && impP?.source === "import" && impR?.source === "import", JSON.stringify({ p: impP && { kind: impP.kind, name: impP.properties?.name, src: impP.source }, r: impR && { kind: impR.kind, pts: impR.geometry?.coordinates?.length } }));
    // Importing again only skips those 2.
    await page.locator("#studioImportInput").setInputFiles({ name: "roundtrip-new-ids.geojson", mimeType: "application/geo+json", buffer: Buffer.from(JSON.stringify(roundTrip)) });
    await waitToast("Imported 0 features; skipped 2 duplicates/invalid");
    check("second import of round-trip file skips 2 duplicates", (await draft()).length === countBeforeRoundTrip + 2, `draft=${(await draft()).length}`);
    const importRows2 = await page.locator("#studioHistory .studio-history__row", { hasText: "Import GeoJSON" }).count();
    check("three imports created exactly three undo entries", importRows2 === 3, `rows=${importRows2}`);

    // 12) Invalid JSON import reports an error toast, no crash, draft unchanged.
    const errorsBeforeInvalid = pageErrors.length;
    const countBeforeInvalid = (await draft()).length;
    await page.locator("#studioImportInput").setInputFiles(INVALID_FILE);
    await waitToast("Import failed:");
    await page.waitForTimeout(400);
    check("invalid import shows failure toast without changing draft", (await draft()).length === countBeforeInvalid && pageErrors.length === errorsBeforeInvalid, `draft=${(await draft()).length} errors=${pageErrors.length - errorsBeforeInvalid}`);
    check("Studio remains mounted after invalid import", await page.locator(".studio:not([hidden])").isVisible());
  }
} catch (err) {
  check("unexpected test error", false, err instanceof Error ? err.stack?.slice(0, 500) : String(err));
} finally {
  await cleanup();
  const post = await jsonReq("/api/studio/features", { headers: auth });
  check("cleanup deleted published QA features", (post.body?.features ?? []).length === 0, `remaining=${post.body?.features?.length}`);
  check("no uncaught page errors during Studio lifecycle", pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
  await browser.close();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nAll Studio lifecycle E2E checks passed");
