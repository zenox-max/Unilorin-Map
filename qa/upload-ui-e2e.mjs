/**
 * Community media upload UI end-to-end (isolated backend + Vite dev server):
 * sign-in gate, file picker validation, pending cards (caption, cover radio,
 * move up, remove), failed-upload recovery and retry, image upload with
 * in-browser compression, video upload (real WebM recorded in the browser when
 * supported, magic-byte fixture otherwise), moderation approval, content and
 * thumbnail MIME types, cover switching, and cleanup.
 *
 * Destructive: creates a published QA place and uploads/deletes media.
 * Only run against an isolated backend/database.
 *   QA_BASE=http://127.0.0.1:5174/ QA_API=http://127.0.0.1:8789 QA_ALLOW_SHARED_DB=1 QA_ADMIN_PASSWORD=... node qa/upload-ui-e2e.mjs
 */
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const APP = (process.env.QA_BASE || "http://127.0.0.1:5174/").replace(/\/?$/, "/");
const API = (process.env.QA_API || "http://127.0.0.1:8789").replace(/\/$/, "");
if (process.env.QA_ALLOW_SHARED_DB !== "1") {
  console.error("Refusing to run: set QA_ALLOW_SHARED_DB=1 only when the backend under test uses an isolated test database.");
  process.exit(2);
}
const ADMIN_EMAIL = "admin@unilorin.local";
const ADMIN_PASSWORD = process.env.QA_ADMIN_PASSWORD || "";
const here = dirname(fileURLToPath(import.meta.url));
const PIXEL = readFileSync(join(here, "fixtures", "pixel.png"));
const STAMP = Date.now();
const PLACE_ID = `qa-upload-place-${STAMP}`;
const PLACE_NAME = `QA Upload Place ${STAMP}`;
const failures = [];
const createdMedia = [];
let featureCreated = false;
let auth = {};

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
  if (!ok) failures.push(name + (detail ? `: ${detail}` : ""));
}
async function jsonReq(url, init) {
  const res = await fetch(API + url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { res, body };
}
const post = (url, payload, headers = {}) =>
  jsonReq(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload) });

const login = await post("/api/auth/login", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
check("API admin login", login.res.status === 200 && !!login.body?.token, `HTTP ${login.res.status}`);
auth = { Authorization: `Bearer ${login.body.token}` };

async function cleanup() {
  for (const id of createdMedia) {
    await fetch(`${API}/api/places/${PLACE_ID}/media/${id}`, { method: "DELETE", headers: auth }).catch(() => {});
  }
  if (featureCreated) {
    await fetch(`${API}/api/studio/features/${encodeURIComponent(PLACE_ID)}`, { method: "DELETE", headers: auth }).catch(() => {});
  }
}

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const page = await context.newPage();
const pageErrors = [];
let step = "setup";
page.on("pageerror", (e) => pageErrors.push(`[${step}] ${(e.stack || String(e)).slice(0, 1200)}`));

function waitToast(text, timeout = 20000) {
  return page.waitForFunction(
    (t) => [...document.querySelectorAll(".toast")].some((el) => (el.textContent || "").includes(t)),
    text,
    { timeout },
  );
}
const searchInput = () => page.locator('input[aria-label="Search campus places"]');
async function openPlace() {
  await searchInput().fill(PLACE_NAME);
  const result = page.locator(".search-result", { hasText: PLACE_NAME }).first();
  await result.waitFor({ timeout: 20000 });
  await result.click();
  await page.locator(".location-panel:not([hidden])").waitFor({ timeout: 15000 });
}
const uploadDialog = (kind) =>
  page.locator(`[role="dialog"][aria-label^="${kind === "image" ? "Add photos" : "Add videos"}"]`).last();

/** Records a short real WebM in the page; returns null when unsupported. */
async function recordWebm() {
  return await page.evaluate(async () => {
    if (typeof MediaRecorder === "undefined" || !HTMLCanvasElement.prototype.captureStream) return null;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      const stream = canvas.captureStream(10);
      const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp8") ? "video/webm;codecs=vp8" : "video/webm";
      const rec = new MediaRecorder(stream, { mimeType: mime });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const stopped = new Promise((resolve) => { rec.onstop = resolve; });
      rec.start(100);
      for (let i = 0; i < 8; i++) {
        ctx.fillStyle = `hsl(${i * 40}, 80%, 50%)`;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await new Promise((r) => setTimeout(r, 60));
      }
      rec.stop();
      await stopped;
      const blob = new Blob(chunks, { type: "video/webm" });
      if (!blob.size) return null;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return { b64: btoa(s), mime: blob.type, size: blob.size };
    } catch { return null; }
  });
}

try {
  // Published QA place, visible to search through the public feature feed.
  let r = await post("/api/studio/features/bulk", {
    features: [{
      id: PLACE_ID,
      kind: "place",
      geometry: { type: "Point", coordinates: [4.6745, 8.484] },
      properties: { name: PLACE_NAME, category: "qa_fixture", description: "QA upload UI fixture", verification: "verified" },
      source: "qa",
    }],
  }, auth);
  check("create QA place feature", r.res.status === 200, `HTTP ${r.res.status}`);
  featureCreated = r.res.status === 200;
  r = await post("/api/studio/publish", { label: `QA upload fixture ${STAMP}` }, auth);
  check("publish QA place", r.res.status === 200, `HTTP ${r.res.status}`);

  // Deterministic regression for the lazy-Studio-chunk race: when the public
  // feature feed resolves before the Studio chunk, published places used to be
  // dropped from search. Delay the chunk so the feed always wins the race.
  const studioChunkRoute = /\/src\/studio\.ts(\?|$)/;
  const delayStudioChunk = async (route) => { await new Promise((resolve) => setTimeout(resolve, 1500)); await route.continue(); };
  await page.route(studioChunkRoute, delayStudioChunk);
  await page.goto(APP, { waitUntil: "load" });
  step = "search";
  await searchInput().waitFor({ timeout: 30000 });
  await openPlace();
  await page.unroute(studioChunkRoute, delayStudioChunk);
  check("search finds the published QA place", (await page.locator(".location-panel__title").innerText()).includes(PLACE_NAME));

  // --- sign-in gate -------------------------------------------------------
  step = "signin-gate";
  await page.locator('.place-tab[data-tab="photos"]').click();
  await page.getByRole("button", { name: "Add photos", exact: true }).click();
  const signIn = page.locator('[role="dialog"][aria-label="Sign in to contribute"]');
  await signIn.waitFor({ timeout: 15000 });
  check("Add photos while signed out opens the community sign-in dialog", true);
  await signIn.locator('input[aria-label="Email"]').fill(ADMIN_EMAIL);
  await signIn.locator('input[aria-label="Password"]').fill(ADMIN_PASSWORD);
  await signIn.getByRole("button", { name: "Sign in", exact: true }).click();
  try {
    await waitToast("Signed in as admin@unilorin.local");
  } catch {
    const status = await signIn.locator(".survey-hint").last().innerText().catch(() => "");
    throw new Error(`sign-in did not confirm; status="${status}" toasts=${JSON.stringify(await page.locator(".toast").allInnerTexts())}`);
  }
  check("sign-in succeeds from the contribution gate", true);
  check("upload dialog does not open before the user retries after sign-in", (await page.locator('input[aria-label="Choose media files"]').count()) === 0);
  await signIn.locator("[data-community-close]").click();
  await signIn.waitFor({ state: "detached", timeout: 10000 }).catch(() => {});

  // --- open the upload overlay -------------------------------------------
  step = "upload-open";
  await page.getByRole("button", { name: "Add photos", exact: true }).click();
  let dialog = uploadDialog("image");
  await dialog.waitFor({ timeout: 15000 });
  const fileInput = dialog.locator('input[aria-label="Choose media files"]');
  check("upload overlay opens after sign-in", await dialog.isVisible());

  await dialog.getByRole("button", { name: "Submit for moderation" }).click();
  await waitToast("Choose at least one file first.");
  check("empty submit warns instead of uploading", (await dialog.locator(".pending-media-card").count()) === 0);

  await fileInput.setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not media") });
  await page.waitForTimeout(600);
  check("non-media file is ignored by the photo picker", (await dialog.locator(".pending-media-card").count()) === 0);

  // --- pending cards: caption, cover, move up, remove ---------------------
  step = "pending";
  await fileInput.setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: PIXEL });
  try {
    await dialog.locator(".pending-media-card").nth(0).waitFor({ timeout: 60000 });
  } catch {
    throw new Error(`photo pending card missing; toasts=${JSON.stringify(await page.locator(".toast").allInnerTexts())}`);
  }
  await fileInput.setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: PIXEL });
  await page.waitForFunction(() => document.querySelectorAll(".pending-media-card").length === 2, null, { timeout: 60000 });
  const captions = dialog.locator('input[aria-label="Caption"]');
  await captions.nth(0).fill("QA first photo");
  await captions.nth(1).fill("QA second photo");
  const covers = dialog.locator('input[aria-label="Use as cover photograph"]');
  check("cover radio defaults to the first photo", await covers.nth(0).isChecked());
  await covers.nth(1).check();
  check("second photo can be marked as cover", await covers.nth(1).isChecked());
  await dialog.locator(".pending-media-card").nth(1).getByRole("button", { name: "↑ Move up" }).click();
  check("Move up reorders pending cards", (await captions.nth(0).inputValue()) === "QA second photo" && (await captions.nth(1).inputValue()) === "QA first photo");

  await fileInput.setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: PIXEL });
  await page.waitForFunction(() => document.querySelectorAll(".pending-media-card").length === 3, null, { timeout: 60000 });
  await dialog.locator(".pending-media-card").nth(2).getByRole("button", { name: "Remove" }).click();
  check("Remove discards a queued file", (await dialog.locator(".pending-media-card").count()) === 2);

  // --- failed upload leaves the queue intact and can be retried -----------
  step = "failure-retry";
  const mediaRoute = /\/api\/places\/[^/]+\/media$/;
  const abortPost = (route) => (route.request().method() === "POST" ? route.abort() : route.continue());
  await page.route(mediaRoute, abortPost);
  await dialog.getByRole("button", { name: "Submit for moderation" }).click();
  await waitToast("upload failed");
  const submitBtn = dialog.getByRole("button", { name: "Submit for moderation" });
  check("failed upload restores the submit button and keeps the queue", (await submitBtn.isEnabled()) && (await dialog.locator(".pending-media-card").count()) === 2);
  await page.unroute(mediaRoute, abortPost);
  await page.evaluate(() => {
    window.__qaForms = [];
    if (window.__qaSendPatched) return;
    window.__qaSendPatched = true;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      try {
        if (body instanceof FormData) {
          const entry = {};
          for (const [k, v] of body.entries()) entry[k] = v instanceof File ? { name: v.name, type: v.type, size: v.size } : String(v);
          window.__qaForms.push(entry);
        }
      } catch { /* diagnostic only */ }
      return origSend.call(this, body);
    };
  });
  await submitBtn.click();
  await waitToast("Submitted for moderation");
  await dialog.waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
  check("retry after a network failure uploads the queue", (await page.locator(".community-overlay").count()) === 0);
  const forms = await page.evaluate(() => window.__qaForms);
  const [formA, formB] = forms;
  check("upload form sends queue order, cover flags, kind, caption and dimensions",
    forms.length === 2
      && formA?.sortOrder === "0" && formA?.isCover === "1" && formA?.kind === "image" && formA?.caption === "QA second photo" && formA?.width === "1" && formA?.height === "1" && formA?.file?.type === "image/jpeg" && !!formA?.thumbnail
      && formB?.sortOrder === "1" && formB?.isCover === "0" && formB?.caption === "QA first photo",
    JSON.stringify(forms));

  // --- verify pending media through the API, then approve ----------------
  step = "approve";
  let mediaRes = await jsonReq(`/api/places/${PLACE_ID}/media`, { headers: auth });
  const pending = mediaRes.body?.mine ?? [];
  const secondPhoto = pending.find((m) => m.caption === "QA second photo");
  const firstPhoto = pending.find((m) => m.caption === "QA first photo");
  check("both photos are pending moderation", pending.length === 2 && pending.every((m) => m.status === "pending" && m.kind === "image"), JSON.stringify(pending.map((m) => ({ id: m.id, status: m.status, caption: m.caption }))));
  check("cover choice reached the backend", secondPhoto?.isCover === true && firstPhoto?.isCover === false, JSON.stringify(pending.map((m) => ({ caption: m.caption, cover: m.isCover }))));
  check("browser-compressed photo dimensions are reported", pending.every((m) => m.width === 1 && m.height === 1), JSON.stringify(pending.map((m) => [m.width, m.height])));
  for (const m of pending) createdMedia.push(m.id);
  for (const m of pending) {
    r = await post(`/api/moderation/media/${m.id}`, { action: "approve" }, auth);
    check(`approve photo #${m.id}`, r.res.status === 200, `HTTP ${r.res.status}`);
  }
  for (const m of pending) {
    const content = await fetch(`${API}/api/media/${m.id}/content`);
    const thumb = await fetch(`${API}/api/media/${m.id}/content?thumb=1`);
    check(`approved photo #${m.id} content and thumbnail are JPEG`, content.status === 200 && content.headers.get("content-type") === "image/jpeg" && thumb.status === 200 && thumb.headers.get("content-type") === "image/jpeg", `content=${content.status}/${content.headers.get("content-type")} thumb=${thumb.status}/${thumb.headers.get("content-type")}`);
  }

  // --- approved media in the place panel + cover switching ----------------
  step = "approved-ui";
  await page.reload({ waitUntil: "load" });
  await searchInput().waitFor({ timeout: 30000 });
  await openPlace();
  await page.locator('.place-tab[data-tab="photos"]').click();
  await page.locator(".media-card").first().waitFor({ timeout: 60000 });
  check("photos tab lists the two approved photos", (await page.locator(".media-card").count()) === 2, `cards=${await page.locator(".media-card").count()}`);
  check("cover chip is shown on the cover photo", (await page.locator(".media-card", { hasText: "Cover photo" }).count()) === 1);
  const nonCoverCard = page.locator(".media-card").filter({ hasNot: page.locator(".survey-status--verified") }).first();
  await nonCoverCard.getByRole("button", { name: "Set as cover" }).click();
  await waitToast("Cover photograph updated.");
  const profile = await jsonReq(`/api/places/${PLACE_ID}/profile`, { headers: auth });
  check("Set as cover changes the place cover", profile.body?.coverMedia?.id === firstPhoto?.id, `cover=${profile.body?.coverMedia?.id} expected=${firstPhoto?.id}`);

  // --- video upload -------------------------------------------------------
  step = "video";
  const webm = await recordWebm();
  const videoBuffer = webm ? Buffer.from(webm.b64, "base64") : Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...new Array(64).fill(0)]);
  if (!webm) console.log("NOTE real WebM recording unavailable in this browser; using a magic-byte video fixture (no poster/duration).");
  // Fresh page state: the cover action reloads community media asynchronously.
  await page.reload({ waitUntil: "load" });
  await searchInput().waitFor({ timeout: 30000 });
  await openPlace();
  await page.locator('.place-tab[data-tab="videos"]').click();
  try {
    await page.getByRole("button", { name: "Add videos", exact: true }).click({ timeout: 15000 });
  } catch {
    const info = await page.locator('.place-tab-panel[data-panel="videos"]').evaluate((el) => ({ hidden: el.hidden, text: el.innerText.slice(0, 400), hasButton: !!el.querySelector("button") }));
    throw new Error(`Add videos button missing: ${JSON.stringify(info)}`);
  }
  dialog = uploadDialog("video");
  await dialog.waitFor({ timeout: 15000 });
  await dialog.locator('input[aria-label="Choose media files"]').setInputFiles({ name: "clip.webm", mimeType: "video/webm", buffer: videoBuffer });
  await dialog.locator(".pending-media-card video.pending-media-card__preview").waitFor({ timeout: 90000 });
  check("video file renders a video pending card", true);
  await dialog.getByRole("button", { name: "Submit for moderation" }).click();
  await waitToast("Submitted for moderation");

  mediaRes = await jsonReq(`/api/places/${PLACE_ID}/media`, { headers: auth });
  const videoMedia = (mediaRes.body?.mine ?? []).find((m) => m.kind === "video");
  check("video is pending moderation with backend dimensions", !!videoMedia && videoMedia.status === "pending", JSON.stringify(videoMedia && { id: videoMedia.id, status: videoMedia.status, w: videoMedia.width, h: videoMedia.height, dur: videoMedia.durationSec }));
  if (videoMedia) createdMedia.push(videoMedia.id);
  if (videoMedia) {
    r = await post(`/api/moderation/media/${videoMedia.id}`, { action: "approve" }, auth);
    check("approve video", r.res.status === 200, `HTTP ${r.res.status}`);
    const content = await fetch(`${API}/api/media/${videoMedia.id}/content`);
    check("approved video content is served as video/webm", content.status === 200 && content.headers.get("content-type") === "video/webm", `HTTP ${content.status} ct=${content.headers.get("content-type")}`);
    const thumb = await fetch(`${API}/api/media/${videoMedia.id}/content?thumb=1`);
    if (webm) check("video poster thumbnail is served as image/jpeg", thumb.status === 200 && thumb.headers.get("content-type") === "image/jpeg", `HTTP ${thumb.status} ct=${thumb.headers.get("content-type")}`);
    else check("video without a generated poster has no thumbnail", thumb.status === 404, `HTTP ${thumb.status}`);
  }
} catch (err) {
  check("unexpected test error", false, err instanceof Error ? err.stack?.slice(0, 600) : String(err));
} finally {
  step = "cleanup";
  await cleanup();
  const postCleanup = await jsonReq("/api/studio/features", { headers: auth });
  const remaining = (postCleanup.body?.features ?? []).filter((f) => f.id === PLACE_ID);
  check("cleanup removed the QA place", remaining.length === 0, `remaining=${remaining.length}`);
  check("no uncaught page errors during upload UI flow", pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
  await browser.close();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nAll upload UI E2E checks passed");
