import { chromium } from "@playwright/test";
import fs from "node:fs";
import crypto from "node:crypto";
const BASE = process.env.TEST_BASE || "http://127.0.0.1:5173/";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
// Test-only token for the existing administrator account (never printed).
const envText = fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : "";
const jwtSecret = (envText.match(/^JWT_SECRET=(.*)$/m)?.[1] ?? "").trim().replace(/^["']|["']$/g, "") || "dev-only-change-me-secret";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const payload = { sub: 1, email: "admin@unilorin.local", role: "administrator", exp: Math.floor(Date.now() / 1000) + 3600 };
const signingInput = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}`;
const token = `${signingInput}.${crypto.createHmac("sha256", jwtSecret).update(signingInput).digest("base64url")}`;

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
// Keep the test hermetic: never persist test drafts to the real database.
await page.route("**/api/studio/features/bulk", (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE:", m.text().slice(0, 160)); });
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);

const EMPTY = { lng: 4.86, lat: 8.66 };          // far from campus features
const EMPTY2 = { lng: 4.88, lat: 8.70 };         // separate empty area for angle lock
await page.evaluate(({ token }) => {
  for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k);
  localStorage.setItem("unilorin-studio-token-v1", token);
  localStorage.setItem("unilorin-studio-user-v1", JSON.stringify({ id: 1, email: "admin@unilorin.local", role: "administrator" }));
  localStorage.setItem("unilorin-settings-v2", JSON.stringify({ studioSnap: true, studioSnapTolerancePx: 16, studioMeasureVisible: true }));
}, { token });
await page.reload({ timeout: 60000 }).catch(() => {});
// Vite's HMR client can issue a one-off full reload shortly after it connects
// when source files changed; wait until the app handle is stable across
// several checks so the test does not race a reload.
const waitForApp = async () => {
  let stable = 0;
  for (let i = 0; i < 90 && stable < 5; i++) {
    const ok = await page.evaluate(() => Boolean(window.__UNILORIN_MAP__)).catch(() => false);
    stable = ok ? stable + 1 : 0;
    await page.waitForTimeout(500);
  }
  await page.waitForTimeout(800);
};
await page.waitForTimeout(6000);
await waitForApp();

const wait = (ms) => page.waitForTimeout(ms);
const proj = (pt) => page.evaluate(([lng, lat]) => { const p = window.__UNILORIN_MAP__.project([lng, lat]); return { x: p.x, y: p.y }; }, pt);
const sourceData = (id) => page.evaluate((id) => { const s = window.__UNILORIN_MAP__.getSource(id); return s ? s.serialize().data : null; }, id);
const draft = () => page.evaluate(() => JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]"));
const hudState = () => page.evaluate(() => { const el = document.querySelector(".studio-draw-hud"); return el ? { hidden: el.hidden, text: el.textContent || "" } : null; });
const jump = async (pt, zoom, pitch = 0) => {
  await page.evaluate(([lng, lat, zoom, pitch]) => {
    window.__UNILORIN_MAP__.jumpTo({ center: [lng, lat], zoom, pitch, bearing: 0 });
  }, [...pt, zoom, pitch]);
  await page.evaluate(async () => {
    const m = window.__UNILORIN_MAP__;
    for (let i = 0; i < 40 && !m.loaded(); i++) await new Promise((r) => setTimeout(r, 200));
  });
  await wait(350);
};
const clickPx = async (x, y) => { await page.mouse.click(x, y); await wait(260); };
const dismissOverlays = async () => {
  await page.evaluate(() => {
    document.querySelectorAll(".community-overlay [data-community-close]").forEach((b) => b.click());
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
  });
  await wait(300);
};
const pickTool = async (tool) => {
  await dismissOverlays();
  if (tool === "edit") { await page.keyboard.press("e"); await wait(300); return; }
  if (tool === "path") {
    await page.evaluate(() => document.querySelector(".studio-inspector__back")?.click());
    await wait(400);
    await page.locator(".studio-presetpanel__item", { hasText: "Footpath" }).first().click();
    await wait(300);
    return;
  }
  await page.locator(`.studio__header [data-tool="${tool}"]`).click();
  await wait(300);
};
const movePx = async (x, y, shift = false) => {
  if (shift) await page.keyboard.down("Shift");
  await page.mouse.move(x, y, { steps: 6 });
  await wait(240);
  if (shift) await page.keyboard.up("Shift");
};

// Open Studio (retry once if a late dev-server reload interrupted the click)
await page.locator('.sidebar-link[data-view="studio"]').first().click().catch(() => {});
await wait(2600);
if (!(await page.locator(".studio").isVisible().catch(() => false))) {
  await waitForApp();
  await page.locator('.sidebar-link[data-view="studio"]').first().click().catch(() => {});
  await wait(2600);
}
log("studio opens", await page.locator(".studio").isVisible());
await wait(1200);
const liveFeatures = await draft();
const bld = liveFeatures.find((f) => f.kind === "building" && f.geometry.type === "Polygon" && f.geometry.coordinates[0].length >= 5 && f.properties.name);
const corner = bld ? bld.geometry.coordinates[0][0] : null;
const target = bld ? bld.geometry.coordinates[0][1] : null;
log("real published building available for snap tests", !!bld && !!corner, bld?.properties.name ?? "none");

// ---------- A. Line tool: live connector + permanent segments ----------
await jump([EMPTY.lng, EMPTY.lat], 17);
await pickTool("road");
await wait(300);
const center = { x: 720, y: 470 };
const a = { x: center.x - 170, y: center.y };
const b = { x: center.x, y: center.y - 90 };
const c = { x: center.x + 130, y: center.y + 70 };
const baseCount = (await draft()).length;
await clickPx(a.x, a.y);
log("first click shows a vertex marker", (await page.locator(".studio-vertex--draft").count()) === 1);
log("draft is not persisted before finish", (await draft()).length === baseCount, `stored=${(await draft()).length}`);
await movePx(b.x, b.y);
let guide = await sourceData("studio-draft-guide");
const previewFeature = guide?.features?.find((f) => f.properties?.role === "preview");
log("live preview follows cursor", !!previewFeature && previewFeature.geometry.coordinates.length === 2,
  previewFeature ? JSON.stringify(previewFeature.geometry.coordinates[1].map((v) => +v.toFixed(6))) : "none");
let hud = await hudState();
log("drawing HUD shows live measurement", !!hud && !hud.hidden && /segment/.test(hud.text) && /vertex/.test(hud.text), (hud?.text ?? "").slice(0, 90));
await clickPx(b.x, b.y);
let draftLine = (await sourceData("studio-draft")).features.find((f) => f.geometry.type === "LineString");
log("click makes the segment permanent in the draft", draftLine?.geometry.coordinates.length === 2, `pts=${draftLine?.geometry.coordinates.length}`);
await movePx(c.x, c.y);
draftLine = (await sourceData("studio-draft")).features.find((f) => f.geometry.type === "LineString");
log("previous segments stay visible while previewing", draftLine?.geometry.coordinates.length === 2, `placed pts=${draftLine?.geometry.coordinates.length}`);
log("all placed vertices remain marked", (await page.locator(".studio-vertex--draft").count()) === 2);
await clickPx(c.x, c.y);
draftLine = (await sourceData("studio-draft")).features.find((f) => f.geometry.type === "LineString");
log("next click extends the permanent draft", draftLine?.geometry.coordinates.length === 3, `pts=${draftLine?.geometry.coordinates.length}`);
await clickPx(c.x, c.y); // click last vertex to finish
const newLine = (await draft()).find((f) => f.kind === "road" && f.properties.name === "" && f.geometry.coordinates.length === 3 && f.properties.road_type === "residential");
log("line finishes with all points retained", !!newLine, newLine ? `${newLine.geometry.coordinates.length} pts` : "missing");
const toolActive = await page.evaluate(() => Array.from(document.querySelectorAll('.studio__header [data-tool="select"]')).some((el) => el.classList.contains("tool-btn--active")));
log("tool returns to Select after finish", toolActive);

// ---------- B. Area tool: closing guide + click-first-vertex close ----------
await pickTool("building");
await wait(300);
const q1 = { x: 610, y: 620 }, q2 = { x: 770, y: 600 }, q3 = { x: 760, y: 720 };
await clickPx(q1.x, q1.y);
await clickPx(q2.x, q2.y);
await clickPx(q3.x, q3.y);
await movePx(q1.x + 4, q1.y + 2);
guide = await sourceData("studio-draft-guide");
const closeGuide = guide?.features?.find((f) => f.properties?.role === "close");
log("polygon closing guide is previewed", !!closeGuide, closeGuide ? "role=close" : "missing");
const firstMarker = await page.locator(".studio-vertex--draft").first().getAttribute("class");
log("first vertex marked as the closing vertex", /studio-vertex--first/.test(firstMarker || "") && /studio-vertex--close/.test(firstMarker || ""));
hud = await hudState();
log("completion feedback shown", !!hud && /close/i.test(hud.text), (hud?.text ?? "").slice(0, 90));
await clickPx(q1.x + 3, q1.y + 1);
const newArea = (await draft()).find((f) => f.kind === "building" && f.properties.name === "" && f.geometry.type === "Polygon");
const ring = newArea?.geometry.coordinates?.[0] ?? [];
log("area closes on the first vertex and stays closed",
  ring.length === 4 && ring[0][0] === ring[3][0] && ring[0][1] === ring[3][1]);

// ---------- C. Snap to an existing building corner ----------
await jump(corner, 18);
await pickTool("road");
await wait(250);
const cp = await proj(corner);
await movePx(cp.x + 4, cp.y + 3);
const snapClass = await page.locator(".studio-snap-guide").getAttribute("class").catch(() => "");
log("snap indicator shows a vertex target", /studio-snap-guide--vertex/.test(snapClass), snapClass || "none");
hud = await hudState();
log("HUD names the snap target", !!hud && /Snap/i.test(hud.text) && /building corner/i.test(hud.text), (hud?.text ?? "").slice(0, 90));
await pickTool("select");
await wait(400);

// ---------- D. Shift angle lock ----------
await jump([EMPTY2.lng, EMPTY2.lat], 17);
await pickTool("path");
await wait(250);
await clickPx(600, 430);
await movePx(740, 461, true);
let g4 = await sourceData("studio-draft-guide");
const pf = g4?.features?.find((f) => f.properties?.role === "preview");
let angleOk = false, angle = 0;
if (pf) {
  const sp = await proj(pf.geometry.coordinates[0]);
  const ep = await proj(pf.geometry.coordinates[1]);
  angle = (Math.atan2(ep.y - sp.y, ep.x - sp.x) * 180) / Math.PI;
  const mod = ((angle % 45) + 45) % 45;
  angleOk = Math.min(mod, 45 - mod) < 1;
}
hud = await hudState();
log("Shift locks preview to 45° increments", angleOk, `angle=${angle.toFixed(2)}° hud=${(hud?.text ?? "").includes("angle locked")}`);
await page.keyboard.press("Escape");
await wait(500);

// ---------- E. Vertex drag with snapping + undo/redo ----------
await jump(corner, 18);
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: bld.properties.name }).first().click();
await wait(700);
await pickTool("edit");
await wait(600);
const before = (await draft()).find((f) => f.id === bld.id).geometry.coordinates[0].map((p) => [...p]);
const vb = await page.locator(".studio-vertex:not(.studio-vertex--mid)").first().boundingBox();
if (vb) {
  const tp = await proj(target);
  await page.mouse.move(vb.x + vb.width / 2, vb.y + vb.height / 2);
  await page.mouse.down();
  await page.mouse.move(tp.x + 3, tp.y + 2, { steps: 12 });
  await page.mouse.up();
  await wait(800);
  const after = (await draft()).find((f) => f.id === bld.id).geometry.coordinates[0];
  log("vertex drag moves only that vertex", after.length === before.length, `pts=${after.length}`);
  log("vertex drag snaps exactly to the neighbouring corner", Math.abs(after[0][0] - target[0]) < 1e-7 && Math.abs(after[0][1] - target[1]) < 1e-7,
    `got=${after[0].map((v) => +v.toFixed(7))} target=${target.map((v) => +v.toFixed(7))}`);
  await page.keyboard.press("Control+z");
  await wait(600);
  const undone = (await draft()).find((f) => f.id === bld.id).geometry.coordinates[0];
  log("undo restores the vertex", Math.abs(undone[0][0] - before[0][0]) < 1e-9 && Math.abs(undone[0][1] - before[0][1]) < 1e-9);
  await page.keyboard.press("Control+Shift+z");
  await wait(600);
  const redone = (await draft()).find((f) => f.id === bld.id).geometry.coordinates[0];
  log("redo re-applies the snapped move", Math.abs(redone[0][0] - target[0]) < 1e-7 && Math.abs(redone[0][1] - target[1]) < 1e-7);
} else {
  log("vertex marker available for drag", false);
}

// ---------- F. Editing toolbar: visible actions, contextual cursor, delete ----------
const actionButtons = await page.evaluate(() => {
  const ids = ["studioUndoBtn", "studioRedoBtn", "studioPublishBtn"];
  return ids.map((id) => {
    const el = document.getElementById(id);
    if (!el) return { id, exists: false };
    const r = el.getBoundingClientRect();
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      id, exists: true,
      visible: r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight,
      onTop: !!at && (at === el || el.contains(at)),
    };
  });
});
log("undo/redo/delete/save are visible above the map panels",
  actionButtons.every((b) => b.exists && b.visible && b.onTop),
  actionButtons.map((b) => `${b.id}:${b.exists ? (b.visible && b.onTop ? "shown" : "covered") : "missing"}`).join(", "));
// Redo clears the selection (history restores a whole snapshot), so pick the
// feature again before checking selection-driven action states.
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: bld.properties.name }).first().click();
await wait(600);
const actionState = await page.evaluate(() => {
  const delBtn = [...document.querySelectorAll("#studioInspector button")].find((b) => /Delete feature/.test(b.textContent || ""));
  return {
    undo: !document.getElementById("studioUndoBtn").disabled,
    redo: !document.getElementById("studioRedoBtn").disabled,
    del: !!delBtn && !delBtn.disabled,
    save: !document.getElementById("studioPublishBtn").disabled,
  };
});
log("undo is enabled and redo resets after redoing", actionState.undo && !actionState.redo, JSON.stringify(actionState));
log("delete is enabled for the selected feature", actionState.del);
log("save is available", actionState.save);

const interior = await page.evaluate((id) => {
  const list = JSON.parse(localStorage.getItem("unilorin-studio-draft-v1") || "[]");
  const f = list.find((x) => x.id === id);
  if (!f) return null;
  const ring = f.geometry.coordinates[0];
  const pts = ring.slice(0, ring.length - 1);
  const lng = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const lat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const p = window.__UNILORIN_MAP__.project([lng, lat]);
  return { x: p.x, y: p.y };
}, bld.id);
const cursorNow = () => page.evaluate(() => window.__UNILORIN_MAP__.getCanvas().style.cursor);
if (interior) {
  await pickTool("edit");
  await wait(500);
  await movePx(interior.x, interior.y);
  log("edit cursor changes to move over a feature", (await cursorNow()) === "move", await cursorNow());
  await pickTool("select");
  await wait(400);
  await movePx(interior.x, interior.y);
  log("select cursor changes to pointer over a feature", (await cursorNow()) === "pointer", await cursorNow());
  const vertexCursor = await page.evaluate(() => {
    const v = document.querySelector(".studio-vertex:not(.studio-vertex--mid)");
    const m = document.querySelector(".studio-vertex--mid");
    return { vertex: v ? getComputedStyle(v).cursor : null, mid: m ? getComputedStyle(m).cursor : null };
  });
  log("vertex cursor is grab and midpoint cursor is copy", vertexCursor.vertex === "grab" && vertexCursor.mid === "copy", JSON.stringify(vertexCursor));
} else {
  log("building interior point available for cursor tests", false);
}
await pickTool("road");
await movePx(540, 520);
log("drawing cursor changes to crosshair", (await cursorNow()) === "crosshair", await cursorNow());

// Delete button removes the selected feature, undo restores it.
await pickTool("select");
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row", { hasText: bld.properties.name }).first().click();
await wait(600);
const beforeDelete = (await draft()).length;
await page.locator("#studioInspector").getByRole("button", { name: "Delete feature" }).click();
await wait(400);
const modalShown = await page.locator(".modal-backdrop").isVisible().catch(() => false);
log("delete opens a confirmation dialog", modalShown);
if (modalShown) {
  await page.locator(".modal-card__actions .button--danger").click();
  await wait(800);
}
const afterDelete = await draft();
log("delete removes the selected feature", afterDelete.length === beforeDelete - 1 && !afterDelete.some((f) => f.id === bld.id),
  `${beforeDelete} → ${afterDelete.length}`);
const delDisabledAfter = await page.evaluate(() => {
  const b = [...document.querySelectorAll("#studioInspector button")].find((x) => /Delete feature/.test(x.textContent || ""));
  return !b || b.disabled;
});
log("delete disables itself with nothing selected", delDisabledAfter);
await page.keyboard.press("Control+z");
await wait(700);
const afterUndoDelete = await draft();
log("undo restores the deleted feature", afterUndoDelete.some((f) => f.id === bld.id), `n=${afterUndoDelete.length}`);

// No cleanup needed: this run used an isolated browser profile and all
// write endpoints were intercepted, so the real draft and database are untouched.
console.log(`\nSUMMARY: ${results.filter(Boolean).length}/${results.length} passed`);
await browser.close();
process.exit(results.every(Boolean) ? 0 : 1);
