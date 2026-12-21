/**
 * Isolated publication workflow test: draft creation, publish + version
 * snapshot, edit + second publish, rollback restoring geometry/state and
 * removing newer features, invalid rollback errors, and cleanup.
 *
 * Destructive: rollback replaces the features table with a snapshot, so this
 * script refuses to run unless the isolated database has no existing features.
 *   QA_API=http://127.0.0.1:8789 QA_ALLOW_SHARED_DB=1 node qa/publication-workflow.mjs
 */
const BASE = (process.env.QA_API || "http://127.0.0.1:8788").replace(/\/$/, "");
if (process.env.QA_ALLOW_SHARED_DB !== "1") {
  console.error("Refusing to run: set QA_ALLOW_SHARED_DB=1 only when the backend under test uses an isolated test database.");
  process.exit(2);
}
const STAMP = Date.now();
const A = `qa-pub-a-${STAMP}`;
const B = `qa-pub-b-${STAMP}`;
const C = `qa-pub-c-${STAMP}`;
const LABEL1 = `qa-pub-v1-${STAMP}`;
const LABEL2 = `qa-pub-v2-${STAMP}`;
const failures = [];
let created = [];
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
const post = (url, payload, headers = {}) =>
  jsonReq(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload) });

function sameGeometry(a, b) {
  if (!a || !b || a.type !== b.type) return false;
  return JSON.stringify(a.coordinates) === JSON.stringify(b.coordinates);
}
function sameRoad(a, b) {
  if (!a || !b || a.type !== b.type) return false;
  return (a.coordinates?.length ?? -1) === b.coordinates.length && b.coordinates.every((pt, i) => pt[0] === a.coordinates[i][0] && pt[1] === a.coordinates[i][1]);
}
const login = await post("/api/auth/login", { email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" });
check("login", login.res.status === 200 && !!login.body?.token, `HTTP ${login.res.status}`);
const auth = { Authorization: `Bearer ${login.body.token}` };

const cleanup = async () => {
  for (const id of created) await fetch(`${BASE}/api/studio/features/${id}`, { method: "DELETE", headers: auth }).catch(() => {});
  created = [];
};

try {
  // Safety: rollback deletes all features, so require an empty isolated features table.
  const pre = await jsonReq("/api/studio/features", { headers: auth });
  const preFeatures = pre.body?.features ?? [];
  check("precondition: isolated features table empty", pre.res.status === 200 && preFeatures.length === 0, `HTTP ${pre.res.status} count=${preFeatures.length}`);
  if (preFeatures.length !== 0) {
    console.error("Aborting: features exist; rollback would replace them. Refusing to run on non-empty data.");
    process.exit(1);
  }

  // validation errors
  let r = await post("/api/studio/features/bulk", { features: [{ id: "qa-bad-kind", kind: "tree", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: { name: "Bad" } }] }, auth);
  check("invalid kind rejected 400", r.res.status === 400, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await post("/api/studio/features/bulk", { features: [{ id: "qa-bad-name", kind: "place", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: {} }] }, auth);
  check("place without name rejected 400", r.res.status === 400, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await post("/api/studio/features/bulk", { features: [{ id: "qa-bad-geom", kind: "road", geometry: { type: "LineString", coordinates: [[7.5, 5.4]] }, properties: {} }] }, auth);
  check("one-point road geometry rejected 400", r.res.status === 400, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  // draft create A + B
  const geomA1 = { type: "Point", coordinates: [7.5, 5.4] };
  const geomB = { type: "LineString", coordinates: [[7.5, 5.4], [7.501, 5.401], [7.502, 5.402]] };
  r = await post(
    "/api/studio/features/bulk",
    {
      features: [
        { id: A, kind: "place", geometry: geomA1, properties: { name: "QA Pub A v1" }, source: "studio" },
        { id: B, kind: "road", geometry: geomB, properties: { name: "QA Pub Road" }, source: "studio" },
      ],
    },
    auth,
  );
  created = [A, B];
  check("create drafts A+B", r.res.status === 200 && r.body?.saved === 2, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);

  r = await jsonReq("/api/studio/features", { headers: auth });
  let feats = r.body?.features ?? [];
  check("A+B are drafts in studio list", feats.length === 2 && feats.every((f) => f.publishState === "draft"), JSON.stringify(feats.map((f) => [f.id, f.publishState])));
  r = await jsonReq("/api/public/features");
  let pub = r.body?.features ?? [];
  check("drafts absent from public feed", pub.length === 0, `public count=${pub.length}`);

  // publish v1
  r = await post("/api/studio/publish", { ids: [A, B], label: LABEL1 }, auth);
  check("publish v1 marks 2 features", r.res.status === 200 && r.body?.published === 2 && r.body?.total === 2, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await jsonReq("/api/studio/features", { headers: auth });
  feats = r.body?.features ?? [];
  check("A+B published in studio list", feats.length === 2 && feats.every((f) => f.publishState === "published"), JSON.stringify(feats.map((f) => [f.id, f.publishState])));
  r = await jsonReq("/api/public/features");
  pub = r.body?.features ?? [];
  check("published features visible publicly", pub.length === 2 && pub.some((f) => f.id === A) && pub.some((f) => f.id === B), JSON.stringify(pub.map((f) => f.id)));

  r = await jsonReq("/api/studio/versions", { headers: auth });
  const versions = r.body?.versions ?? [];
  const v1 = versions.find((v) => v.label === LABEL1);
  check("version v1 listed with snapshot size 2", !!v1 && v1.size === 2, JSON.stringify(versions.slice(0, 3)));

  // edit A, create C draft, publish v2
  const geomA2 = { type: "Point", coordinates: [7.51, 5.41] };
  r = await post("/api/studio/features/bulk", { features: [{ id: A, kind: "place", geometry: geomA2, properties: { name: "QA Pub A v2" }, source: "studio" }] }, auth);
  check("edit A to v2 geometry", r.res.status === 200, `HTTP ${r.res.status}`);
  r = await post("/api/studio/features/bulk", { features: [{ id: C, kind: "place", geometry: { type: "Point", coordinates: [7.52, 5.42] }, properties: { name: "QA Pub C New" }, source: "studio" }] }, auth);
  created = [A, B, C];
  check("create new draft C", r.res.status === 200, `HTTP ${r.res.status}`);
  r = await jsonReq("/api/studio/features", { headers: auth });
  feats = r.body?.features ?? [];
  check(
    "A edited (still published), C draft",
    feats.find((f) => f.id === A)?.publishState === "published" && feats.find((f) => f.id === A)?.properties?.name === "QA Pub A v2" && feats.find((f) => f.id === C)?.publishState === "draft",
    JSON.stringify(feats.map((f) => [f.id, f.publishState, f.properties?.name])),
  );
  r = await post("/api/studio/publish", { ids: [C], label: LABEL2 }, auth);
  check("publish v2 with C only marks 1 (A already published)", r.res.status === 200 && r.body?.published === 1 && r.body?.total === 3, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await jsonReq("/api/studio/versions", { headers: auth });
  const v2 = (r.body?.versions ?? []).find((v) => v.label === LABEL2);
  check("version v2 listed with snapshot size 3", !!v2 && v2.size === 3 && v2.id > v1.id, JSON.stringify((r.body?.versions ?? []).slice(0, 3)));
  r = await jsonReq("/api/public/features");
  check("public feed now has 3 published", (r.body?.features ?? []).length === 3, `count=${(r.body?.features ?? []).length}`);

  // rollback to v1
  r = await post("/api/studio/rollback", { versionId: v1.id }, auth);
  check("rollback to v1 restores 2 features", r.res.status === 200 && r.body?.restored === 2, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await jsonReq("/api/studio/features", { headers: auth });
  feats = r.body?.features ?? [];
  const fa = feats.find((f) => f.id === A);
  const fb = feats.find((f) => f.id === B);
  const fc = feats.find((f) => f.id === C);
  check(
    "rollback restored A geometry/name/state",
    !!fa && fa.publishState === "published" && fa.properties?.name === "QA Pub A v1" && sameGeometry(fa.geometry, geomA1),
    JSON.stringify(fa),
  );
  check("rollback restored B road geometry", !!fb && sameRoad(fb.geometry, geomB), JSON.stringify(fb?.geometry));
  check("rollback removed newer feature C", !fc && feats.length === 2, JSON.stringify(feats.map((f) => f.id)));
  r = await jsonReq("/api/public/features");
  const pubAfter = r.body?.features ?? [];
  check(
    "public feed reflects rollback",
    pubAfter.length === 2 && sameGeometry(pubAfter.find((f) => f.id === A)?.geometry, geomA1) && !pubAfter.some((f) => f.id === C),
    JSON.stringify(pubAfter.map((f) => f.id)),
  );

  // invalid rollback
  r = await post("/api/studio/rollback", { versionId: 2147483000 }, auth);
  check("rollback unknown version returns 404", r.res.status === 404, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await post("/api/studio/rollback", {}, auth);
  check("rollback missing versionId rejected 4xx", r.res.status >= 400 && r.res.status < 500, `HTTP ${r.res.status} ${JSON.stringify(r.body)}`);
  r = await jsonReq("/api/studio/rollback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ versionId: v1.id }) });
  check("rollback unauthenticated rejected 401", r.res.status === 401, `HTTP ${r.res.status}`);

  // cleanup
  for (const id of [A, B]) {
    r = await jsonReq(`/api/studio/features/${id}`, { method: "DELETE", headers: auth });
    check(`cleanup delete ${id}`, r.res.status === 200, `HTTP ${r.res.status}`);
  }
  created = [];
  r = await jsonReq("/api/studio/features", { headers: auth });
  check("features table empty after cleanup", (r.body?.features ?? []).length === 0, JSON.stringify(r.body?.features?.map((f) => f.id)));
} finally {
  if (failures.length) await cleanup();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nAll publication workflow checks passed");
