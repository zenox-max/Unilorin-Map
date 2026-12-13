/* Recapture the README screenshots from the running app.
   Usage: node scripts/capture-readme-screenshots.mjs [baseUrl]
   Default base is production; pass http://127.0.0.1:5173 for local dev.
   Desktop shots: 1440x900 viewport resized to 1280x800 (matching the
   historical gallery). Also captures the mobile hero frame. */
import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.argv[2] || process.env.SCREENSHOT_BASE_URL || "https://unilorin-map.pages.dev/";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "docs/assets/screenshots");
const assetsDir = path.join(root, "docs/assets");
await mkdir(outDir, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

async function shot(name) {
  const file = path.join(outDir, name);
  try {
    await page.screenshot({ path: file, resize: { width: 1280, height: 800 } });
  } catch {
    await page.screenshot({ path: file });
  }
  console.log("shot", name);
}
async function clickText(text) {
  await page.getByRole("button", { name: new RegExp(text, "i") }).first().click();
}

try {
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForSelector(".search-input", { timeout: 60000 });
  await page.waitForTimeout(10000);
  await page.locator(".welcome-card__close").click().catch(() => {});
  await page.waitForTimeout(600);

  // 01 main map (hero crop too)
  await shot("01-main-map.jpg");
  await page.screenshot({ path: path.join(assetsDir, "unilorin-maps-showcase-static.png"), clip: { x: 0, y: 0, width: 1440, height: 560 } }).catch(() => {});
  console.log("shot hero static");

  // 02 places directory filtered
  await clickText("Places");
  await page.waitForTimeout(1200);
  const placesInput = page.locator(".places-filter").first();
  if (await placesInput.count()) { await placesInput.fill("library", { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(1200); }
  await shot("02-search-places.jpg");

  // 03 place details (Life Sciences Library)
  await page.getByText("Life Sciences Library", { exact: false }).first().click().catch(() => {});
  await page.waitForTimeout(2500);
  await shot("03-place-details.jpg");

  // 04 navigation: open directions, compute a walk route if possible
  await clickText("Directions");
  await page.waitForTimeout(1000);
  const originInput = page.getByPlaceholder("Your location").first();
  const destInput = page.getByPlaceholder("Choose destination").first();
  if ((await originInput.count()) && (await destInput.count())) {
    await originInput.fill("University Library", { timeout: 5000 }).catch(() => {});
    await destInput.fill("University Stadium", { timeout: 5000 }).catch(() => {});
    await page.getByRole("button", { name: /get directions/i }).first().click().catch(() => {});
    await page.waitForTimeout(7000);
  }
  await shot("04-navigation.jpg");

  // 05 3D view
  await clickText("3D View");
  await page.waitForTimeout(3000);
  await shot("05-3d-campus.jpg");

  // 06 Map Studio
  await clickText("Map Studio");
  await page.waitForTimeout(3500);
  await shot("06-map-studio.jpg");

  // 07 settings (leave Studio first — its drawer covers the sidebar)
  await clickText("Home").catch(() => {});
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: /Settings/i }).first().click({ timeout: 6000 }).catch(async () => {
    await page.evaluate(() => { location.hash = "#/settings"; });
  });
  await page.waitForTimeout(2500);
  await shot("07-settings.jpg");
} catch (err) {
  console.error("capture failed:", err?.message || err);
} finally {
  await browser.close();
}

// Mobile hero frame (900x1340 at 2x)
try {
  const mob = await chromium.launch();
  const ctx = await mob.newContext({ viewport: { width: 450, height: 670 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const mp = await ctx.newPage();
  await mp.goto(BASE, { waitUntil: "domcontentloaded", timeout: 90000 });
  await mp.waitForSelector(".search-input", { timeout: 60000 }).catch(() => {});
  await mp.waitForTimeout(9000);
  await mp.locator(".welcome-card__close").click().catch(() => {});
  await mp.waitForTimeout(600);
  await mp.screenshot({ path: path.join(assetsDir, "unilorin-maps-showcase-mobile.png") });
  console.log("shot mobile hero");
  await mob.close();
} catch (err) {
  console.error("mobile capture failed:", err?.message || err);
}
console.log("done");
