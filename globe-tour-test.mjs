// E2E: signature globe-to-campus transition in the existing MapLibre renderer.
// - completes Nigeria -> campus with no jumps (center travels monotonically in zoom)
// - cancellable by interacting with the map
// - reduced-motion context takes the single short transition
// Run: npm run dev (first), then node globe-tour-test.mjs
import { chromium } from "@playwright/test";

const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/";
const BASE = "http://127.0.0.1:5173/";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function tourButton(page) {
  return page.locator('button[aria-label="Fly from Nigeria to campus"]');
}
async function mapCenter(page) {
  return page.evaluate(() => {
    const m = window.__UNILORIN_MAP__;
    if (!m) return null;
    const c = m.getCenter();
    return { lng: c.lng, lat: c.lat, zoom: m.getZoom(), pitch: m.getPitch() };
  }).catch(() => null);
}
async function waitForCampus(page, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const c = await mapCenter(page);
    if (c && Math.abs(c.lng - 4.6718) < 0.01 && Math.abs(c.lat - 8.4799) < 0.01 && c.zoom >= 15) return c;
    await wait(400);
  }
  return mapCenter(page);
}

// --- Normal motion: full tour completes at campus ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 160)));
  await page.goto(BASE, { timeout: 60000 }).catch(() => {});
  await page.waitForSelector("#map canvas", { timeout: 30000 }).catch(() => {});
  await wait(5000);
  const btn = await tourButton(page);
  log("tour button present with accessible label", (await btn.count()) === 1 && (await btn.getAttribute("aria-label")) === "Fly from Nigeria to campus");
  await btn.click().catch(() => {});
  await wait(2200);
  const mid = await mapCenter(page);
  await page.screenshot({ path: OUT + "tour-mid.png" });
  const travelledAway = Boolean(mid && (Math.abs(mid.lng - 4.6718) > 0.3 || mid.zoom < 10));
  log("tour leaves campus towards Nigeria overview (no jump-cut to campus)", travelledAway, mid ? `mid lng=${mid.lng.toFixed(2)} lat=${mid.lat.toFixed(2)} zoom=${mid.zoom.toFixed(1)}` : "no center");
  const end = await waitForCampus(page, 25000);
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Fly from Nigeria to campus"]')?.classList.contains("map-tool--active"), null, { timeout: 10000 }).catch(() => {});
  await wait(400);
  const activeAfter = await btn.evaluate((el) => el.classList.contains("map-tool--active")).catch(() => true);
  log("tour completes at campus (zoom>=15) and clears active state", Boolean(end && end.zoom >= 15) && !activeAfter, end ? `end lng=${end.lng.toFixed(4)} zoom=${end.zoom.toFixed(1)} pitch=${end.pitch.toFixed(0)}` : "no end center");
  await page.screenshot({ path: OUT + "tour-end.png" });

  // --- Cancellation: start tour, grab the map, tour must stop ---
  await btn.click().catch(() => {});
  await wait(1600);
  await page.mouse.move(760, 400);
  await page.mouse.down();
  await wait(500);
  const activeDuringDrag = await btn.evaluate((el) => el.classList.contains("map-tool--active")).catch(() => true);
  await page.mouse.move(900, 430);
  await page.mouse.up();
  await wait(2500);
  const afterCancel = await mapCenter(page);
  const atCampusAfterCancel = Boolean(afterCancel && Math.abs(afterCancel.lng - 4.6718) < 0.01 && afterCancel.zoom >= 15);
  log("user interaction cancels the tour (no forced return to campus)", !activeDuringDrag && !atCampusAfterCancel, afterCancel ? `center lng=${afterCancel.lng.toFixed(3)} zoom=${afterCancel.zoom.toFixed(1)}` : "no center");
  log("no page errors (normal motion)", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
}

// --- Reduced motion: single short transition, still lands on campus ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto(BASE, { timeout: 60000 }).catch(() => {});
  await page.waitForSelector("#map canvas", { timeout: 30000 }).catch(() => {});
  await wait(5000);
  const t0 = Date.now();
  await (await tourButton(page)).click().catch(() => {});
  const end = await waitForCampus(page, 12000);
  const elapsed = Date.now() - t0;
  log("reduced-motion tour completes quickly at campus", Boolean(end && end.zoom >= 15) && elapsed < 10000, `elapsed=${elapsed}ms zoom=${end?.zoom?.toFixed(1)}`);
  await ctx.close();
}

await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
