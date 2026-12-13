import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/chapel-";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 180)));
await page.route("**/api/auth/me", (r) => r.fulfill({
  status: 200, contentType: "application/json",
  body: JSON.stringify({
    user: { id: 1, email: "test@example.com", role: "editor" },
    experience: "user",
    permissions: ["map.view", "map.navigate", "places.view", "places.create", "places.suggest", "reviews.create", "ratings.create", "media.upload", "profile.view", "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish"],
  }),
}));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.evaluate(() => {
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("unilorin-studio-user-v1", JSON.stringify({ id: 1, email: "test@example.com", role: "editor" }));
});
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);

// --- 1. Chapel marker + building at zoom 18, screenshot; project point for clicks
const pt = await page.evaluate(async () => {
  const data = await (await fetch("/places.geojson")).json();
  const f = data.features.find((x) => x.properties.id === "uil-main-university-chapel");
  const c = f.geometry.coordinates;
  const map = window.__UNILORIN_MAP__;
  map.jumpTo({ center: c, zoom: 18.5, pitch: 50, bearing: 0 });
  await new Promise((r) => setTimeout(r, 1200));
  const p = map.project(c);
  return { x: p.x, y: p.y, coords: c, name: f.properties.common_name };
});
await page.waitForTimeout(1500);
await page.screenshot({ path: OUT + "marker-in-building.png" });
console.log("chapel pt screen:", JSON.stringify(pt));

// --- 2. Right-click the place → context menu with Edit option
await page.mouse.click(pt.x, pt.y, { button: "right" });
await page.waitForTimeout(800);
const menuText = await page.locator(".studio-context-menu").textContent().catch(() => "");
log("right-click menu shows Edit option", /Edit Saint Thomas/.test(menuText || ""), (menuText || "").trim().slice(0, 120));
await page.screenshot({ path: OUT + "context-menu.png" });

// --- 3. Click Edit in Map Studio from the menu → Studio opens with chapel selected in inspector
await page.locator(".studio-context-menu__item", { hasText: "Edit Saint Thomas" }).click().catch((e) => console.log("menu edit click fail", e.message.slice(0, 160)));
await page.waitForTimeout(2500);
const studioVisible = await page.locator(".studio__left").isVisible().catch(() => false);
const inspectorName = await page.evaluate(() => {
  const inputs = [...document.querySelectorAll("#studioInspector input")];
  return inputs.map((i) => i.value).join(" | ");
});
log("Studio opens from right-click Edit", studioVisible, "");
log("Inspector shows Saint Thomas selected", /Saint Thomas/.test(inspectorName), inspectorName.slice(0, 140));
await page.screenshot({ path: OUT + "studio-edit.png" });

// --- 4. Back to app → OSM latest places button
await page.locator("#studioExitBtn").click().catch(() => {});
await page.waitForTimeout(2000);
await page.locator(".sidebar-link__label", { hasText: "Places" }).first().click().catch(() => {});
await page.waitForTimeout(1500);
const osmBtn = page.locator("button", { hasText: "Load latest places from OpenStreetMap" }).first();
const osmVisible = await osmBtn.isVisible().catch(() => false);
log("OSM button visible in Places panel", osmVisible);
if (osmVisible) {
  await osmBtn.click();
  // toast shows for 3.5s; poll
  let toastText = "";
  for (let i = 0; i < 40 && !toastText; i++) {
    await page.waitForTimeout(1000);
    toastText = await page.evaluate(() => document.querySelector(".toast--visible")?.textContent || "");
  }
  console.log("OSM TOAST:", toastText);
  const generic = /Could not fetch OpenStreetMap data\. Check your connection and try again\./.test(toastText);
  log("OSM load: success or detailed error (not generic)", toastText.length > 0 && !generic, toastText.slice(0, 180));
  await page.screenshot({ path: OUT + "osm-result.png" });
}
console.log(results.every(Boolean) ? "ALL PASS" : "SOME FAIL", `${results.filter(Boolean).length}/${results.length}`);
await browser.close();
process.exit(results.every(Boolean) ? 0 : 1);
