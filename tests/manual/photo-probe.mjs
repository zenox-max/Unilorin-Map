import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(e.message.slice(0, 140)));
page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 140)); });
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(10000);
await page.evaluate(() => { document.querySelector(".welcome-card__close")?.click(); });
async function state(label) {
  const s = await page.evaluate(() => {
    const btn = document.querySelector("#photorealToggleBtn");
    const act = [...document.querySelectorAll(".basemap-option--active")].map((b) => b.getAttribute("aria-label"));
    return { pressed: btn?.getAttribute("aria-pressed"), label: btn?.getAttribute("aria-label"), activeModes: act };
  });
  console.log(label, JSON.stringify(s));
  await page.screenshot({ path: `C:/Users/LENOVO/AppData/Local/Temp/opencode/photo-${label}.png` });
}
const click = async (sel, label) => { await page.locator(sel).first().click().catch((e) => console.log(label, "click err", e.message.slice(0, 80))); await page.waitForTimeout(3500); };
await state("00-initial");
await click("#photorealToggleBtn", "photoOn");
await state("01-photoON");
await click('.basemap-option[aria-label^="Satellite"]', "satellite");
await state("02-satellite-after-photo");
await click('.basemap-option[aria-label="Map"]', "map");
await state("03-map-after-sat");
await click('.basemap-option[aria-label="3D"]', "3d");
await state("04-3d-after-map");
await click('.basemap-option[aria-label^="Satellite"]', "satellite2");
await state("05-satellite-again");
await click('button[aria-label="Map"]', "map2");
await state("06-map");
await click("#photorealToggleBtn", "photoToggle2");
await state("07-photo-toggle-after-map");
console.log("errors:", JSON.stringify(errs.slice(0, 6), null, 1));
await browser.close();
