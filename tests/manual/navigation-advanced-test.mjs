import { chromium } from "@playwright/test";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/";
const BASE = "http://127.0.0.1:5173/";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 180)));
// Force the offline/local-graph path: block both OSRM endpoints.
await page.route("https://routing.openstreetmap.org/**", (r) => r.abort());
await page.route("https://router.project-osrm.org/**", (r) => r.abort());
// Signed-in administrator session (mocked /api/auth/me) so Map Studio opens.
await page.route("**/api/auth/me", (r) => r.fulfill({
  status: 200, contentType: "application/json",
  body: JSON.stringify({
    user: { id: 1, email: "test@example.com", role: "administrator" },
    experience: "admin",
    permissions: ["map.view", "map.navigate", "places.view", "places.create", "places.suggest", "reviews.create", "ratings.create", "media.upload", "profile.view", "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish", "moderation.access", "audit.view", "users.manage", "integrations.manage", "system.configure", "developer.access", "studio.rollback"],
  }),
}));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k); });
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.waitForFunction(() => { const s = document.querySelector("#splash"); if (!s) return true; const cs = getComputedStyle(s); return cs.opacity === "0" || cs.visibility === "hidden" || cs.display === "none" || cs.pointerEvents === "none"; }, { timeout: 30000 }).catch(() => {});
const wait = (ms) => page.waitForTimeout(ms);

// Seed a connected pedestrian network + one verified entrance near Senate Building.
const SEED = await page.evaluate(async () => {
  const res = await fetch("/places.geojson");
  const data = await res.json();
  const cent = (name) => { const p = data.features.find((f) => f.properties.common_name === name).properties; return [p.centroid_lng, p.centroid_lat]; };
  const lib = cent("University Library"), sen = cent("Senate Building"), sub = cent("SUB"), lt1 = cent("LT 1");
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const off = (p, dlng, dlat) => [p[0] + dlng, p[1] + dlat];
  const M1 = lerp(lib, sen, 0.5);
  const D1 = off(lerp(lib, sen, 0.5), -0.0004, -0.0012);
  const M2 = off(lerp(M1, sen, 0.5), -0.0018, -0.001);
  const STEPS_END = off(sen, -0.0003, 0.0002);
  const now = new Date().toISOString();
  const seg = (id, name, pts, extra = {}) => ({
    id, kind: "path",
    geometry: { type: "LineString", coordinates: pts },
    properties: { name, road_type: "footway", pedestrian: "yes", vehicle: "no", verification: "submitted", ...extra },
    source: "test", updated_at: now,
  });
  const feats = [
    seg("tseg-main-1", "Main Walk 1", [lib, M1]),
    seg("tseg-main-2", "Main Walk 2", [M1, M2, sen]),
    seg("tseg-detour-1", "South Detour 1", [lib, D1]),
    seg("tseg-detour-2", "South Detour 2", [D1, sen]),
    seg("tseg-steps", "Shortcut Steps", [M1, sen], { road_type: "steps" }),
    seg("tseg-to-sub", "Library West Path", [lib, off(lib, -0.0012, -0.0004), sub]),
    seg("tseg-sub-lt1", "SUB-LT Link", [sub, off(sub, 0.0016, -0.0002), lt1]),
    seg("tseg-lt1-sen", "LT1-Senate Link", [lt1, off(lt1, 0.0002, 0.0003), sen]),
    {
      id: "test-senate-entrance", kind: "place",
      geometry: { type: "Point", coordinates: off(sen, -0.00015, -0.0001) },
      properties: { name: "Senate Main Entrance", category: "entrance", verification: "submitted" },
      source: "test", updated_at: now,
    },
  ];
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("unilorin-studio-user-v1", JSON.stringify({ id: 1, email: "test@example.com", role: "administrator" }));
  localStorage.setItem("unilorin-studio-draft-v1", JSON.stringify(feats));
  localStorage.setItem("unilorin-studio-published-v1", JSON.stringify(feats));
  localStorage.setItem("unilorin-nav-history-v1", JSON.stringify([
    { dest: "University Library", at: new Date(Date.now() - 86400000).toISOString(), distanceM: 420 },
    { dest: "Senate Building", at: new Date(Date.now() - 3600000).toISOString(), distanceM: 800 },
  ]));
  return { lib, sen, sub, lt1 };
});
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(7000);

// Open Directions: Library -> Senate (local graph, OSRM blocked)
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="directions"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await wait(1500);
const dirOrigin = page.getByPlaceholder(/Your location/);
const dirDest = page.getByPlaceholder(/Choose destination/);
await dirOrigin.fill("University Library");
await dirDest.fill("Senate Building");
await page.locator("button", { hasText: "Get directions" }).click();
await wait(4000);
const resText1 = (await page.locator("#directionsPanel, .panel--directions, body").textContent().catch(() => "")) || "";
const bodyText1 = await page.evaluate(() => document.body.textContent.slice(0, 4000));
const cards1 = await page.locator(".route-card").count();
log("1 basic local-graph route (offline fallback)", cards1 >= 1 && /Leg 1|Fastest|route/i.test(bodyText1), `cards=${cards1}`);
await page.screenshot({ path: OUT + "navadv-basic.png" });

// Alternatives
const altCards = await page.locator(".route-card").count();
log("2 alternative routes offered", altCards >= 2, `cards=${altCards}`);

// Step-free: enable, recompute, route should differ (avoid steps shortcut)
const distOf = async () => page.evaluate(() => {
  const card = document.querySelector(".route-card--active .route-card__meta");
  return card ? card.textContent : "";
});
const distPlain = await distOf();
await page.locator('.dir-stepfree input[type="checkbox"]').check();
await wait(3500);
const distStepFree = await distOf();
const stepFreeNote = await page.evaluate(() => document.body.textContent.includes("Step-free route"));
log("3 step-free avoids tagged stairs", stepFreeNote && distStepFree !== distPlain, `plain="${distPlain}" stepfree="${distStepFree}"`);
await page.locator('.dir-stepfree input[type="checkbox"]').uncheck();
await wait(3000);

// Multi-stop: Library -> [Senate, LT 1 scrambled] -> SUB, then optimize
await dirDest.fill("SUB");
await page.locator("button", { hasText: "Add stop" }).click();
await wait(400);
await page.locator("button", { hasText: "Add stop" }).click();
await wait(400);
const stopInputs = page.locator(".dir-stop-input");
await stopInputs.nth(0).fill("Senate Building");
await stopInputs.nth(1).fill("LT 1");
await page.locator("button", { hasText: "Get directions" }).click().catch(() => {});
await wait(5000);
const journeyText = await page.evaluate(() => document.body.textContent);
const legsOk = /Leg 1/.test(journeyText) && /Leg 3/.test(journeyText);
const beforeOpt = [await stopInputs.nth(0).inputValue(), await stopInputs.nth(1).inputValue()];
await page.locator("button", { hasText: "Optimize order" }).click();
await wait(4500);
const afterOpt = [await stopInputs.nth(0).inputValue(), await stopInputs.nth(1).inputValue()];
log("4 multi-stop journey + optimize", legsOk && beforeOpt[0] === "Senate Building" && /LT 1/.test(afterOpt[0]), `legs=${legsOk} before=${beforeOpt} after=${afterOpt}`);
await page.screenshot({ path: OUT + "navadv-multistop.png" });

// Entrance picker for Senate Building (single-leg again)
await page.locator(".dir-stop-row .button", { hasText: "✕" }).first().click().catch(() => {});
await page.locator(".dir-stop-row .button", { hasText: "✕" }).first().click().catch(() => {});
await dirDest.fill("Senate Building");
await page.locator("button", { hasText: "Get directions" }).click().catch(() => {});
await wait(4000);
const entOpts = await page.locator(".dir-entrance select option").count();
const entText = await page.evaluate(() => document.querySelector(".dir-entrance")?.textContent || "");
log("5 verified entrance picker for Senate Building", entOpts >= 2 && /Senate Main Entrance/.test(entText), `options=${entOpts} text="${entText.slice(0, 80)}"`);

// Closure: Studio navnet panel, close tseg-main-1 (admin), recompute -> banner/detour
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="studio"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
}).catch(() => {});
await wait(2000);
await wait(300); // role is administrator via the mocked /api/auth/me session (select is locked)
await page.locator('.studio-rail__btn[data-panel="navnet"]').click();
await wait(1200);
const navnetVisible = await page.locator("#studioNavNet").isVisible().catch(() => false);
const segSelect = page.locator("#studioNavNet select").first();
await segSelect.selectOption("tseg-main-1");
const today = new Date();
const isoDay = (d) => d.toISOString().slice(0, 10);
const in7 = new Date(today.getTime() + 7 * 86400000);
await page.locator('#studioNavNet input[type="date"]').first().fill(isoDay(today));
await page.locator('#studioNavNet input[type="date"]').nth(1).fill(isoDay(in7));
await page.locator("#studioNavNet input[type='text']").first().fill("Test resurfacing works");
await page.locator("button", { hasText: "Add closure" }).click();
await wait(800);
const closureListed = (await page.locator("#studioNavNet").textContent().catch(() => ""))?.includes("active") || false;
await page.locator('#studioExitBtn').click().catch(() => {});
await wait(1500);
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="directions"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
}).catch(() => {});
await wait(1500);
await dirDest.fill("Senate Building");
await page.locator("button", { hasText: "Get directions" }).click().catch(() => {});
await wait(4500);
const afterClosure = await page.evaluate(() => document.body.textContent);
log("6 closure detour + banner", navnetVisible && closureListed && /closure/i.test(afterClosure), `navnet=${navnetVisible} listed=${closureListed} banner=${/closure/i.test(afterClosure)}`);
await page.screenshot({ path: OUT + "navadv-closure.png" });

// Share link roundtrip
await page.locator("button", { hasText: "Share route" }).click();
await wait(800);
const shareUrl = await page.locator("button", { hasText: "Share route" }).evaluate((el) => el.dataset.shareUrl || "");
let shareOk = false;
if (shareUrl) {
  const p2 = await ctx.newPage();
  await p2.goto(shareUrl, { timeout: 60000 }).catch(() => {});
  await p2.waitForTimeout(8000);
  const destVal = await p2.getByPlaceholder(/Choose destination/).inputValue().catch(() => "");
  shareOk = /Senate/.test(destVal);
  await p2.close();
}
log("7 shared route link reopens journey", shareOk, `url=${(shareUrl || "").slice(0, 90)}`);

// Saved journey + history controls
await page.getByPlaceholder(/Name this journey/).fill("Test journey A");
await page.locator("button", { hasText: "Save journey" }).click();
await wait(800);
const savedShown = await page.evaluate(() => [...document.querySelectorAll(".dir-saved-row")].map((el) => el.textContent).join(" | "));
const savedOk = /Test journey A/.test(savedShown);
await page.evaluate(() => {
  const btns = [...document.querySelectorAll(".dir-saved-row button")];
  btns.find((b) => b.textContent === "Delete")?.click();
});
await wait(600);
const afterDelete = await page.evaluate(() => [...document.querySelectorAll(".dir-saved-row")].map((el) => el.textContent).join(" | "));
const histRowsBefore = await page.locator(".dir-saved-row").count();
await page.locator("button", { hasText: "Clear all history" }).click().catch(() => {});
await wait(600);
const histTextAfter = await page.evaluate(() => document.body.textContent.includes("No navigation history yet"));
log("8 saved routes + history privacy controls", savedOk && !/Test journey A/.test(afterDelete) && histTextAfter, `saved=${savedOk} deleted=${!/Test journey A/.test(afterDelete)} cleared=${histTextAfter} histRowsBefore=${histRowsBefore}`);

// Indoor note on Senate Building details
await page.getByPlaceholder(/Search UNILORIN/).fill("Senate Building");
await wait(1500);
await page.locator(".search-result").first().click().catch(() => {});
await wait(1800);
const aboutText = await page.evaluate(() => document.querySelector(".location-panel__about")?.textContent || "");
log("9 indoor limitation honestly shown", /Indoor navigation is not available/.test(aboutText), aboutText.slice(0, 100));

// Concurrent clicks don't break the panel
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(8000);
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="directions"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
}).catch(() => {});
await wait(1200);
await page.getByPlaceholder(/Your location/).fill("University Library");
await page.getByPlaceholder(/Choose destination/).fill("Senate Building");
const goBtn = page.locator("button", { hasText: "Get directions" });
await goBtn.click().catch(() => {});
await goBtn.click().catch(() => {});
await wait(4500);
const cardsConc = await page.locator(".route-card").count();
log("10 concurrent route requests stay stable", cardsConc >= 1, `cards=${cardsConc} results="${(await page.locator("#directionsPanel").textContent().catch(() => ""))?.replace(/\s+/g, " ").slice(0, 220)}"`);

console.log(`SUMMARY: ${results.filter(Boolean).length}/${results.length} passed`);
await ctx.close();
await browser.close();
