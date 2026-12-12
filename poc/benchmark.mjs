// Benchmark harness (Phase 4): existing MapLibre app vs isolated OpenGlobus PoC.
// Run: npm run dev (frontend on :5173) in one terminal, then: node poc/benchmark.mjs
// NOTE: headless Chromium renders WebGL via SwiftShader (CPU), so absolute FPS
// numbers are a software-rendering baseline for relative comparison only —
// re-run on real GPU hardware before drawing performance conclusions.
import { chromium } from "@playwright/test";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(HERE);
const OUT = path.join(HERE, "results");
fs.mkdirSync(OUT, { recursive: true });
const APP = "http://127.0.0.1:5173/";
// Serve the PoC + public GeoJSON same-origin (Vite sends no CORS headers for
// /public files from a file:// or cross-origin page). Allowlist: /poc/ + /public/ only.
import http from "http";
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".geojson": "application/geo+json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" };
const staticServer = http.createServer((req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    if (!urlPath.startsWith("/poc/") && !urlPath.startsWith("/public/")) { res.writeHead(404); res.end("not found"); return; }
    const filePath = path.join(REPO_ROOT, urlPath);
    if (!filePath.startsWith(REPO_ROOT)) { res.writeHead(403); res.end("forbidden"); return; }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
      res.end(data);
    });
  } catch { res.writeHead(500); res.end("error"); }
});
await new Promise((resolve) => staticServer.listen(8099, "127.0.0.1", resolve));
const POC = "http://127.0.0.1:8099/poc/openglobus/index.html";

const results = { environment: {}, existingApp: {}, openglobusPoc: {}, errors: [] };
const log = (name, ok, detail = "") => { results.errors.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };

// BENCH_GPU=1 uses the real GPU via ANGLE/D3D11 (Windows); default is SwiftShader.
const GPU_MODE = process.env.BENCH_GPU === "1";
const browser = await chromium.launch(GPU_MODE ? { args: ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"] } : {});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });

async function rendererInfo(page) {
  return page.evaluate(() => {
    try {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl2") || c.getContext("webgl");
      if (!gl) return "no webgl";
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "renderer undisclosed";
    } catch (e) { return `error: ${e.message}`; }
  }).catch(() => "n/a");
}
async function sampleFps(page, ms = 3000) {
  return page.evaluate((duration) => new Promise((resolve) => {
    let frames = 0;
    const start = performance.now();
    const loop = () => { frames++; if (performance.now() - start < duration) requestAnimationFrame(loop); else resolve(Math.round((frames * 1000) / (performance.now() - start))); };
    requestAnimationFrame(loop);
  }), ms).catch(() => null);
}
async function heapMb(page) {
  return page.evaluate(() => (performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null)).catch(() => null);
}

// ---- Existing application (MapLibre) ----
{
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("APP PAGEERROR:", e.message.slice(0, 160)));
  const t0 = Date.now();
  await page.goto(APP, { timeout: 90000 }).catch(() => {});
  await page.waitForSelector("#map canvas", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(6000);
  const timing = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    const resources = performance.getEntriesByType("resource");
    const footprints = resources.filter((r) => r.name.includes("campus_buildings") || r.name.includes("context_buildings"))
      .map((r) => ({ url: r.name.split("/").pop(), startMs: Math.round(r.startTime), durationMs: Math.round(r.duration), responseEndMs: Math.round(r.responseEnd) }));
    return {
      domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      loadEventMs: nav ? Math.round(nav.loadEventEnd) : null,
      resourceCount: resources.length,
      resourceBytesApprox: resources.reduce((s, r) => s + (r.decodedBodySize || 0), 0),
      footprintResources: footprints,
    };
  }).catch(() => ({}));
  results.existingApp.timing = timing;
  results.existingApp.wallMsToCanvasPlusSettle = Date.now() - t0;
  results.existingApp.fps2d = await sampleFps(page);
  results.existingApp.heapMb = await heapMb(page);
  results.existingApp.renderer = await rendererInfo(page);
  await page.screenshot({ path: path.join(OUT, "existing-2d.png") });
  // Pitch into the 3D campus view via the exposed MapLibre instance, then re-sample.
  await page.evaluate(() => { const m = window.__UNILORIN_MAP__; if (m) m.easeTo({ pitch: 55, zoom: 16.5, duration: 1200 }); }).catch(() => {});
  await page.waitForTimeout(2500);
  results.existingApp.fps3dPitched = await sampleFps(page);
  results.existingApp.heapMbAfter3d = await heapMb(page);
  await page.screenshot({ path: path.join(OUT, "existing-3d.png") });
  log("existing app measured", true, `2D ${results.existingApp.fps2d}fps · 3D ${results.existingApp.fps3dPitched}fps · heap ${results.existingApp.heapMb}MB · renderer ${results.existingApp.renderer}`);
  await page.close();
}

// ---- OpenGlobus PoC ----
{
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("POC PAGEERROR:", e.message.slice(0, 200)));
  page.on("console", (msg) => { if (msg.type() === "error") console.log("POC CONSOLE:", msg.text().slice(0, 200)); });
  page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("favicon")) console.log(`POC HTTP ${r.status()}: ${r.url().slice(0, 160)}`); });
  page.on("requestfailed", (r) => console.log(`POC REQFAIL: ${r.url().slice(0, 160)} ${r.failure()?.errorText || ""}`));
  await page.goto(POC, { timeout: 90000 }).catch((e) => console.log("POC goto:", e.message.slice(0, 160)));
  const ready = await page.waitForFunction(() => window.__ogStats?.ready === true || window.__ogStats?.error, null, { timeout: 90000 })
    .then(() => page.evaluate(() => window.__ogStats)).catch(() => null);
  results.openglobusPoc.stats = ready;
  log("openglobus poc data loaded", Boolean(ready?.ready), ready ? `places=${ready.places} buildings=${ready.buildings} error=${ready.error}` : "timeout");
  await page.waitForTimeout(9000);
  results.openglobusPoc.fpsCampus = await sampleFps(page);
  results.openglobusPoc.heapMb = await heapMb(page);
  results.openglobusPoc.renderer = await rendererInfo(page);
  await page.screenshot({ path: path.join(OUT, "openglobus-campus.png") });
  // Globe tour: Nigeria framing mid-flight, then settled campus view.
  await page.locator("#btn-tour").click().catch(() => {});
  await page.waitForTimeout(1800);
  await page.screenshot({ path: path.join(OUT, "openglobus-globe-tour.png") });
  await page.waitForTimeout(8000);
  results.openglobusPoc.fpsAfterTour = await sampleFps(page);
  await page.screenshot({ path: path.join(OUT, "openglobus-after-tour.png") });
  log("openglobus poc measured", true, `campus ${results.openglobusPoc.fpsCampus}fps · after tour ${results.openglobusPoc.fpsAfterTour}fps · heap ${results.openglobusPoc.heapMb}MB`);
  await page.close();
}

results.environment = { generatedAt: new Date().toISOString(), gpuMode: GPU_MODE, note: GPU_MODE ? "Headless Chromium on real GPU via ANGLE/D3D11 (see renderer fields). Still headless: no display vsync/compositor behaviour of a headed browser." : "Headless Chromium (SwiftShader CPU WebGL); treat FPS as a relative software-rendering baseline, not device performance. Re-run with BENCH_GPU=1 for GPU numbers." };
fs.writeFileSync(path.join(OUT, "benchmark.json"), JSON.stringify(results, null, 2));
await browser.close();
staticServer.close();
console.log("\nWrote", path.join(OUT, "benchmark.json"));
