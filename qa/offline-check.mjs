import { chromium } from "@playwright/test";
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
const page = await ctx.newPage();
await page.goto("https://unilorin-map.pages.dev/", { waitUntil: "load", timeout: 90000 });
// let the service worker install + precache
await page.waitForTimeout(15000);
const sw = await page.evaluate(async () => ({ controlled: !!navigator.serviceWorker.controller, regs: (await navigator.serviceWorker.getRegistrations()).length, cacheKeys: await caches.keys() }));
console.log("SW:", JSON.stringify(sw).slice(0, 300));
// go offline and reload
await ctx.setOffline(true);
const t0 = Date.now();
await page.reload({ waitUntil: "load", timeout: 60000 }).catch((e) => console.log("reload error:", e.message.slice(0, 120)));
await page.waitForTimeout(6000);
const offline = await page.evaluate(() => ({ title: document.title, bodyLen: document.body.innerText.length, hasMap: !!window.__UNILORIN_MAP__, text: document.body.innerText.replace(/\s+/g, " ").slice(0, 150) })).catch((e) => ({ error: e.message.slice(0, 100) }));
console.log("OFFLINE:", JSON.stringify(offline).slice(0, 400), "elapsed", Date.now() - t0, "ms");
await ctx.setOffline(false);
await page.screenshot({ path: "qa/offline-reload.png" });
await browser.close();
