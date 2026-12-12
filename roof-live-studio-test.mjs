import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/live-studio-";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 160)));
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
// Enter Map Studio (initializes the Three.js building-model layer)
await page.locator(".sidebar-link__label", { hasText: "Map Studio" }).first().click({ timeout: 15000 }).catch((e) => console.log("studio click failed", e.message.slice(0, 120)));
const ready = await page.waitForFunction(() => {
  const d = window.__UNILORIN_BUILDING_DEBUG__;
  return d && d.groups > 0;
}, { timeout: 40000 }).then(() => true).catch(() => false);
console.log("building layer ready:", ready);
console.log("INFO", JSON.stringify(await page.evaluate(() => ({
  debug: window.__UNILORIN_BUILDING_DEBUG__ ?? null,
  vis: window.__UNILORIN_MAP__?.getLayer("studio-building-models") ? window.__UNILORIN_MAP__.getLayoutProperty("studio-building-models", "visibility") : null,
}))));

async function shot(name, placeName, zoom = 17, pitch = 55, bearing = 0) {
  await page.evaluate(async ([placeName, zoom, pitch, bearing]) => {
    const data = await (await fetch("/places.geojson")).json();
    const f = data.features.find((x) => x.properties.common_name === placeName);
    window.__UNILORIN_MAP__.jumpTo({ center: [f.properties.centroid_lng, f.properties.centroid_lat], zoom, pitch, bearing });
  }, [placeName, zoom, pitch, bearing]);
  await page.waitForTimeout(4000);
  await page.screenshot({ path: OUT + name + ".png" });
  console.log("shot", name, placeName);
}
await shot("faculty-of-arts", "Faculty of Arts");
await shot("faculty-of-arts-rot", "Faculty of Arts", 17, 55, 150);
await shot("library", "University Library");
await shot("block7-rot", "Block 7", 17, 55, 120);
await browser.close();
console.log("done");
