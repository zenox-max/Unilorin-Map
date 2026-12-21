/**
 * Isolated media lifecycle test: magic-byte sniffing, kind mismatch, bad
 * thumbnail, size limit, pending-access gate, approval, content streaming,
 * cover switching, video upload, deletion and cleanup.
 *
 * Destructive: only run against an isolated test backend/database.
 *   QA_API=http://127.0.0.1:8789 QA_ALLOW_SHARED_DB=1 node qa/media-lifecycle.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const BASE = (process.env.QA_API || "http://127.0.0.1:8788").replace(/\/$/, "");
if (process.env.QA_ALLOW_SHARED_DB !== "1") {
  console.error("Refusing to run: set QA_ALLOW_SHARED_DB=1 only when the backend under test uses an isolated test database.");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const PNG = readFileSync(join(here, "fixtures", "pixel.png"));
const TEXT = readFileSync(join(here, "fixtures", "not-geojson.txt"));
const GIF = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0, 0x3b])]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 0)]);

const ID = `qa-media-${Date.now()}`;
const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
  if (!ok) failures.push(name + (detail ? `: ${detail}` : ""));
}
async function jsonReq(url, init) {
  const res = await fetch(BASE + url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { res, body };
}
function form(fileBuf, filename, type, fields = {}, thumbBuf = null, thumbName = "thumb.png") {
  const fd = new FormData();
  fd.append("file", new Blob([fileBuf], { type }), filename);
  if (thumbBuf) fd.append("thumbnail", new Blob([thumbBuf], { type: "image/png" }), thumbName);
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  return fd;
}

const login = await jsonReq("/api/auth/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" }),
});
check("login", login.res.status === 200 && !!login.body?.token, `HTTP ${login.res.status}`);
const token = login.body.token;
const auth = { Authorization: `Bearer ${token}` };
const createdMedia = [];
const cleanup = async () => {
  for (const m of createdMedia) {
    await fetch(`${BASE}/api/places/${ID}/media/${m}`, { method: "DELETE", headers: auth }).catch(() => {});
  }
  await fetch(`${BASE}/api/studio/features/${ID}`, { method: "DELETE", headers: auth }).catch(() => {});
};

try {
  let r = await jsonReq("/api/studio/features/bulk", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ features: [{ id: ID, kind: "place", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: { name: "QA Media Place" } }] }),
  });
  check("feature create", r.res.status === 200, `HTTP ${r.res.status}`);

  // --- rejection paths ---
  r = await jsonReq(`/api/places/${ID}/media`, { method: "POST", headers: auth, body: form(TEXT, "fake.png", "image/png", { kind: "image" }) });
  check("text file rejected by magic bytes", r.res.status === 400, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  r = await jsonReq(`/api/places/${ID}/media`, { method: "POST", headers: auth, body: form(PNG, "pixel.png", "image/png", { kind: "video" }) });
  check("kind mismatch rejected", r.res.status === 400, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  r = await jsonReq(`/api/places/${ID}/media`, { method: "POST", headers: auth, body: form(PNG, "pixel.png", "image/png", { kind: "image" }, TEXT, "thumb.png") });
  check("non-image thumbnail rejected", r.res.status === 400, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  const oversize = Buffer.alloc(15 * 1024 * 1024 + 1);
  PNG.copy(oversize, 0, 0, 16);
  r = await jsonReq(`/api/places/${ID}/media`, { method: "POST", headers: auth, body: form(oversize, "huge.png", "image/png", { kind: "image" }) });
  check("oversized image rejected 413", r.res.status === 413, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  r = await jsonReq(`/api/places/${ID}/media`, { method: "POST", body: form(PNG, "pixel.png", "image/png", { kind: "image" }) });
  check("anonymous upload rejected", r.res.status === 401, `HTTP ${r.res.status}`);

  // --- image 1 with thumbnail, cover-intent, approved ---
  r = await jsonReq(`/api/places/${ID}/media`, {
    method: "POST",
    headers: auth,
    body: form(PNG, "pixel.png", "image/png", { kind: "image", caption: "QA image one", width: 1, height: 1, isCover: 1 }, GIF, "thumb.gif"),
  });
  const m1 = r.body?.media;
  check("image1 upload 201 pending", r.res.status === 201 && !!m1?.id && m1?.status === "pending" && m1?.kind === "image" && m1?.coverIntent === true && m1?.width === 1 && m1?.height === 1, `HTTP ${r.res.status} ${JSON.stringify(m1)}`);
  if (m1?.id) createdMedia.push(m1.id);

  r = await jsonReq(`/api/media/${m1.id}/content`);
  check("pending content forbidden to anonymous", r.res.status === 403, `HTTP ${r.res.status}`);

  let raw = await fetch(`${BASE}/api/media/${m1.id}/content`, { headers: auth });
  const rawBytes = Buffer.from(await raw.arrayBuffer());
  check("owner can preview pending content", raw.status === 200 && rawBytes.equals(PNG), `HTTP ${raw.status} bytes=${rawBytes.length}`);

  r = await jsonReq(`/api/places/${ID}/media/${m1.id}/cover`, { method: "POST", headers: auth });
  check("cover rejected for pending media 409", r.res.status === 409 || r.res.status === 400, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  r = await jsonReq(`/api/moderation/media/${m1.id}`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify({ action: "approve" }) });
  check("approve image1", r.res.status === 200 && r.body?.status === "approved", `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  raw = await fetch(`${BASE}/api/media/${m1.id}/content`);
  const approvedBytes = Buffer.from(await raw.arrayBuffer());
  check(
    "approved image content anonymous 200 with headers",
    raw.status === 200 && raw.headers.get("content-type") === "image/png" && raw.headers.get("x-content-type-options") === "nosniff" && approvedBytes.equals(PNG),
    `HTTP ${raw.status} ct=${raw.headers.get("content-type")} bytes=${approvedBytes.length}`,
  );
  raw = await fetch(`${BASE}/api/media/${m1.id}/content?thumb=1`);
  const thumbBytes = Buffer.from(await raw.arrayBuffer());
  check("thumbnail served as uploaded gif", raw.status === 200 && raw.headers.get("content-type") === "image/gif" && thumbBytes.equals(GIF), `HTTP ${raw.status} ct=${raw.headers.get("content-type")} bytes=${thumbBytes.length}`);

  r = await jsonReq(`/api/places/${ID}/profile`);
  check("cover-intent approval sets profile cover", r.body?.profile?.coverMediaId === m1.id, JSON.stringify(r.body?.profile?.coverMediaId));

  // --- image 2 then switch cover ---
  r = await jsonReq(`/api/places/${ID}/media`, { method: "POST", headers: auth, body: form(PNG, "pixel2.png", "image/png", { kind: "image", caption: "QA image two" }) });
  const m2 = r.body?.media;
  check("image2 upload 201", r.res.status === 201 && m2?.id, `HTTP ${r.res.status}`);
  if (m2?.id) createdMedia.push(m2.id);
  r = await jsonReq(`/api/places/${ID}/media/${m2.id}/cover`, { method: "POST", headers: auth });
  check("cover rejected for second pending media", r.res.status === 409, `HTTP ${r.res.status}`);
  r = await jsonReq(`/api/moderation/media/${m2.id}`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify({ action: "approve" }) });
  check("approve image2", r.res.status === 200, `HTTP ${r.res.status}`);
  raw = await fetch(`${BASE}/api/media/${m2.id}/content?thumb=1`);
  const m2Thumb = Buffer.from(await raw.arrayBuffer());
  check("image2 without thumbnail falls back to original", raw.status === 200 && raw.headers.get("content-type") === "image/png" && m2Thumb.equals(PNG), `HTTP ${raw.status} ct=${raw.headers.get("content-type")}`);
  r = await jsonReq(`/api/places/${ID}/media/${m2.id}/cover`, { method: "POST", headers: auth });
  check("switch cover to image2", r.res.status === 200 && r.body?.coverMediaId === m2.id, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await jsonReq(`/api/places/${ID}/profile`);
  check("profile cover updated", r.body?.profile?.coverMediaId === m2.id, JSON.stringify(r.body?.profile?.coverMediaId));
  r = await jsonReq(`/api/places/${ID}/media`);
  const list = r.body?.media ?? [];
  const l1 = list.find((x) => x.id === m1.id);
  const l2 = list.find((x) => x.id === m2.id);
  check("media list cover flags updated", l1 && l2 && l1.isCover === false && l2.isCover === true, JSON.stringify(list.map((x) => ({ id: x.id, isCover: x.isCover, status: x.status }))));

  // --- video ---
  r = await jsonReq(`/api/places/${ID}/media`, { method: "POST", headers: auth, body: form(WEBM, "clip.webm", "video/webm", { kind: "video", durationSec: 3.2, width: 640, height: 360 }, GIF, "poster.gif") });
  const mv = r.body?.media;
  check(
    "video upload 201 kind/duration/pending",
    r.res.status === 201 && !!mv?.id && mv.kind === "video" && mv.durationSec === 3.2 && mv.width === 640 && mv.height === 360 && mv.status === "pending",
    `HTTP ${r.res.status} ${JSON.stringify(mv)}`,
  );
  if (mv?.id) createdMedia.push(mv.id);
  r = await jsonReq(`/api/media/${mv.id}/content`);
  check("pending video forbidden to anonymous", r.res.status === 403, `HTTP ${r.res.status}`);
  r = await jsonReq(`/api/moderation/media/${mv.id}`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify({ action: "approve" }) });
  check("approve video", r.res.status === 200, `HTTP ${r.res.status}`);
  raw = await fetch(`${BASE}/api/media/${mv.id}/content`);
  const videoBytes = Buffer.from(await raw.arrayBuffer());
  check("approved video content 200 video/webm", raw.status === 200 && raw.headers.get("content-type") === "video/webm" && videoBytes.equals(WEBM), `HTTP ${raw.status} ct=${raw.headers.get("content-type")}`);
  raw = await fetch(`${BASE}/api/media/${mv.id}/content?thumb=1`);
  const videoThumb = Buffer.from(await raw.arrayBuffer());
  check("video poster thumbnail served as image/gif not video mime", raw.status === 200 && raw.headers.get("content-type") === "image/gif" && videoThumb.equals(GIF), `HTTP ${raw.status} ct=${raw.headers.get("content-type")}`);

  // --- deletion ---
  r = await jsonReq(`/api/places/${ID}/media/${m1.id}`, { method: "DELETE" });
  check("anonymous delete rejected", r.res.status === 401, `HTTP ${r.res.status}`);
  r = await jsonReq(`/api/places/${ID}/media/${m1.id}`, { method: "DELETE", headers: auth });
  check("reviewer deletes approved image1", r.res.status === 200 && r.body?.deleted === m1.id, `HTTP ${r.res.status}`);
  r = await jsonReq(`/api/media/${m1.id}/content`);
  check("deleted media content 404", r.res.status === 404, `HTTP ${r.res.status}`);

  // cleanup remaining media + feature
  for (const id of [m2.id, mv.id]) {
    r = await jsonReq(`/api/places/${ID}/media/${id}`, { method: "DELETE", headers: auth });
    check(`cleanup delete media ${id}`, r.res.status === 200, `HTTP ${r.res.status}`);
  }
  r = await jsonReq(`/api/studio/features/${ID}`, { method: "DELETE", headers: auth });
  check("cleanup delete feature", r.res.status === 200, `HTTP ${r.res.status}`);
  r = await jsonReq(`/api/places/${ID}/media`);
  check("media list empty after cleanup", (r.body?.media ?? []).length === 0, JSON.stringify(r.body?.media));
} finally {
  if (failures.length) await cleanup();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nAll media lifecycle checks passed");
