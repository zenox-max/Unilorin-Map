import { chromium } from "@playwright/test";
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 140)));
await page.goto("http://127.0.0.1:5173/", { timeout: 60000 }).catch(() => {});
await page.waitForFunction(() => !!window.__UNILORIN_MAP__, { timeout: 60000 }).catch(() => console.log("map not found"));
await page.waitForTimeout(8000);
async function clickPlace(name, lng, lat) {
  await page.evaluate(([lng, lat]) => { window.__UNILORIN_MAP__.jumpTo({ center: [lng, lat], zoom: 18.5, pitch: 50, bearing: 0 }); }, [lng, lat]);
  await page.waitForTimeout(2500);
  const px = await page.evaluate(([lng, lat]) => { const p = window.__UNILORIN_MAP__.project([lng, lat]); return { x: p.x, y: p.y }; }, [lng, lat]);
  // click slightly toward label (polygon label sits at centroid) — click exact centroid first, then label offset
  await page.mouse.click(px.x, px.y + 14);
  await page.waitForTimeout(1800);
  const title = await page.locator(".location-panel__title").textContent().catch(() => "");
  console.log(name, "-> panel:", (title || "").trim());
  return (title || "").trim();
}
await page.evaluate(() => { window.__UNILORIN_MAP__.jumpTo({ center: [4.67917, 8.4844], zoom: 18, pitch: 50, bearing: 0 }); });
await page.waitForTimeout(3000);
await page.screenshot({ path: "C:/Users/LENOVO/AppData/Local/Temp/opencode/nelt-cluster.png" });
const t1 = await clickPlace("NELT1", 4.679145, 8.4841379);
const t2 = await clickPlace("NELT2", 4.6791892, 8.4846102);
const t3 = await clickPlace("SeatOut", 4.669164, 8.482828);
await page.evaluate(() => { window.__UNILORIN_MAP__.jumpTo({ center: [4.669164, 8.482828], zoom: 18.5, pitch: 50, bearing: 0 }); });
await page.waitForTimeout(2500);
await page.screenshot({ path: "C:/Users/LENOVO/AppData/Local/Temp/opencode/seatout-3d.png" });
console.log("RESULTS:", JSON.stringify({ t1, t2, t3 }));
console.log(t1.includes("NELT 1") && t2.includes("NELT 2") && t3.includes("Seat Out") ? "ALL PASS" : "CHECK FAILED");
await browser.close();
