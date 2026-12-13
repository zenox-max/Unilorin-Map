// E2E: Open Geospatial Services replacing Google Maps Platform.
// - Google Maps Platform gone from App Integrations; Google Account preserved
// - Settings -> Open Geospatial Services: 5 independent cards, health only after real checks
// - Photon search: campus results first, external labelled after; works when Photon blocked
// - Elevation row in place Information; omitted gracefully when blocked
// - OSRM routing still computes a route; MapLibre renderer untouched
// Run: node open-geo-test.mjs  (needs `npm run dev` :5173, API :8787, internet for public geo services)
import { chromium } from "@playwright/test";

const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/";
const BASE = "http://127.0.0.1:5173/";
const LIB = "uil-main-university-library";
const results = [];
const pageErrors = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 160)));
const wait = (ms) => page.waitForTimeout(ms);
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await wait(6000);
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k); });
// Sign in as the seeded administrator: Geo Services is an admin-only settings section now.
const adminLogin = await fetch("http://localhost:8787/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: process.env.STUDIO_ADMIN_EMAIL || "admin@unilorin.local", password: process.env.STUDIO_ADMIN_PASSWORD || "admin1234" }) }).then((r) => r.json().catch(() => null)).catch(() => null);
if (adminLogin?.token) {
  await page.evaluate((u) => {
    localStorage.setItem("unilorin-studio-token-v1", u.token);
    localStorage.setItem("unilorin-studio-user-v1", JSON.stringify(u.user));
  }, adminLogin);
}
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6000);

async function openSettingsSection(label) {
  await page.locator('button[aria-label="Open map settings"]').click().catch(() => {});
  await wait(1500);
  await page.locator(".sc-nav__item", { hasText: label }).click().catch(() => {});
  await wait(1800);
}
const pillText = async (cardText) => {
  const card = page.locator(".integration-card", { hasText: cardText }).first();
  return (await card.locator(".integration-status").textContent().catch(() => ""))?.trim() ?? "";
};
async function waitPill(cardText, expected, timeout = 30000) {
  await page.waitForFunction(({ cardText: ct, expected: ex }) => {
    const card = [...document.querySelectorAll(".integration-card")].find((c) => (c.textContent || "").includes(ct));
    return (card?.querySelector(".integration-status")?.textContent || "").trim() === ex;
  }, { cardText, expected }, { timeout }).catch(() => {});
  return pillText(cardText);
}

// 1. Google Maps Platform removed; Google Account preserved (Connected Accounts section)
await openSettingsSection("Connected Accounts");
const integrationsText = await page.locator("#scContent").textContent().catch(() => "");
log("Google Maps Platform card removed", !(integrationsText || "").includes("Google Maps Platform"));
log("Google Account integration preserved", /Google/.test(integrationsText || ""));
await page.screenshot({ path: OUT + "geo-settings-integrations.png" });

// 2. Open Geospatial Services section with independent cards (nothing pre-connected)
await page.locator(".sc-nav__item", { hasText: "Integrations & APIs" }).click().catch(() => {});
await wait(1800);
const geoText = await page.locator("#scContent").textContent().catch(() => "");
const cardCount = await page.locator("#scContent .integration-card").count();
log("Open Geospatial Services shows 5 service cards", cardCount === 5, `cards=${cardCount}`);
for (const name of ["OpenStreetMap / Overpass", "Photon Geocoding", "OSRM Routing", "Valhalla Routing", "Elevation Service"]) {
  log(`card present: ${name}`, (geoText || "").includes(name));
}
const pillsBefore = await page.locator("#scContent .integration-status").allTextContents();
log("nothing marked Connected before any test", !pillsBefore.some((p) => p.trim() === "Connected"), `pills=${pillsBefore.map((p) => p.trim()).join(",")}`);
log("Valhalla shows Not Configured (no endpoint)", (await pillText("Valhalla Routing")) === "Not Configured", await pillText("Valhalla Routing"));
await page.screenshot({ path: OUT + "geo-services-before-tests.png" });

// 3. Real health checks flip status only on success
async function testCard(cardText, expectedPill, timeout = 45000) {
  const card = page.locator(".integration-card", { hasText: cardText }).first();
  await card.locator("button", { hasText: "Test connection" }).click().catch(() => {});
  return waitPill(cardText, expectedPill, timeout);
}
log("Photon health check → Connected", (await testCard("Photon Geocoding", "Connected")) === "Connected", await pillText("Photon Geocoding"));
log("Elevation health check → Connected", (await testCard("Elevation Service", "Connected")) === "Connected", await pillText("Elevation Service"));
log("OSRM health check → Connected", (await testCard("OSRM Routing", "Connected")) === "Connected", await pillText("OSRM Routing"));
await page.locator(".integration-card", { hasText: "OpenStreetMap / Overpass" }).first().locator("button", { hasText: "Test connection" }).click().catch(() => {});
await page.waitForFunction(() => {
  const card = [...document.querySelectorAll(".integration-card")].find((c) => (c.textContent || "").includes("OpenStreetMap / Overpass"));
  const pill = (card?.querySelector(".integration-status")?.textContent || "").trim();
  return pill === "Connected" || pill === "Unavailable";
}, null, { timeout: 60000 }).catch(() => {});
const overpassPill = await pillText("OpenStreetMap / Overpass");
const overpassCardText = await page.locator(".integration-card", { hasText: "OpenStreetMap / Overpass" }).first().textContent().catch(() => "");
// This machine's egress IP is permanently banned from overpass-api.de, so the
// honest outcome here is Unavailable with the ban explained (discovery falls
// back to the OSM API). Connected is accepted if the instance allows us.
log("Overpass health check ran (Connected, or honestly Unavailable with reason)",
  overpassPill === "Connected" || (overpassPill === "Unavailable" && /Last check/.test(overpassCardText || "")),
  `${overpassPill} · ${(overpassCardText || "").match(/Last check:[^\n]*/)?.[0] || ""}`.slice(0, 220));
const valhallaAfter = await testCard("Valhalla Routing", "Not Configured", 8000);
const toastV = await page.locator(".toast").textContent().catch(() => "");
log("Valhalla test without endpoint stays Not Configured (not faked)", valhallaAfter === "Not Configured" && /not configured/i.test(toastV || ""), `${valhallaAfter} · ${toastV?.trim()}`);
await page.screenshot({ path: OUT + "geo-services-after-tests.png" });
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6000);

// 4. Photon search: campus first, external labelled after
const searchInput = page.getByPlaceholder(/Search UNILORIN/);
await searchInput.click().catch(() => {});
await searchInput.fill("University Library").catch(() => {});
await wait(2500);
const firstResult = (await page.locator(".search-result__name").first().textContent().catch(() => "")) || "";
log("campus search still finds University Library first", /University Library/.test(firstResult), firstResult.trim());
await searchInput.fill("Ilorin").catch(() => {});
await page.waitForSelector(".search-section-heading:has-text('Outside campus')", { timeout: 25000 }).catch(() => {});
await wait(800);
const order = await page.evaluate(() => {
  const headings = [...document.querySelectorAll(".search-section-heading")].map((h) => h.textContent || "");
  const internalIdx = headings.findIndex((h) => /result/.test(h));
  const externalIdx = headings.findIndex((h) => /Outside campus/.test(h));
  return { internalIdx, externalIdx, headings };
});
const externalItems = await page.locator(".search-result--external").count();
log("Photon external results labelled after campus results", order.externalIdx > order.internalIdx && externalItems > 0, `external items=${externalItems} headings=${order.headings.join(" | ")}`);
await page.screenshot({ path: OUT + "geo-photon-search.png" });
await page.locator(".search-result--external").first().click().catch(() => {});
await wait(2500);
const extTitle = await page.locator(".location-panel__title").textContent().catch(() => "");
const extAbout = await page.locator(".location-panel__about").textContent().catch(() => "");
log("external Photon feature opens labelled as external (not verified campus data)", Boolean(extTitle) && /External|Photon/.test(extAbout || ""), `${extTitle?.trim()} · ${(extAbout || "").slice(0, 80)}`);

// 5. Elevation in place Information
await page.goto(`${BASE}#/place/${LIB}`, { timeout: 60000 }).catch(() => {});
await wait(4500);
await page.locator(".place-tab[data-tab='information']").click().catch(() => {});
await page.waitForFunction(() => /Elevation \(OpenTopoData\)/.test(document.querySelector(".place-tab-panel[data-panel='information']")?.textContent || ""), null, { timeout: 25000 }).catch(() => {});
const infoText = await page.locator(".place-tab-panel[data-panel='information']").textContent().catch(() => "");
log("place Information shows OpenTopoData elevation", /Elevation \(OpenTopoData\)\s*\d+\s*m/.test(infoText || ""), (infoText || "").match(/Elevation \(OpenTopoData\)[^A-Z]*/)?.[0] || "absent");
await page.screenshot({ path: OUT + "geo-elevation-info.png" });

// 6. Routing still works (OSRM pedestrian priority untouched)
await page.locator('.sidebar-link[data-view="directions"]').click().catch(() => {});
await wait(1500);
const dest = page.getByPlaceholder("Choose destination");
await dest.click().catch(() => {});
await dest.fill("University Library").catch(() => {});
await dest.press("Enter").catch(() => {});
await page.waitForSelector(".route-card", { timeout: 40000 }).catch(() => {});
const routeCards = await page.locator(".route-card").count();
const routeText = await page.locator(".route-card").first().textContent().catch(() => "");
log("OSRM route computed in Directions", routeCards > 0, `${routeCards} route(s): ${(routeText || "").trim().slice(0, 80)}`);

// 7. Offline/error handling: block Photon + elevation, app must degrade gracefully
await page.route("**photon.komoot.io**", (route) => route.abort()).catch(() => {});
await page.route("**api.opentopodata.org**", (route) => route.abort()).catch(() => {});
await page.route("**/api/geo/elevation**", (route) => route.abort()).catch(() => {});
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6000);
await searchInput.click().catch(() => {});
await searchInput.fill("University Library").catch(() => {});
await wait(4000);
const offlineFirst = (await page.locator(".search-result__name").first().textContent().catch(() => "")) || "";
log("campus search works with Photon blocked", /University Library/.test(offlineFirst), offlineFirst.trim());
await page.evaluate(() => { try { localStorage.removeItem("unilorin-elevation-cache-v1"); } catch { /* optional */ } }).catch(() => {});
await page.goto(`${BASE}#/place/uil-main-life-sciences-library`, { timeout: 60000 }).catch(() => {});
await wait(4500);
const titleOffline = await page.locator(".location-panel__title").textContent().catch(() => "");
await page.locator(".place-tab[data-tab='information']").click().catch(() => {});
await wait(3000);
const elevOffline = await page.locator(".place-tab-panel[data-panel='information']", { hasText: "Elevation (OpenTopoData)" }).count();
log("place panel works with elevation blocked (row omitted)", Boolean(titleOffline) && elevOffline === 0, titleOffline?.trim());
const canvasCount = await page.locator("#map canvas").count();
log("MapLibre renderer present (canvas)", canvasCount > 0, `canvases=${canvasCount}`);
log("no page errors during geo flows", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));

await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
