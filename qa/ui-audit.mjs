/**
 * UNILORIN Maps QA audit harness.
 * - Walks every hash view at several viewports.
 * - On desktop, clicks every safe (non-destructive) visible control,
 *   recording console errors, page errors, failed requests and timing.
 * - Checks layout: horizontal overflow, clipped/offscreen interactive elements.
 * - Long-session memory check: repeated panel open/close, heap + DOM node growth.
 * Output: qa/report-ui.json
 */
import { chromium } from "@playwright/test";
import fs from "node:fs";

const BASE = process.env.QA_BASE || "http://127.0.0.1:5173/";
const OUT = "qa/report-ui.json";

const VIEWS = ["home", "search", "layers", "directions", "places", "3d", "settings", "navigation"];
const MAX_CLICKS_PER_VIEW = 60;
const VIEWPORTS = [
  { name: "desktop", width: 1366, height: 768, click: true },
  { name: "laptop", width: 1280, height: 720, click: false },
  { name: "tablet", width: 820, height: 1180, click: false },
  { name: "mobile-portrait", width: 390, height: 844, click: false },
  { name: "mobile-landscape", width: 844, height: 390, click: false },
];

const DESTRUCTIVE = /(delete|remove|clear|reset|publish|sync|save|upload|import|export|sign out|logout|stop|end |cancel|sign in|login|register|create account|submit|confirm|apply|send|share|download)/i;

const findings = [];
function note(kind, detail) {
  findings.push({ kind, ...detail, at: new Date().toISOString() });
}

function collectErrors(page, bucket) {
  page.on("console", (msg) => {
    if (msg.type() === "error") bucket.push({ source: "console", text: msg.text().slice(0, 300) });
  });
  page.on("pageerror", (err) => bucket.push({ source: "pageerror", text: String(err).slice(0, 300) }));
  page.on("requestfailed", (req) => {
    const f = req.failure();
    bucket.push({ source: "requestfailed", url: req.url().slice(0, 200), error: f ? f.errorText : "failed" });
  });
  page.on("response", (res) => {
    if (res.status() >= 400) bucket.push({ source: "http", status: res.status(), url: res.url().slice(0, 200) });
  });
}

const settle = (page, ms = 400) => page.waitForTimeout(ms);
async function restore(page, view) {
  await page.keyboard.press("Escape").catch(() => {});
  for (const sel of [".community-card__close", ".mobile-map-sheet__close", ".app-panel__close", ".settings-panel__close", ".inspector-panel__close"]) {
    const el = page.locator(sel).first();
    if (await el.isVisible().catch(() => false)) await el.click({ timeout: 1500 }).catch(() => {});
  }
  const hash = await page.evaluate(() => location.hash).catch(() => "");
  if (!hash.startsWith(`#/${view}`)) {
    await page.goto(`${BASE}#/${view}`, { waitUntil: "load" }).catch(() => {});
    await settle(page, 600);
  }
}

async function auditViewport(browser, vp) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  let page = await context.newPage();
  const errors = [];
  collectErrors(page, errors);
  const result = { viewport: vp.name, views: {}, layoutIssues: [], controlsClicked: 0, controlFailures: [] };

  for (const view of VIEWS) {
    try {
    errors.length = 0;
    const t0 = Date.now();
    await page
      .goto(`${BASE}#/${view}`, { waitUntil: "load", timeout: 45000 })
      .catch((e) => note("navigation-timeout", { viewport: vp.name, view, error: String(e).slice(0, 200) }));
    await settle(page, 800);
    const loadMs = Date.now() - t0;

    const layout = await page.evaluate(() => {
      const de = document.documentElement;
      const overflowX = de.scrollWidth - de.clientWidth;
      const bad = [];
      document.querySelectorAll("button, a, input, select, [role=button]").forEach((el) => {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        if (r.right > de.clientWidth + 2 || r.left < -2) {
          const t = (el.innerText || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 50);
          if (t) bad.push({ label: t, left: Math.round(r.left), right: Math.round(r.right) });
        }
      });
      return { overflowX, offscreenControls: bad.slice(0, 15) };
    }).catch(() => ({ overflowX: 0, offscreenControls: [] }));
    if (layout.overflowX > 2) result.layoutIssues.push({ view, issue: "horizontal-overflow", px: layout.overflowX });
    if (layout.offscreenControls.length) result.layoutIssues.push({ view, issue: "offscreen-controls", items: layout.offscreenControls });

    const viewRec = { loadMs, errors: [...errors], controls: 0, clicked: [] };

    if (vp.click) {
      const clickedLabels = new Set();
      for (let round = 0; round < 40; round++) {
        if (result.controlsClicked >= MAX_CLICKS_PER_VIEW) break;
        const handles = await page.locator("button, [role=button], [role=tab], [role=switch]").all().catch(() => []);
        viewRec.controls = Math.max(viewRec.controls, handles.length);
        let target = null;
        let targetLabel = "";
        for (const el of handles) {
          if (!(await el.isVisible().catch(() => false))) continue;
          if (!(await el.isEnabled().catch(() => false))) continue;
          const label = await el.evaluate((n) => (n.getAttribute("aria-label") || n.innerText || n.title || "").trim().slice(0, 60)).catch(() => "");
          if (!label || DESTRUCTIVE.test(label) || clickedLabels.has(label)) continue;
          target = el;
          targetLabel = label;
          break;
        }
        if (!target) break;
        clickedLabels.add(targetLabel);
        errors.length = 0;
        const c0 = Date.now();
        const clicked = await target.click({ timeout: 2500 }).then(() => true).catch(() => false);
        const clickMs = Date.now() - c0;
        await settle(page, 200);
        if (clicked) result.controlsClicked++;
        viewRec.clicked.push({ label: targetLabel, clicked, clickMs, errors: [...errors].slice(0, 5) });
        if (errors.length) result.controlFailures.push({ view, label: targetLabel, errors: [...errors].slice(0, 5) });
        await restore(page, view);
      }
    }
    result.views[view] = viewRec;
    } catch (e) {
      note("view-crash", { viewport: vp.name, view, error: String(e).slice(0, 200) });
      try { await page.close(); } catch {}
      page = await context.newPage();
      collectErrors(page, errors);
    }
  }
  await context.close();
  return result;
}

async function memoryCheck(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  await page.goto(`${BASE}#/home`, { waitUntil: "load" });
  await settle(page, 1500);
  const measure = () =>
    page.evaluate(() => ({
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
      nodes: document.getElementsByTagName("*").length,
    }));
  const before = await measure();
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Escape").catch(() => {});
    const settings = page.locator(".settings-button, [aria-label*='settings' i]").first();
    if (await settings.isVisible().catch(() => false)) await settings.click({ timeout: 1500 }).catch(() => {});
    await page.waitForTimeout(60);
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(60);
  }
  await settle(page, 800);
  const after = await measure();
  await context.close();
  return { before, after, cycles: 40 };
}

const browser = await chromium.launch({
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-gpu-sandbox", "--no-sandbox"],
});
const report = { base: BASE, startedAt: new Date().toISOString(), viewports: [], memory: null, findings };
for (const vp of VIEWPORTS) {
  process.stdout.write(`viewport ${vp.name} ...\n`);
  report.viewports.push(await auditViewport(browser, vp));
  fs.mkdirSync("qa", { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
}
process.stdout.write("memory check ...\n");
report.memory = await memoryCheck(browser);
await browser.close();
report.finishedAt = new Date().toISOString();
fs.mkdirSync("qa", { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log("written", OUT);
