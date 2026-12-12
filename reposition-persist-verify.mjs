import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const results = [];
const log = (n, ok, d = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 140)));
await page.route("**/api/auth/me", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ user: { id: 1, email: "test@example.com", role: "editor" }, experience: "user", permissions: ["map.view","map.navigate","places.view","places.create","places.suggest","reviews.create","ratings.create","media.upload","profile.view","mapstudio.access","geometry.edit","roads.manage","buildings.manage","studio.publish"] }) }));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.evaluate(() => {
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("unilorin-studio-user-v1", JSON.stringify({ id: 1, email: "test@example.com", role: "editor" }));
  localStorage.removeItem("unilorin-studio-draft-v1");
  localStorage.removeItem("unilorin-building-overrides-v1");
});
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
async function selectPlace(name) {
  const search = page.locator('input[placeholder*="Search UNILORIN"]').first();
  await search.click(); await search.fill(name); await page.waitForTimeout(1500);
  await page.locator(".search-result, .place-row, [class*=search] button").filter({ hasText: name }).first().click().catch(async () => { await page.keyboard.press("Enter"); });
  await page.waitForTimeout(1800);
}
await selectPlace("University Gate");
await page.locator(".place-tab[data-tab='information']").click();
await page.waitForTimeout(400);
const coordsBefore = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
await page.locator("button", { hasText: "Reposition / rename place" }).click();
await page.waitForTimeout(1200);
const centre = await page.evaluate(() => { const p = window.__UNILORIN_MAP__.project(window.__UNILORIN_MAP__.getCenter()); return { x: p.x, y: p.y }; });
await page.mouse.click(centre.x + 110, centre.y - 50);
await page.waitForTimeout(900);
await page.locator(".place-recenter__name").fill("University Gate Persist Test");
await page.locator(".place-recenter__editor button", { hasText: "Save position & name" }).click();
await page.waitForTimeout(1800);
const statusAfter = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
const coordsAfter = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
console.log("BEFORE:", coordsBefore.trim());
console.log("AFTER SAVE:", statusAfter.trim());
log("save message says saved on this device (no Studio trip)", /Saved on this device/.test(statusAfter) && !/publish it there/.test(statusAfter), statusAfter.trim().slice(0, 160));
const movedText = statusAfter;
// Reload and reopen — position + name must persist from localStorage override alone
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
// localStorage.token seed survives reload (same origin); auth mock still applies via route
await selectPlace("University Gate Persist Test");
const title = await page.locator(".location-panel__title").textContent().catch(() => "");
await page.locator(".place-tab[data-tab='information']").click();
await page.waitForTimeout(500);
const statusReloaded = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
log("after reload: renamed place still found", /University Gate Persist Test/.test(title || ""), (title || "").trim());
log("after reload: position persisted", /Current point:/.test(statusReloaded) && statusReloaded.trim() !== coordsBefore.trim(), `before="${coordsBefore.trim().slice(0, 80)}" after="${statusReloaded.trim().slice(0, 80)}"`);
console.log(results.every(Boolean) ? "ALL PASS" : "SOME FAIL", `${results.filter(Boolean).length}/${results.length}`);
await browser.close();
process.exit(results.every(Boolean) ? 0 : 1);
