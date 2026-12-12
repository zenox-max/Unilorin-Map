import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/recenter-";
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
});
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);

async function selectPlace(name) {
  const search = page.locator('input[placeholder*="Search UNILORIN"]').first();
  await search.click();
  await search.fill(name);
  await page.waitForTimeout(1500);
  const item = page.locator(".search-result, .place-row, [class*=search] button").filter({ hasText: name }).first();
  await item.click().catch(async () => { await page.keyboard.press("Enter"); });
  await page.waitForTimeout(1800);
}
async function openInformationAndRecenter(name, shot) {
  await page.locator(".place-tab[data-tab='information']").click();
  await page.waitForTimeout(500);
  const sectionText = await page.locator(".place-recenter").textContent().catch(() => "");
  log(`${name}: Location point section in Information tab`, /Location point/.test(sectionText || "") && /Recenter point on its building/.test(sectionText || ""), (sectionText || "").trim().slice(0, 140));
  const before = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
  await page.locator(".place-recenter__actions .button--primary").click();
  await page.waitForTimeout(3500);
  const after = await page.evaluate(() => document.querySelector(".place-recenter__status")?.textContent || "");
  log(`${name}: recenter result message`, /recentred|already centred/.test(after), after.trim().slice(0, 200));
  await page.screenshot({ path: OUT + shot + ".png" });
  // Verify the (possibly updated) place point/centroid is inside its footprint via source features
  const inside = await page.evaluate(async (placeName) => {
    const map = window.__UNILORIN_MAP__;
    const feats = map.querySourceFeatures("places");
    const f = feats.find((x) => x.properties.common_name === placeName);
    if (!f) return { found: false };
    const c = [f.properties.centroid_lng, f.properties.centroid_lat];
    const data = await (await fetch("/places.geojson")).json();
    const pf = data.features.find((x) => x.properties.common_name === placeName);
    let ring = null;
    if (pf.geometry.type === "Polygon") ring = pf.geometry.coordinates[0];
    else if (pf.geometry.type === "Point") {
      const all = await (await fetch("/campus_buildings.geojson")).json();
      let best = null, bestD = 1e18;
      const pip = (p, r) => { let ins = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) ins = !ins; } return ins; };
      for (const bf of all.features) {
        const r = bf.geometry?.coordinates?.[0];
        if (!r) continue;
        if (pip(c, r)) { best = bf; break; }
      }
      return { found: true, insideBuilding: !!best, building: best?.properties?.id || null, centroid: c };
    }
    let ins = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j]; if ((yi > c[1]) !== (yj > c[1]) && c[0] < ((xj - xi) * (c[1] - yi)) / (yj - yi) + xi) ins = !ins; }
    return { found: true, insideOwn: ins, centroid: c };
  }, name);
  console.log(name, "VERIFY", JSON.stringify(inside));
  log(`${name}: point now inside its building/footprint`, inside.insideOwn === true || inside.insideBuilding === true, JSON.stringify(inside));
}

await selectPlace("Faculty of Arts");
await openInformationAndRecenter("Faculty of Arts", "faculty-of-arts");
await selectPlace("Saint Thomas Aquinas");
await openInformationAndRecenter("Saint Thomas Aquinas Catholic Chaplaincy", "st-thomas");
console.log(results.every(Boolean) ? "ALL PASS" : "SOME FAIL", `${results.filter(Boolean).length}/${results.length}`);
await browser.close();
process.exit(results.every(Boolean) ? 0 : 1);
