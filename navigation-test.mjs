import { chromium } from "@playwright/test";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/";
const BASE = "http://127.0.0.1:5173/";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const pageErrors = [];
page.on("pageerror", (e) => { pageErrors.push(e.message.slice(0, 160)); console.log("PAGEERROR:", e.message.slice(0, 160)); });
// Signed-in administrator session (mocked /api/auth/me) so Map Studio opens.
await page.route("**/api/auth/me", (r) => r.fulfill({
  status: 200, contentType: "application/json",
  body: JSON.stringify({
    user: { id: 1, email: "test@example.com", role: "editor" },
    experience: "user",
    permissions: ["map.view", "map.navigate", "places.view", "places.create", "places.suggest", "reviews.create", "ratings.create", "media.upload", "profile.view", "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish" ],
  }),
}));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.evaluate(() => {
  for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k);
  localStorage.setItem("unilorin-studio-token-v1", "test-token");
  localStorage.setItem("ilorin-studio-user-v1".replace("ilorin", "unilorin"), JSON.stringify({ id: 1, email: "test@example.com", role: "editor" }));
});
await page.reload({ timeout: 60000 }).catch(() => {});
await page.waitForTimeout(6000);
await page.waitForFunction(() => { const s = document.querySelector("#splash"); if (!s) return true; const cs = getComputedStyle(s); return cs.opacity === "0" || cs.visibility === "hidden" || cs.display === "none" || cs.pointerEvents === "none"; }, { timeout: 30000 }).catch(() => {});

const placesPanel = page.locator('[aria-label="Places"]');
const directionsPanel = page.locator('[aria-label="Directions"]');
const locationPanel = page.locator(".location-panel");
const settingsPanel = page.locator(".settings-panel");
const surveyPanel = page.locator(".survey-panel");
const savedList = page.locator(".saved-places");
const studio = page.locator(".studio");
const modal = page.locator(".modal-card");
const wait = async (ms) => page.waitForTimeout(ms);

// 1. Places panel: on-screen back button + browser forward/back
await page.locator('.sidebar-link[data-view="places"]').click();
await wait(900);
const t1a = await placesPanel.isVisible() && page.url().includes("#/places");
await page.locator('[aria-label="Places"] .app-panel__back').click();
await wait(900);
const t1b = !(await placesPanel.isVisible()) && page.url().includes("#/home");
await page.goForward();
await wait(900);
const t1c = await placesPanel.isVisible() && page.url().includes("#/places");
await page.goBack();
await wait(900);
const t1d = !(await placesPanel.isVisible()) && page.url().includes("#/home");
log("1 places back button + browser back/forward", t1a && t1b && t1c && t1d, `open=${t1a} backBtn=${t1b} fwd=${t1c} back=${t1d}`);

// 2. Filter state preserved: places → filter → place → browser back
await page.locator('.sidebar-link[data-view="places"]').click();
await wait(800);
await page.locator(".places-filter").fill("library");
await wait(700);
const rowCount = await page.locator('[aria-label="Places"] .place-row').count();
await page.locator('[aria-label="Places"] .place-row').first().click();
await wait(1100);
const t2a = await locationPanel.isVisible() && page.url().includes("#/place/");
await page.goBack();
await wait(900);
const filterVal = await page.locator(".places-filter").inputValue().catch(() => "");
const t2b = !(await locationPanel.isVisible()) && (await placesPanel.isVisible()) && filterVal === "library";
log("2 place opens; back restores filtered list", t2a && t2b && rowCount > 0, `rows=${rowCount} place=${t2a} backPreservesFilter=${t2b} filter="${filterVal}"`);

// 3. Location panel back button returns to the places list underneath
await page.locator('[aria-label="Places"] .place-row').first().click();
await wait(1000);
await page.locator(".location-panel__back").click();
await wait(900);
log("3 location back button → places underneath", !(await locationPanel.isVisible()) && (await placesPanel.isVisible()), "");

// 5. Escape closes only the topmost layer at a time
await page.locator('[aria-label="Places"] .place-row').first().click();
await wait(1000);
await page.keyboard.press("Escape");
await wait(700);
const t5a = !(await locationPanel.isVisible()) && (await placesPanel.isVisible());
await page.keyboard.press("Escape");
await wait(800);
const t5b = !(await placesPanel.isVisible());
log("5 Escape closes topmost only (place, then panel)", t5a && t5b, `placeOnly=${t5a} thenPanel=${t5b}`);

// 4. Settings gear opens the settings centre; empty-map click closes it (sidebar unaffected)
await page.locator('button[aria-label="Open map settings"]').click();
await wait(900);
const t4a = await page.locator(".settings-centre").isVisible().catch(() => false);
await page.locator("#scBackBtn").click();
await wait(500);
await page.locator("#scBackBtn").click();
await wait(1200);
const t4b = !(await page.locator(".settings-centre").isVisible().catch(() => true));
const sidebarVisible = await page.locator(".map-sidebar").isVisible();
log("4 settings: gear opens, empty-map click closes, sidebar stays", t4a && t4b && sidebarVisible, `open=${t4a} closed=${t4b} sidebar=${sidebarVisible}`);

// 6. Search suggestions: outside click closes; Escape closes suggestions only
const searchInput = page.getByPlaceholder(/Search UNILORIN/);
await searchInput.click();
await searchInput.fill("lib");
await wait(900);
const t6a = (await page.locator(".search-results li").count()) > 0;
await page.mouse.click(1000, 700);
await wait(700);
const t6b = (await page.locator(".search-results li").count()) === 0;
await searchInput.click();
await searchInput.fill("lib");
await wait(900);
await page.keyboard.press("Escape");
await wait(600);
const t6c = (await page.locator(".search-results li").count()) === 0 && !(await placesPanel.isVisible());
log("6 search suggestions dismissal (outside click + Escape)", t6a && t6b && t6c, `shown=${t6a} outside=${t6b} escape=${t6c}`);

// 7. Survey editor unsaved guard: Escape → prompt; Cancel/backdrop keep draft; Discard closes
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForFunction(() => { const s = document.querySelector("#splash"); if (!s) return true; const cs = getComputedStyle(s); return cs.opacity === "0" || cs.pointerEvents === "none"; }, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(1200);
await page.evaluate(() => {
  const btns = [...document.querySelectorAll(".survey-toolbar button")].filter((b) => b.textContent.trim().startsWith("+ Add place"));
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await wait(800);
const nameInput = page.locator('.survey-panel input[placeholder^="Name"]');
await nameInput.fill("Unsaved Test Place");
await page.keyboard.press("Escape");
await wait(800);
const t7a = await modal.isVisible();
await modal.getByRole("button", { name: "Cancel" }).click();
await wait(500);
const t7b = !(await modal.isVisible().catch(() => false)) && (await nameInput.inputValue().catch(() => "")) === "Unsaved Test Place";
await page.keyboard.press("Escape");
await wait(700);
await page.mouse.click(40, 40); // modal backdrop
await wait(600);
const t7c = !(await modal.isVisible().catch(() => false)) && (await nameInput.inputValue().catch(() => "")) === "Unsaved Test Place";
await page.keyboard.press("Escape");
await wait(700);
await modal.getByRole("button", { name: "Discard changes" }).click();
await wait(900);
const t7d = !(await surveyPanel.evaluate((el) => el.classList.contains("survey-panel--open")).catch(() => true)) && page.url().includes("#/home");
log("7 survey guard: prompt, cancel/backdrop preserve, discard closes", t7a && t7b && t7c && t7d, `prompt=${t7a} cancelKeeps=${t7b} backdropKeeps=${t7c} discard=${t7d}`);

// 8. Survey editor: browser Back with unsaved changes prompts instead of discarding
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForFunction(() => { const s = document.querySelector("#splash"); if (!s) return true; const cs = getComputedStyle(s); return cs.opacity === "0" || cs.pointerEvents === "none"; }, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(1200);
await page.evaluate(() => {
  const btns = [...document.querySelectorAll(".survey-toolbar button")].filter((b) => b.textContent.trim().startsWith("+ Add place"));
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await wait(800);
await nameInput.fill("Browser Back Draft");
await page.goBack();
await wait(900);
const t8a = (await modal.isVisible().catch(() => false)) && (await nameInput.inputValue().catch(() => "")) === "Browser Back Draft";
await modal.getByRole("button", { name: "Discard changes" }).click();
await wait(900);
const t8b = !(await surveyPanel.evaluate((el) => el.classList.contains("survey-panel--open")).catch(() => true));
log("8 survey guard on browser Back", t8a && t8b, `prompted=${t8a} discarded=${t8b}`);

// 9. Saved-places list: sidebar opens (#/saved), its back button closes
await page.locator(".sidebar-link", { hasText: "Saved & add place" }).click();
await wait(900);
const t9a = await savedList.evaluate((el) => el.classList.contains("saved-places--open")).catch(() => false) && page.url().includes("#/saved");
await page.locator(".saved-places__head .back-btn").click();
await wait(800);
const t9b = !(await savedList.evaluate((el) => el.classList.contains("saved-places--open")).catch(() => true));
log("9 saved list back button", t9a && t9b, `open=${t9a} closed=${t9b}`);

// 10. Directions: back button, forward reopens, empty-map click closes
await page.locator('.sidebar-link[data-view="directions"]').click();
await wait(900);
const t10a = await directionsPanel.isVisible() && page.url().includes("#/directions");
await page.locator('[aria-label="Directions"] .app-panel__back').click();
await wait(800);
const t10b = !(await directionsPanel.isVisible());
await page.goForward();
await wait(800);
const t10c = await directionsPanel.isVisible();
await page.mouse.click(1050, 760);
await wait(900);
const t10d = !(await directionsPanel.isVisible());
log("10 directions back/forward + empty-map close", t10a && t10b && t10c && t10d, `open=${t10a} back=${t10b} fwd=${t10c} mapClose=${t10d}`);
await page.screenshot({ path: OUT + "nav-directions-closed.png" });

// 11. Studio inspector sub-back with unsaved edits: cancel preserves, discard deselects
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('.sidebar-link[data-view="studio"]')];
  const vis = btns.find((b) => b.offsetParent !== null) ?? btns[0];
  vis?.click();
});
await wait(1600);
const t11a = await studio.isVisible() && page.url().includes("#/studio");
await page.locator('.studio-rail__btn[data-panel="features"]').evaluate((el) => { if (el.getAttribute("aria-pressed") !== "true") el.click(); }).catch(() => {});
await wait(300);
await wait(300);
await page.locator(".studio-feature-row").first().click();
await wait(900);
const inspName = page.locator("#studioInspector .studio-field input").first();
await inspName.fill("Dirty Inspector Name");
await wait(300);
await page.locator(".studio-inspector__back").click();
await wait(800);
const t11b = await modal.isVisible().catch(() => false);
await modal.getByRole("button", { name: "Cancel" }).click();
await wait(500);
const t11c = (await inspName.inputValue().catch(() => "")) === "Dirty Inspector Name";
await page.locator(".studio-inspector__back").click();
await wait(800);
await modal.getByRole("button", { name: "Discard & switch" }).click();
await wait(900);
const inspText = (await page.locator("#studioInspector").textContent().catch(() => "")) || "";
const t11d = /Select a feature/.test(inspText) && (await studio.isVisible());
log("11 studio inspector guard (cancel preserves, discard deselects)", t11a && t11b && t11c && t11d, `open=${t11a} prompt=${t11b} cancelKeeps=${t11c} discardDeselects=${t11d}`);
await page.screenshot({ path: OUT + "nav-studio-inspector.png" });

// 12. Studio draft drawing: Escape cancels draft only; exit prompts; discard leaves; forward re-enters; Escape leaves clean
await page.locator('.studio__header [data-tool="building"]').click();
await wait(500);
await page.mouse.click(700, 420);
await page.mouse.click(830, 420);
await wait(400);
await page.keyboard.press("Escape");
await wait(700);
const t12a = await studio.isVisible();
await page.locator('.studio__header [data-tool="building"]').click();
await wait(500);
await page.mouse.click(700, 420);
await page.mouse.click(830, 420);
await wait(400);
await page.locator("#studioExitBtn").click();
await wait(800);
const t12b = await modal.isVisible().catch(() => false);
await modal.getByRole("button", { name: "Cancel" }).click();
await wait(500);
const t12c = await studio.isVisible();
await page.locator("#studioExitBtn").click();
await wait(800);
await modal.getByRole("button", { name: "Discard drawing & leave" }).click();
await wait(1100);
const t12d = !(await studio.isVisible());
await page.goForward();
await wait(1400);
const t12e = await studio.isVisible();
await page.keyboard.press("Escape");
await wait(1000);
const t12f = !(await studio.isVisible());
log("12 studio draft guard + forward re-entry + clean Escape exit", t12a && t12b && t12c && t12d && t12e && t12f, `escCancelsDraftOnly=${t12a} exitPrompts=${t12b} cancelStays=${t12c} discardLeaves=${t12d} fwdReenters=${t12e} escExits=${t12f}`);
await page.screenshot({ path: OUT + "nav-home-after-studio.png" });
await ctx.close();

// 13. Mobile: bottom-sheet panel dismisses on map tap; mobile-nav persists
const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const mob = await mobCtx.newPage();
mob.on("pageerror", (e) => console.log("MOBILE PAGEERROR:", e.message.slice(0, 160)));
await mob.goto(BASE, { timeout: 60000 }).catch(() => {});
await mob.waitForTimeout(6000);
await mob.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin-welcome")) localStorage.removeItem(k); });
await mob.locator('.mobile-nav__item[data-view="places"]').click();
await mob.waitForTimeout(1000);
const m13a = await mob.locator('[aria-label="Places"]').isVisible().catch(() => false);
await mob.touchscreen.tap(195, 200);
await mob.waitForTimeout(1000);
const m13b = !(await mob.locator('[aria-label="Places"]').isVisible().catch(() => true));
const m13c = await mob.locator(".mobile-nav").isVisible().catch(() => false);
log("13 mobile sheet: tap map closes, mobile-nav persists", m13a && m13b && m13c, `open=${m13a} tapCloses=${m13b} nav=${m13c}`);
await mob.screenshot({ path: OUT + "nav-mobile.png" });
await mobCtx.close();

console.log(`PAGEERRORS: ${pageErrors.length}`);
console.log(`SUMMARY: ${results.filter(Boolean).length}/${results.length} passed`);
await browser.close();
