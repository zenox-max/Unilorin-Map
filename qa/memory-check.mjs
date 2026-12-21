import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"] });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 768 } })).newPage();
await page.goto(BASE + "#/home", { waitUntil: "load" });
await page.waitForTimeout(1500);
const measure = () =>
  page.evaluate(() => ({
    heap: performance.memory ? performance.memory.usedJSHeapSize : null,
    nodes: document.getElementsByTagName("*").length,
    listeners: 0,
  }));
async function cycles(n) {
  for (let i = 0; i < n; i++) {
    await page.keyboard.press("Escape").catch(() => {});
    const settings = page.locator(".settings-button, [aria-label*='settings' i]").first();
    if (await settings.isVisible().catch(() => false)) await settings.click({ timeout: 1500 }).catch(() => {});
    await page.waitForTimeout(60);
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(60);
  }
  await page.waitForTimeout(600);
}
const m0 = await measure();
await cycles(40);
const m1 = await measure();
await cycles(40);
const m2 = await measure();
await cycles(40);
const m3 = await measure();
console.log(JSON.stringify({ m0, m1, m2, m3 }, null, 1));
await browser.close();
