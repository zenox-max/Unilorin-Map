import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/live3d-";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 160)));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(5000);
// Wait for the Three.js building layer to sync (idle-deferred on first load)
const ready = await page.waitForFunction(() => {
  const d = window.__UNILORIN_BUILDING_DEBUG__;
  return d && d.groups > 0;
}, { timeout: 40000 }).then(() => true).catch(() => false);
console.log("building layer ready:", ready);
const info = await page.evaluate(() => {
  const map = window.__UNILORIN_MAP__;
  return {
    debug: window.__UNILORIN_BUILDING_DEBUG__ ?? null,
    hasLayer: map ? !!map.getLayer("studio-building-models") : false,
    layerVis: map && map.getLayer("studio-building-models") ? map.getLayoutProperty("studio-building-models", "visibility") : null,
    places3dVis: map && map.getLayer("places-3d") ? map.getLayoutProperty("places-3d", "visibility") : null,
    zoom: map?.getZoom(), pitch: map?.getPitch(),
  };
});
console.log("INFO", JSON.stringify(info));

async function shot(name, placeName, zoom = 17, pitch = 55, bearing = 0) {
  await page.evaluate(async ([placeName, zoom, pitch, bearing]) => {
    const data = await (await fetch("/places.geojson")).json();
    const f = data.features.find((x) => x.properties.common_name === placeName);
    const c = [f.properties.centroid_lng, f.properties.centroid_lat];
    const map = window.__UNILORIN_MAP__;
    map.jumpTo({ center: c, zoom, pitch, bearing });
  }, [placeName, zoom, pitch, bearing]);
  await page.waitForTimeout(3500);
  await page.screenshot({ path: OUT + name + ".png" });
  console.log("shot", name, placeName);
}

await shot("faculty-of-arts", "Faculty of Arts");
await shot("faculty-of-arts-rot", "Faculty of Arts", 17, 55, 140);
await shot("university-library", "University Library");
await shot("block-7", "Block 7");
await shot("sub", "SUB");
await shot("lake-dam", "Unilorin Lake", 14.5, 50, 0);
await browser.close();
console.log("done");
