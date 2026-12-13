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
async function clickLabel(label) {
  const r = await page.evaluate((label) => {
    const btns = [...document.querySelectorAll(".basemap-option, .basemap-sat-menu")];
    const b = btns.find((x) => (x.getAttribute("aria-label") || "").startsWith(label) || x.id === label);
    if (!b) return "not found: " + label;
    b.click();
    return "clicked " + (b.getAttribute("aria-label") || b.id);
  }, label);
  console.log(r);
  await page.waitForTimeout(4000);
}
async function state(tag) {
  const s = await page.evaluate(() => {
    const btn = document.querySelector("#photorealToggleBtn");
    const act = [...document.querySelectorAll(".basemap-option--active")].map((b) => b.getAttribute("aria-label"));
    return { pressed: btn?.getAttribute("aria-pressed"), active: act };
  });
  console.log(tag, JSON.stringify(s));
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `C:/Users/LENOVO/AppData/Local/Temp/opencode/photo2-${tag}.png` });
}
// zoom in a bit first (wheel over map centre, away from controls)
await page.mouse.move(650, 450);
for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, -800); await page.waitForTimeout(300); }
await page.waitForTimeout(1500);
await clickLabel("Photorealistic Buildings"); // toggle (initial state on -> off)
await state("a-photo-toggled");
await clickLabel("Photorealistic Buildings"); // back on
await state("b-photo-on");
await clickLabel("Satellite");
await state("c-satellite-with-photo");
await clickLabel("Map");
await state("d-map-after-satellite");
await clickLabel("3D");
await state("e-3d-after-map");
console.log("errors:", JSON.stringify(errs.slice(0, 5)));
await browser.close();
