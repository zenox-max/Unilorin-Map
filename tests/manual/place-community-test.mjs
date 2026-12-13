// E2E: shared place header, tabs, ratings/reviews, media upload + moderation,
// suggested corrections, Add-a-Place wizard → approve → publish, persistence.
// Run: node place-community-test.mjs   (needs `npm run dev` on :5173 and API on :8787)
import { chromium } from "@playwright/test";
import fs from "fs";

const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/";
const BASE = "http://127.0.0.1:5173/";
const API = "http://localhost:8787";
const LIB = "uil-main-university-library";
const suffix = Math.random().toString(36).slice(2, 8);
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };

async function apiJson(path, opts = {}) {
  const res = await fetch(`${API}${path}`, opts);
  return { status: res.status, data: await res.json().catch(() => null) };
}
const adminLogin = await apiJson("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: process.env.STUDIO_ADMIN_EMAIL || "admin@unilorin.local", password: process.env.STUDIO_ADMIN_PASSWORD || "admin1234" }) });
const admin = adminLogin.data;
const reg = await apiJson("/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `e2e-${suffix}@example.com`, password: "testpassword123", name: "E2E Contributor" }) });
const contributor = reg.data;
log("setup accounts", Boolean(admin?.token) && Boolean(contributor?.token));

const placesData = await (await fetch(`${BASE}places.geojson`)).json().catch(() => null);
const byCat = (cat) => placesData?.features?.find((f) => f.properties.category === cat)?.properties?.id;

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 200)));
const wait = (ms) => page.waitForTimeout(ms);
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await wait(6000);
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("unilorin")) localStorage.removeItem(k); });
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(6000);

async function signInAs(user) {
  await page.evaluate((u) => {
    localStorage.setItem("unilorin-studio-token-v1", u.token);
    localStorage.setItem("unilorin-studio-user-v1", JSON.stringify(u.user));
  }, user);
  await page.reload({ timeout: 60000 }).catch(() => {});
  await wait(4500);
}
async function openPlace(id) {
  await page.goto(`${BASE}#/place/${id}`, { timeout: 60000 }).catch(() => {});
  await page.waitForSelector(".location-panel__title", { timeout: 20000 }).catch(() => {});
  await wait(2500);
}
async function headerGap() {
  return page.evaluate(() => {
    const tile = document.querySelector(".location-panel__hero-initials")?.getBoundingClientRect();
    const cat = document.querySelector(".location-panel__hero-category")?.getBoundingClientRect();
    if (!tile || !cat) return null;
    return { gap: cat.left - tile.right, tileRight: tile.right, catLeft: cat.left, tileTop: tile.top, tileBottom: tile.bottom, catTop: cat.top, catBottom: cat.bottom, scrollW: document.documentElement.scrollWidth, winW: window.innerWidth };
  });
}

// 1. Shared header spacing across categories (University Library + hostel + lecture hall)
for (const [label, id] of [["library", LIB], ["hostel", byCat("hostel")], ["lecture_hall", byCat("lecture_hall")]]) {
  if (!id) { log(`header spacing ${label}`, false, "place id not found"); continue; }
  await openPlace(id);
  const g = await headerGap();
  const ok = g && g.gap >= 8 && g.catBottom > g.tileTop && g.catTop < g.tileBottom;
  log(`shared header spacing (${label})`, Boolean(ok), g ? `gap=${Math.round(g.gap)}px` : "no geometry");
}
await openPlace(LIB);
await page.screenshot({ path: OUT + "community-header-library.png" });

// 2. Responsive header (small screen)
await page.setViewportSize({ width: 390, height: 844 });
await wait(1200);
const gMobile = await headerGap();
log("header responsive no overlap (390px)", Boolean(gMobile && gMobile.gap >= 4 && gMobile.scrollW <= gMobile.winW + 1), gMobile ? `gap=${Math.round(gMobile.gap)} scrollW=${gMobile.scrollW}` : "none");
await page.screenshot({ path: OUT + "community-header-mobile.png" });
await page.setViewportSize({ width: 1440, height: 900 });
await wait(1200);

// 3. Tabs exist and switch
const tabLabels = await page.locator(".place-tab").allTextContents();
log("place profile tabs present", ["Overview", "Photos", "Videos", "Reviews", "Information"].every((t) => tabLabels.includes(t)), tabLabels.join(","));
for (const tab of ["Photos", "Videos", "Reviews", "Information"]) {
  await page.locator(`.place-tab[data-tab="${tab.toLowerCase()}"]`).click().catch(() => {});
  await wait(700);
  const visible = await page.locator(`.place-tab-panel[data-panel="${tab.toLowerCase()}"]:visible`).count();
  log(`tab panel opens: ${tab}`, visible === 1);
}
await page.locator(`.place-tab[data-tab="overview"]`).click(); await wait(500);

// 4. Anonymous rating prompts sign-in (no fake posting)
await page.locator('.place-rating-picker button[aria-label="Rate 5 stars"]').click().catch(() => {});
await wait(1000);
const signinVisible = await page.locator(".community-card__title", { hasText: "Sign in to contribute" }).count();
log("anonymous rating prompts sign-in", signinVisible === 1);
await page.locator(".community-overlay .community-card__close").first().click().catch(() => {});
await wait(600);
await signInAs(contributor);
await openPlace(LIB);

// 5. Star rating submit + update
await page.locator('.place-rating-picker button[aria-label="Rate 5 stars"]').click().catch(() => {});
await page.waitForFunction(() => /Based on \d+ review/.test(document.querySelector(".place-rating-summary")?.textContent || ""), null, { timeout: 15000 }).catch(() => {});
await wait(800);
let summary = await page.locator(".place-rating-summary").textContent().catch(() => "");
log("rating submitted in UI", /Based on \d+ review/.test(summary || ""), summary?.trim());
await page.locator('.place-rating-picker button[aria-label="Rate 4 stars"]').click().catch(() => {});
await wait(1800);
const active4 = await page.locator('.place-rating-picker button[aria-label="Rate 4 stars"].place-star-btn--active').count();
summary = await page.locator(".place-rating-summary").textContent().catch(() => "");
log("rating updated to 4 (single active rating)", active4 === 1, summary?.trim());

// 6. Review: write → awaiting moderation (author view)
await page.locator(`.place-tab[data-tab="reviews"]`).click(); await wait(600);
const reviewBody = `Helpful staff and quiet reading rooms. E2E test ${suffix}`;
await page.locator(".review-form .star-input__btn").nth(4).click().catch(() => {});
await page.locator(".review-form textarea").fill(reviewBody).catch(() => {});
await page.locator(".review-form button", { hasText: "Submit review" }).click().catch(() => {});
await wait(2500);
const pendingVisible = await page.locator(".place-tab-panel[data-panel='reviews']", { hasText: "Awaiting moderation" }).count();
log("review submitted, shown as awaiting moderation to author", pendingVisible >= 1);

// 7. Photo contribution via Contribute menu
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const photoCaption = `E2E library photo ${suffix}`;
await page.locator(`.place-tab[data-tab="overview"]`).click(); await wait(500);
await page.locator(".location-panel__actions button", { hasText: "Contribute" }).click().catch(() => {});
await wait(800);
await page.locator(".modal-card button", { hasText: "Add photos" }).click().catch(() => {});
await wait(1000);
await page.locator(".community-overlay input[type='file']").setInputFiles({ name: "library-test.png", mimeType: "image/png", buffer: png }).catch((e) => console.log("setInputFiles photo:", e.message.slice(0, 120)));
await wait(1500);
await page.locator(".pending-media-card input[aria-label='Caption']").first().fill(photoCaption).catch(() => {});
await page.locator(".pending-media-card input[type='radio']").first().check().catch(() => {});
await page.locator(".community-card__body > button", { hasText: "Submit for moderation" }).click().catch(() => {});
await wait(3500);
await page.locator(`.place-tab[data-tab="photos"]`).click(); await wait(1200);
const photoPending = await page.locator(`.place-tab-panel[data-panel='photos']`, { hasText: photoCaption }).count();
log("photo submitted via Contribute (visible to author as pending)", photoPending >= 1);

// 8. Video contribution (real WebM recorded in-browser, poster generated client-side)
const webmB64 = await page.evaluate(async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 320; canvas.height = 240;
  const ctx2 = canvas.getContext("2d");
  const stream = canvas.captureStream(10);
  const rec = new MediaRecorder(stream, { mimeType: "video/webm" });
  const chunks = [];
  rec.ondataavailable = (e) => chunks.push(e.data);
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start();
  const t0 = Date.now();
  await new Promise((resolve) => {
    const draw = () => { ctx2.fillStyle = "#3366aa"; ctx2.fillRect(0, 0, 320, 240); ctx2.fillStyle = "#fff"; ctx2.font = "24px sans-serif"; ctx2.fillText("UNILORIN", 90, 120); if (Date.now() - t0 < 700) requestAnimationFrame(draw); else resolve(undefined); };
    draw();
  });
  rec.stop();
  await done;
  const blob = new Blob(chunks, { type: "video/webm" });
  return await new Promise((resolve) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result).split(",")[1]); fr.readAsDataURL(blob); });
}).catch(() => null);
if (webmB64) {
  const webmPath = OUT + `e2e-clip-${suffix}.webm`;
  fs.writeFileSync(webmPath, Buffer.from(webmB64, "base64"));
  await page.locator(`.place-tab[data-tab="overview"]`).click(); await wait(400);
  await page.locator(".location-panel__actions button", { hasText: "Contribute" }).click().catch(() => {});
  await wait(700);
  await page.locator(".modal-card button", { hasText: "Add videos" }).click().catch(() => {});
  await wait(900);
  await page.locator(".community-overlay input[type='file']").setInputFiles(webmPath).catch((e) => console.log("setInputFiles video:", e.message.slice(0, 120)));
  await wait(2500);
  await page.locator(".pending-media-card input[aria-label='Caption']").first().fill(`E2E library video ${suffix}`).catch(() => {});
  await page.locator(".community-card__body > button", { hasText: "Submit for moderation" }).click().catch(() => {});
  await wait(4000);
  await page.locator(`.place-tab[data-tab="videos"]`).click(); await wait(1200);
  const videoPending = await page.locator(`.place-tab-panel[data-panel='videos']`, { hasText: `E2E library video ${suffix}` }).count();
  log("video submitted via Contribute (pending for author)", videoPending >= 1);
} else {
  log("video submitted via Contribute (pending for author)", false, "browser could not record a test clip");
}

// 9. Suggested correction via Information tab
await page.locator(`.place-tab[data-tab="information"]`).click(); await wait(700);
await page.locator("button", { hasText: "Suggest a correction" }).click().catch(() => {});
await wait(900);
const sugHours = `Mon–Fri 08:00–18:00 (E2E ${suffix})`;
const hoursInput = page.locator(".community-overlay .wizard-field input").nth(1);
await hoursInput.fill(sugHours).catch(() => {});
await page.locator(".community-overlay textarea[aria-label='Reason for correction']").fill(`Opening hours verified on site. E2E ${suffix}`).catch(() => {});
await page.locator(".community-overlay button", { hasText: "Submit suggestion" }).click().catch(() => {});
await wait(2200);
const toastText = await page.locator(".toast").textContent().catch(() => "");
log("suggested correction submitted for review", /Suggestion submitted/.test(toastText || ""), toastText?.trim());

// 10. Moderation queue as administrator: approve review + photo + video? + suggestion
await signInAs(admin);
await page.locator('.sidebar-link[data-view="places"]').click().catch(() => {});
await wait(1500);
await page.locator("button", { hasText: "Moderation queue" }).click().catch(() => {});
await wait(2500);
const queueText = await page.locator(".community-card__body").textContent().catch(() => "");
log("moderation queue lists pending items", /Reviews awaiting|Media awaiting/.test(queueText || ""));
async function approveInQueue(cardText, buttonText) {
  const card = page.locator(".moderation-card", { hasText: cardText }).first();
  await card.locator("button", { hasText: buttonText }).click().catch(() => {});
  await wait(2200);
}
await approveInQueue(reviewBody, "Approve");
await approveInQueue(photoCaption, "Approve");
await approveInQueue(sugHours, "Approve & apply");
await page.keyboard.press("Escape").catch(() => {});
await wait(800);
await page.locator(".community-overlay .community-card__close").first().click().catch(() => {});
await wait(600);
await page.screenshot({ path: OUT + "community-moderation.png" });

// 11. Verify published content on the place + persistence after refresh
await openPlace(LIB);
await page.locator(`.place-tab[data-tab="photos"]`).click(); await wait(1500);
const photoPublic = await page.locator(`.place-tab-panel[data-panel='photos']`, { hasText: photoCaption }).count();
const photoPendingChip = await page.locator(`.place-tab-panel[data-panel='photos']`, { hasText: "Awaiting moderation" }).count();
log("approved photo appears in gallery", photoPublic >= 1 && photoPendingChip === 0);
await page.locator(`.place-tab[data-tab="reviews"]`).click(); await wait(1200);
const reviewPublic = await page.locator(`.place-tab-panel[data-panel='reviews']`, { hasText: reviewBody }).count();
log("approved review appears publicly", reviewPublic >= 1);
await page.locator(`.place-tab[data-tab="information"]`).click(); await wait(900);
const infoText = await page.locator(`.place-tab-panel[data-panel='information']`).textContent().catch(() => "");
log("approved suggested edit applied to Information", (infoText || "").includes(sugHours));
await page.reload({ timeout: 60000 }).catch(() => {});
await wait(5000);
await openPlace(LIB);
await page.locator(`.place-tab[data-tab="photos"]`).click(); await wait(1200);
const photoAfterRefresh = await page.locator(`.place-tab-panel[data-panel='photos']`, { hasText: photoCaption }).count();
log("media persists after refresh", photoAfterRefresh >= 1);

// 12. Add a Place wizard (as contributor): create → submit → approve → publish
await signInAs(contributor);
await page.locator('.sidebar-link[data-view="places"]').click().catch(() => {});
await wait(1500);
const addPlaceBtn = page.locator("button", { hasText: "Add a Place" }).first();
await addPlaceBtn.scrollIntoViewIfNeeded().catch(() => {});
await addPlaceBtn.click().catch(() => {});
await wait(1500);
const wizardVisible = await page.locator(".wizard-card").count();
log("Add a Place wizard opens", wizardVisible === 1);
const newName = `E2E Community Place ${suffix}`;
await page.locator(".wizard-card input[aria-label='Place name *']").fill(newName).catch(() => {});
await page.locator(".wizard-card select[aria-label='Place category']").selectOption("library").catch(() => {});
await page.locator(".wizard-card textarea[aria-label='Short description']").fill("A place created by the E2E test.").catch(() => {});
await page.locator(".wizard-card .wizard-footer button", { hasText: "Next" }).click().catch(() => {});
await wait(800);
await page.locator(".wizard-card button", { hasText: "Pick on map" }).click().catch(() => {});
await wait(500);
await page.mouse.click(1050, 420).catch(() => {});
await wait(1500);
const pointText = await page.locator(".wizard-card .survey-spot").textContent().catch(() => "");
log("wizard map picking sets location", /Location:/.test(pointText || ""), pointText?.trim());
await page.locator(".wizard-card .wizard-footer button", { hasText: "Next" }).click().catch(() => {});
await wait(800);
await page.locator(".wizard-card input[type='file']").setInputFiles({ name: "new-place.png", mimeType: "image/png", buffer: png }).catch((e) => console.log("wizard setInputFiles:", e.message.slice(0, 120)));
await wait(1500);
await page.locator(".wizard-card .pending-media-card input[type='radio']").first().check().catch(() => {});
await page.locator(".wizard-card .wizard-footer button", { hasText: "Next" }).click().catch(() => {});
await wait(1000);
const previewText = await page.locator(".wizard-card").textContent().catch(() => "");
log("wizard preview shows submission", (previewText || "").includes(newName) && /Preview & submit/.test(previewText || ""));
await page.locator(".wizard-card .wizard-footer button", { hasText: "Submit for moderation" }).click().catch(() => {});
await wait(4500);
const subToast = await page.locator(".toast").textContent().catch(() => "");
log("wizard submission enters moderation", /submitted for moderation/.test(subToast || ""), subToast?.trim());
await page.screenshot({ path: OUT + "community-wizard-submitted.png" });

// Approve + publish via moderation UI as admin
await signInAs(admin);
await page.locator('.sidebar-link[data-view="places"]').click().catch(() => {});
await wait(1500);
await page.locator("button", { hasText: "Moderation queue" }).click().catch(() => {});
await wait(2500);
await approveInQueue(newName, "Approve");
await approveInQueue(newName, "Publish");
await page.locator(".community-overlay .community-card__close").first().click().catch(() => {});
await wait(600);
// Find its feature id via public feed, then open it
const feed = await apiJson("/api/public/features");
const created = (feed.data?.features || []).find((f) => (f.properties?.name || f.properties?.common_name) === newName);
log("published wizard place on public feed + in search data", Boolean(created), created?.id || "missing");
if (created) {
  await openPlace(created.id);
  const title = await page.locator(".location-panel__title").textContent().catch(() => "");
  log("published place opens on map panel", (title || "").includes(newName), title?.trim());
  // Archive the test place afterwards via API (cleanup)
  const subs = await apiJson("/api/place-submissions?mine=0", { headers: { Authorization: `Bearer ${admin.token}` } }).catch(() => ({ data: null }));
  const mine = await apiJson("/api/places/contributions/me", { headers: { Authorization: `Bearer ${contributor.token}` } });
  const mineSub = (mine.data?.submissions || []).find((s) => s.name === newName);
  if (mineSub?.id) {
    await apiJson(`/api/place-submissions/${mineSub.id}/moderate`, { method: "POST", headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ action: "archive" }) });
  }
  void subs;
}

// 13. Delete own review (contributor)
await signInAs(contributor);
await openPlace(LIB);
await page.locator(`.place-tab[data-tab="reviews"]`).click(); await wait(1500);
const myCard = page.locator(".review-card", { hasText: reviewBody }).first();
await myCard.locator("button", { hasText: "Delete" }).click().catch(() => {});
await wait(1000);
await page.locator(".modal-card button", { hasText: "Delete review" }).click().catch(() => {});
await wait(2500);
const reviewGone = await page.locator(`.place-tab-panel[data-panel='reviews']`, { hasText: reviewBody }).count();
log("own review deleted and gone from list", reviewGone === 0);

await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
