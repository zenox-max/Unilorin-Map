import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/reposition-";
const results = [];
const log = (n, ok, d = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 160)));
await page.route("**/api/auth/me", (r) => r.fulfill({
  status: 200, contentType: "application/json",
  body: JSON.stringify({ user: { id: 1, email: "test@example.com", role: "editor" }, experience: "user", permissions: ["map.view","map.navigate","places.view","places.create","places.suggest","reviews.create","ratings.create","media.upload","profile.view","mapstudio.access","geometry.edit","roads.manage","buildings.manage","studio.publish"] }),
}));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.evaluate(() => {
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("unilorin-studio-user-v1", JSON.stringify({ id: 1, email: "test@example.com", role: "editor" }));
  localStorage.removeItem("unilorin-studio-draft-v1");
  localStorage.removeItem("unilorin-building-overrides-v1");
});
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);

// University Gate present (search by new name, and by old alias)
for (const q of ["University Gate", "Learning Gate"]) {
  const found = await page.evaluate(async (query) => {
    const data = await (await fetch("/places.geojson")).json();
    return data.features.filter((f) => (f.properties.common_name || "").toLowerCase().includes(query.toLowerCase()) || (f.properties.aliases || []).some((a) => a.toLowerCase() === query.toLowerCase())).map((f) => f.properties.common_name);
  }, q);
  log(`dataset: "${q}" resolves to University Gate`, found.includes("University Gate"), JSON.stringify(found));
}
const gates = await page.evaluate(async () => {
  const data = await (await fetch("/places.geojson")).json();
  return data.features.filter((f) => f.properties.category === "gate").map((f) => f.properties.common_name);
});
log("exactly one gate place in dataset", gates.length === 1 && gates[0] === "University Gate", JSON.stringify(gates));

async function selectPlace(name) {
  const search = page.locator('input[placeholder*="Search UNILORIN"]').first();
  await search.click();
  await search.fill(name);
  await page.waitForTimeout(1500);
  const item = page.locator(".search-result, .place-row, [class*=search] button").filter({ hasText: name }).first();
  await item.click().catch(async () => { await page.keyboard.press("Enter"); });
  await page.waitForTimeout(1800);
}
await selectPlace("University Gate");
const title1 = await page.locator(".location-panel__title").textContent().catch(() => "");
log("University Gate opens in panel", /University Gate/.test(title1 || ""), (title1 || "").trim());

await page.locator(".place-tab[data-tab='information']").click();
await page.waitForTimeout(500);
await page.locator("button", { hasText: "Reposition / rename place" }).click();
await page.waitForTimeout(1200);
const editorVisible = await page.locator(".place-recenter__editor").isVisible().catch(() => false);
const nameVal = await page.locator(".place-recenter__name").inputValue().catch(() => "");
log("Reposition editor opens with current name", editorVisible && nameVal === "University Gate", `visible=${editorVisible} name=${nameVal}`);
await page.screenshot({ path: OUT + "editor-open.png" });

// Click map offset from centre to drop pin at a new spot (test-local move ~30m NE)
const centre = await page.evaluate(() => { const p = window.__UNILORIN_MAP__.project(window.__UNILORIN_MAP__.getCenter()); return { x: p.x, y: p.y }; });
await page.mouse.click(centre.x + 90, centre.y - 40);
await page.waitForTimeout(800);
const statusAfterClick = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
log("map click sets new point", /New point:/.test(statusAfterClick), statusAfterClick.trim().slice(0, 120));

// Rename + save
await page.locator(".place-recenter__name").fill("University Gate (Test)");
await page.locator("button", { hasText: "Save position & name" }).click();
await page.waitForTimeout(1800);
const title2 = await page.locator(".location-panel__title").textContent().catch(() => "");
const status2 = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
log("save applies rename", /University Gate \(Test\)/.test(title2 || ""), `${(title2 || "").trim()} | ${(status2 || "").trim().slice(0, 160)}`);
const editorGone = !(await page.locator(".place-recenter__editor").isVisible().catch(() => false));
log("editor closes after save", editorGone);
await page.screenshot({ path: OUT + "after-save.png" });

// Cancel path: reopen, move, cancel → name unchanged
await page.locator("button", { hasText: "Reposition / rename place" }).click();
await page.waitForTimeout(800);
await page.locator(".place-recenter__name").fill("Should Not Save");
await page.locator(".place-recenter__editor button", { hasText: "Cancel" }).click();
await page.waitForTimeout(800);
const title3 = await page.locator(".location-panel__title").textContent().catch(() => "");
log("cancel discards edits", /University Gate \(Test\)/.test(title3 || ""), (title3 || "").trim());

console.log(results.every(Boolean) ? "ALL PASS" : "SOME FAIL", `${results.filter(Boolean).length}/${results.length}`);
await browser.close();
process.exit(results.every(Boolean) ? 0 : 1);
