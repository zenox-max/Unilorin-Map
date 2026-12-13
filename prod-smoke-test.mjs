import { chromium } from "@playwright/test";
const URL = "https://unilorin-map.pages.dev/";
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message.slice(0, 160)));
await page.goto(URL, { timeout: 90000 }).catch((e) => console.log("goto err", e.message.slice(0, 120)));
await page.waitForTimeout(12000);
const state = await page.evaluate(() => ({
  title: document.title,
  hasMap: !!window.__UNILORIN_MAP__,
  canvas: !!document.querySelector(".maplibregl-canvas"),
  splashDone: document.querySelector("#splash")?.className || "none",
})).catch((e) => ({ error: e.message.slice(0, 120) }));
console.log("STATE:", JSON.stringify(state));
const search = page.locator('input[placeholder*="Search UNILORIN"]').first();
await search.click().catch(() => {});
await search.fill("University Library").catch(() => {});
await page.waitForTimeout(2000);
await page.locator(".search-result, .place-row, [class*=search] button").filter({ hasText: "University Library" }).first().click().catch(async () => { await page.keyboard.press("Enter"); });
await page.waitForTimeout(2500);
const panelTitle = await page.locator(".location-panel__title").textContent().catch(() => "");
console.log("PANEL:", (panelTitle || "").trim());
console.log("PAGEERRORS:", JSON.stringify(errors.slice(0, 5)));
await page.screenshot({ path: "C:/Users/LENOVO/AppData/Local/Temp/opencode/prod-smoke.png" });
await browser.close();
