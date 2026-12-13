import { readFileSync } from "node:fs";
const places = JSON.parse(readFileSync("public/places.geojson", "utf8"));
const buildings = [];
for (const fn of ["public/campus_buildings.geojson", "public/context_buildings.geojson"]) {
  const d = JSON.parse(readFileSync(fn, "utf8"));
  for (const f of d.features) {
    const g = f.geometry;
    if (!g) continue;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
    for (const poly of polys) buildings.push({ id: f.properties.id, name: f.properties.common_name || "", ring: poly[0] });
  }
}
const MX = (lat) => 111320 * Math.cos((lat * Math.PI) / 180), MY = 110540;
const pip = (p, r) => { let ins = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) ins = !ins; } return ins; };
const distToRing = (p, r) => {
  const mx = MX(p[1]);
  let m = Infinity;
  for (let i = 0; i < r.length - 1; i++) {
    const [ax, ay] = r[i], [bx, by] = r[i + 1];
    const dx = (bx - ax) * mx, dy = (by - ay) * MY, px = (p[0] - ax) * mx, py = (p[1] - ay) * MY;
    const t = Math.max(0, Math.min(1, (px * dx + py * dy) / ((dx * dx + dy * dy) || 1)));
    m = Math.min(m, Math.hypot(px - dx * t, py - dy * t));
  }
  return m;
};
const rows = [];
for (const f of places.features) {
  const p = f.properties;
  if (p.searchable === false) continue;
  const g = f.geometry;
  if (g.type === "Point") {
    const pt = g.coordinates;
    const containing = buildings.find((b) => pip(pt, b.ring));
    if (containing) continue;
    let best = null, bestD = Infinity;
    for (const b of buildings) { const d = distToRing(pt, b.ring); if (d < bestD) { bestD = d; best = b; } }
    rows.push({ kind: "point-outside", name: p.common_name, cat: p.category, id: p.id, nearestM: Math.round(bestD), nearest: best ? `${best.id}${best.name ? " (" + best.name + ")" : ""}` : "none" });
  } else if (g.type === "Polygon" || g.type === "MultiPolygon") {
    const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    const c = [p.centroid_lng, p.centroid_lat];
    const inside = polys.some((poly) => pip(c, poly[0]));
    if (!inside) rows.push({ kind: "centroid-outside-own", name: p.common_name, cat: p.category, id: p.id, nearestM: "-", nearest: "own footprint" });
  }
}
rows.sort((a, b) => (a.nearestM === "-" ? 9999 : a.nearestM) - (b.nearestM === "-" ? 9999 : b.nearestM));
console.log(`total flagged: ${rows.length}`);
for (const r of rows) console.log(`${r.kind}\t${r.nearestM}m\t${r.cat}\t${r.name}\t-> ${r.nearest}`);
