import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 200)));
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(4000);

const out = await page.evaluate(async () => {
  const proc = await import("/src/modules/building-models/procedural.ts");
  const types = await import("/src/modules/building-models/types.ts");
  const R = (pts) => [...pts, pts[0]];
  // Base point near campus; 0.0001 deg lng ~ 11 m, lat ~ 11 m. Use metres-ish degree steps directly.
  const O = [4.67, 8.485];
  const M = 0.00009; // ~10 m per unit
  const pt = (x, y) => [O[0] + x * M, O[1] + y * M];
  const ring = (pts) => R(pts.map(([x, y]) => pt(x, y)));

  const analyze = (label, rings, roofType) => {
    const model = types.createDefaultModel("test-" + label, label, {});
    model.roof.type = roofType;
    model.roof.heightM = 3;
    model.roof.overhangM = 0.5;
    model.windows.enabled = false; model.door.enabled = false; model.components.rooftopUnits = false;
    const group = proc.buildBuildingGroup(model, rings, { detail: "shell" });
    const roof = group.children.find((c) => c.name === "roof");
    const walls = group.children.find((c) => c.name === "walls");
    if (!roof) return { label, ok: false, why: "no roof mesh" };
    roof.geometry.computeBoundingBox();
    const bb = roof.geometry.boundingBox;
    roof.geometry.computeBoundingSphere();
    // Roof XY extent must not exceed footprint XY extent by more than overhang (0.5m + eps).
    const outer = rings[0];
    let mnx = 1e18, mxx = -1e18, mny = 1e18, mxy = -1e18;
    // transform outer to local metres same way builder does: origin = centroid of outer ring coords
    const raw = rings[0].slice(0, -1);
    const org = [raw.reduce((s, p) => s + p[0], 0) / raw.length, raw.reduce((s, p) => s + p[1], 0) / raw.length];
    const mx = 111320 * Math.cos(org[1] * Math.PI / 180), my = 110540;
    for (const p of raw) { const x = (p[0] - org[0]) * mx, y = (p[1] - org[1]) * my; mnx = Math.min(mnx, x); mxx = Math.max(mxx, x); mny = Math.min(mny, y); mxy = Math.max(mxy, y); }
    const tol = 1.2; // overhang 0.5 + mitre factor slack
    const within = bb.min.x >= mnx - tol && bb.max.x <= mxx + tol && bb.min.y >= mny - tol && bb.max.y <= mxy + tol;
    const pos = roof.geometry.getAttribute("position");
    let maxZ = -Infinity;
    for (let i = 0; i < pos.count; i++) maxZ = Math.max(maxZ, pos.getZ(i));
    return {
      label, roofType, tris: pos.count / 3, within,
      roofBox: [bb.min.x.toFixed(1), bb.max.x.toFixed(1), bb.min.y.toFixed(1), bb.max.y.toFixed(1)],
      fpBox: [mnx.toFixed(1), mxx.toFixed(1), mny.toFixed(1), mxy.toFixed(1)],
      maxZ: +maxZ.toFixed(2), wallsPresent: !!walls,
      // notch check for L: is any roof vertex inside the missing quadrant? tested separately by caller via within+area
      roofAreaApprox: (() => { let a = 0; for (let i = 0; i + 2 < pos.count; i += 3) { const ax = pos.getX(i), ay = pos.getY(i), bx = pos.getX(i + 1), by = pos.getY(i + 1), cx = pos.getX(i + 2), cy = pos.getY(i + 2); a += Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / 2; } return +a.toFixed(0); })(),
      fpArea: +(((mxx - mnx) * (mxy - mny))).toFixed(0),
    };
  };

  const rect = [ring([[0, 0], [4, 0], [4, 3], [0, 3]])];
  const lshape = [ring([[0, 0], [4, 0], [4, 1.5], [1.5, 1.5], [1.5, 3], [0, 3]])];
  const concave = [ring([[0, 0], [4, 0], [4, 3], [2.2, 3], [2.2, 1.2], [1.2, 1.2], [1.2, 3], [0, 3]])];
  const courtyard = [ring([[0, 0], [5, 0], [5, 4], [0, 4]]), ring([[2, 1.5], [3, 1.5], [3, 2.5], [2, 2.5]])];
  const irregular = [ring([[0, 0], [3, 0.4], [4.2, 2], [2.6, 3.4], [0.8, 2.8], [-0.4, 1.2]])];
  const res = [];
  for (const t of ["flat", "gable", "hip", "pyramid", "shed", "mansard", "curved"]) {
    res.push(analyze("rect-" + t, rect, t));
    res.push(analyze("L-" + t, lshape, t));
  }
  res.push(analyze("concave-hip", concave, "hip"));
  res.push(analyze("concave-gable", concave, "gable"));
  res.push(analyze("courtyard-flat", courtyard, "flat"));
  res.push(analyze("courtyard-hip", courtyard, "hip"));
  res.push(analyze("irregular-flat", irregular, "flat"));
  res.push(analyze("irregular-hip", irregular, "hip"));
  res.push(analyze("L-pyramid", lshape, "pyramid"));

  // L-notch test: no roof vertex may sit in the missing quadrant (x>1.5u and y>1.5u in local units -> metres approx)
  const notch = (() => {
    const model = types.createDefaultModel("test-notch", "notch", {});
    model.roof.type = "flat"; model.roof.overhangM = 0;
    model.windows.enabled = false; model.door.enabled = false; model.components.rooftopUnits = false;
    const g = proc.buildBuildingGroup(model, lshape, { detail: "shell" });
    const roof = g.children.find((c) => c.name === "roof");
    const pos = roof.geometry.getAttribute("position");
    const raw = lshape[0].slice(0, -1);
    const org = [raw.reduce((s, p) => s + p[0], 0) / raw.length, raw.reduce((s, p) => s + p[1], 0) / raw.length];
    const mx = 111320 * Math.cos(org[1] * Math.PI / 180), my = 110540;
    const toLocal = (p) => [(p[0] - org[0]) * mx, (p[1] - org[1]) * my];
    const c15 = toLocal(pt(1.5, 1.5)), c44 = toLocal(pt(4, 3));
    let bad = 0;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i);
      if (x > c15[0] + 0.6 && y > c15[1] + 0.6 && x < c44[0] - 0.6 && y < c44[1] - 0.6) bad++;
    }
    return bad;
  })();

  // Hole test: flat courtyard roof must have NO vertex inside hole interior shrunk by overhang
  const holeCheck = (() => {
    const model = types.createDefaultModel("test-hole", "hole", {});
    model.roof.type = "flat"; model.roof.overhangM = 0;
    model.windows.enabled = false; model.door.enabled = false; model.components.rooftopUnits = false;
    const g = proc.buildBuildingGroup(model, courtyard, { detail: "shell" });
    const roof = g.children.find((c) => c.name === "roof");
    const pos = roof.geometry.getAttribute("position");
    const raw = courtyard[0].slice(0, -1);
    const org = [raw.reduce((s, p) => s + p[0], 0) / raw.length, raw.reduce((s, p) => s + p[1], 0) / raw.length];
    const mx = 111320 * Math.cos(org[1] * Math.PI / 180), my = 110540;
    const toLocal = (p) => [(p[0] - org[0]) * mx, (p[1] - org[1]) * my];
    const h1 = toLocal(pt(2.2, 1.7)), h2 = toLocal(pt(2.8, 2.3));
    let inside = 0;
    for (let i = 0; i < pos.count; i++) { const x = pos.getX(i), y = pos.getY(i); if (x > h1[0] && x < h2[0] && y > h1[1] && y < h2[1]) inside++; }
    return inside;
  })();

  // Real dataset: largest irregular buildings from places.geojson
  const places = await (await fetch("/places.geojson")).json();
  const real = [];
  const complex = places.features
    .filter((f) => f.geometry && (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon"))
    .map((f) => {
      const polys = f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates;
      const verts = polys.reduce((s, p) => s + p[0].length, 0);
      return { id: f.properties.id, name: f.properties.common_name, cat: f.properties.category, verts, polys: polys.length, holes: polys.reduce((s, p) => s + Math.max(0, p.length - 1), 0), geom: polys };
    })
    .sort((a, b) => b.verts - a.verts).slice(0, 6);
  for (const c of complex) {
    for (const poly of c.geom) {
      const r = analyze("real-" + c.id, poly, c.cat === "hostel" ? "gable" : "flat");
      r.realName = c.name; r.cat = c.cat; r.verts = c.verts; r.polys = c.polys;
      real.push(r);
    }
  }
  const lake = places.features.find((f) => f.properties.category === "water");
  return { res, notchBadVertices: notch, holeInsideVertices: holeCheck, real, lake: lake ? { id: lake.properties.id, cat: lake.properties.category, type: lake.geometry.type, pts: lake.geometry.coordinates[0].length } : null };
}, null, { timeout: 60000 }).catch((e) => ({ error: String(e && e.message || e) }));

if (out.error) { console.log("EVAL ERROR", out.error); }
else {
  for (const r of out.res) log(`${r.label} roof within footprint`, !!r.within, `tris=${r.tris} maxZ=${r.maxZ} roofBox=${r.roofBox} fpBox=${r.fpBox}`);
  log("L-shape flat roof: no vertices in missing notch", out.notchBadVertices === 0, `bad=${out.notchBadVertices}`);
  log("Courtyard flat roof: hole stays open (no vertices inside)", out.holeInsideVertices === 0, `inside=${out.holeInsideVertices}`);
  for (const r of out.real) log(`real ${r.realName} (${r.cat}, verts=${r.verts}, polys=${r.polys})`, !!r.within, `tris=${r.tris} roofBox=${r.roofBox} fpBox=${r.fpBox}`);
  console.log("LAKE/DAM:", JSON.stringify(out.lake));
  // Dam/lake assertions
  log("lake is water category (excluded from building roofs)", out.lake && out.lake.cat === "water");
}
console.log(results.every(Boolean) ? "ALL PASS" : "SOME FAIL", `${results.filter(Boolean).length}/${results.length}`);
await browser.close();
process.exit(results.every(Boolean) ? 0 : 1);
