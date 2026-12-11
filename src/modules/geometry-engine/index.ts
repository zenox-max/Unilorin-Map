/* ============================================================================
 * UNILORIN Maps — Geometry engine
 * ----------------------------------------------------------------------------
 * Pure, dependency-free geographic geometry services used by the Map Studio
 * editing interaction layer. Coordinates are always stored as [lng, lat]
 * (GeoJSON order). Local planar calculations use an equirectangular projection
 * around a reference point, which is accurate to well under a metre across a
 * campus-sized area (< 2 km) and is the same technique used by OSM tooling
 * for editing-time maths. The authoritative geometry is never stored in
 * projected or screen coordinates.
 *
 * Every operation is a pure function: input geometry in, geometry + stats out.
 * The Studio wraps these in preview/apply/undo flows.
 * ========================================================================== */

export type LngLat = [number, number];
export type Line = LngLat[];
export type Ring = LngLat[];

export interface LocalProjection {
  origin: LngLat;
  metersPerLngDeg: number;
  metersPerLatDeg: number;
}

const EARTH_R = 6371008.8;
const DEG = Math.PI / 180;

/** Local tangent-plane projection anchored at `origin` (equirectangular). */
export function localProjection(origin: LngLat): LocalProjection {
  return {
    origin,
    metersPerLngDeg: 111320 * Math.cos(origin[1] * DEG),
    metersPerLatDeg: 110540,
  };
}

export function toLocal(proj: LocalProjection, p: LngLat): [number, number] {
  return [
    (p[0] - proj.origin[0]) * proj.metersPerLngDeg,
    (p[1] - proj.origin[1]) * proj.metersPerLatDeg,
  ];
}

export function fromLocal(proj: LocalProjection, xy: [number, number]): LngLat {
  return [
    proj.origin[0] + xy[0] / proj.metersPerLngDeg,
    proj.origin[1] + xy[1] / proj.metersPerLatDeg,
  ];
}

/** Great-circle distance in metres. */
export function haversineM(a: LngLat, b: LngLat): number {
  const dLat = (b[1] - a[1]) * DEG;
  const dLng = (b[0] - a[0]) * DEG;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * DEG) * Math.cos(b[1] * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function lineLengthM(pts: LngLat[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i++) sum += haversineM(pts[i - 1], pts[i]);
  return sum;
}

export function centroid(pts: LngLat[]): LngLat {
  if (pts.length === 0) return [0, 0];
  let x = 0;
  let y = 0;
  for (const p of pts) { x += p[0]; y += p[1]; }
  return [x / pts.length, y / pts.length];
}

export function boundingBox(pts: LngLat[]): { minLng: number; minLat: number; maxLng: number; maxLat: number } | null {
  if (pts.length === 0) return null;
  let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
  for (const [lng, lat] of pts) {
    if (lng < minLng) minLng = lng;
    if (lat < minLat) minLat = lat;
    if (lng > maxLng) maxLng = lng;
    if (lat > maxLat) maxLat = lat;
  }
  return { minLng, minLat, maxLng, maxLat };
}

/** Remove a duplicated closing vertex for ring operations. */
export function openRing(ring: Ring): Ring {
  if (ring.length > 1) {
    const a = ring[0];
    const b = ring[ring.length - 1];
    if (Math.abs(a[0] - b[0]) < 1e-12 && Math.abs(a[1] - b[1]) < 1e-12) return ring.slice(0, -1);
  }
  return ring.slice();
}

/** Close a ring with its first vertex. */
export function closeRing(ring: Ring): Ring {
  if (ring.length < 2) return ring.slice();
  return [...openRing(ring), ringOpenFirst(ring)];
}

function ringOpenFirst(ring: Ring): LngLat {
  return [ring[0][0], ring[0][1]];
}

/** Remove consecutive duplicate points within `tolM`. */
export function dedupe(pts: LngLat[], tolM = 0.05): LngLat[] {
  const out: LngLat[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || haversineM(last, p) > tolM) out.push(p);
  }
  return out;
}

export function signedAreaM2(ring: Ring): number {
  const pts = openRing(ring);
  if (pts.length < 3) return 0;
  const proj = localProjection(centroid(pts));
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = toLocal(proj, pts[i]);
    const b = toLocal(proj, pts[(i + 1) % pts.length]);
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

export function ringAreaM2(ring: Ring): number {
  return Math.abs(signedAreaM2(ring));
}

/** Area of a polygon with holes (first ring outer, rest holes). */
export function polygonAreaM2(rings: Ring[]): number {
  if (rings.length === 0) return 0;
  return Math.max(0, ringAreaM2(rings[0]) - rings.slice(1).reduce((s, r) => s + ringAreaM2(r), 0));
}

/** Ensure polygon winding: outer ring counter-clockwise, holes clockwise. */
export function ensureWinding(rings: Ring[]): Ring[] {
  return rings.map((ring, i) => {
    const area = signedAreaM2(ring);
    const wantPositive = i === 0;
    const isPositive = area >= 0;
    return wantPositive === isPositive ? closeRing(ring) : closeRing(ring.slice().reverse());
  });
}

export function distancePointToSegmentM(p: LngLat, a: LngLat, b: LngLat): { distM: number; point: LngLat; t: number } {
  const proj = localProjection(p);
  const P = toLocal(proj, p);
  const A = toLocal(proj, a);
  const B = toLocal(proj, b);
  const dx = B[0] - A[0];
  const dy = B[1] - A[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const xy: [number, number] = [A[0] + t * dx, A[1] + t * dy];
  return { distM: Math.hypot(P[0] - xy[0], P[1] - xy[1]), point: fromLocal(proj, xy), t };
}

export function closestPointOnPolyline(p: LngLat, pts: LngLat[]): { distM: number; point: LngLat; segmentIndex: number; t: number } | null {
  if (pts.length < 2) return null;
  let best: { distM: number; point: LngLat; segmentIndex: number; t: number } | null = null;
  for (let i = 1; i < pts.length; i++) {
    const r = distancePointToSegmentM(p, pts[i - 1], pts[i]);
    if (!best || r.distM < best.distM) best = { ...r, segmentIndex: i - 1 };
  }
  return best;
}

export function polylineSegments(lines: LngLat[][]): Array<{ a: LngLat; b: LngLat; lineIndex: number; segmentIndex: number }> {
  const out: Array<{ a: LngLat; b: LngLat; lineIndex: number; segmentIndex: number }> = [];
  lines.forEach((line, lineIndex) => {
    for (let i = 1; i < line.length; i++) out.push({ a: line[i - 1], b: line[i], lineIndex, segmentIndex: i - 1 });
  });
  return out;
}

/* --------------------------------------------------------------------------
 * Line operations
 * ------------------------------------------------------------------------ */

export function reverseLine(pts: LngLat[]): LngLat[] {
  return pts.slice().reverse();
}

/**
 * Straighten: projects every interior vertex onto the chord between the
 * endpoints. Endpoints are preserved, vertex count and order are preserved
 * (so network connectivity and node identity survive). Returns the maximum
 * distance any vertex moved.
 */
export function straightenLine(pts: LngLat[]): { points: LngLat[]; movedMaxM: number; ok: boolean } {
  if (pts.length < 3) return { points: pts.slice(), movedMaxM: 0, ok: true };
  const a = pts[0];
  const b = pts[pts.length - 1];
  const proj = localProjection(a);
  const A = toLocal(proj, a);
  const B = toLocal(proj, b);
  const dx = B[0] - A[0];
  const dy = B[1] - A[1];
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return { points: pts.slice(), movedMaxM: 0, ok: false };
  let movedMaxM = 0;
  const out = pts.map((p, i) => {
    if (i === 0 || i === pts.length - 1) return p;
    const P = toLocal(proj, p);
    const t = Math.max(0, Math.min(1, ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / len2));
    const q = fromLocal(proj, [A[0] + t * dx, A[1] + t * dy]);
    movedMaxM = Math.max(movedMaxM, haversineM(p, q));
    return q;
  });
  return { points: out, movedMaxM, ok: true };
}

/** Douglas–Peucker simplification in metres; endpoints always preserved. */
export function simplifyLine(pts: LngLat[], toleranceM: number): LngLat[] {
  if (pts.length <= 2 || toleranceM <= 0) return pts.slice();
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));
  const keep = new Array<boolean>(pts.length).fill(false);
  keep[0] = true;
  keep[pts.length - 1] = true;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    let maxDist = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = pointSegmentDistance2D(local[i], local[start], local[end]);
      if (d > maxDist) { maxDist = d; maxIdx = i; }
    }
    if (maxDist > toleranceM && maxIdx !== -1) {
      keep[maxIdx] = true;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

function pointSegmentDistance2D(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Chaikin corner-cutting smoothing; endpoints are preserved. */
export function smoothLine(pts: LngLat[], iterations = 2): LngLat[] {
  let cur = pts.slice();
  for (let it = 0; it < Math.min(3, Math.max(1, iterations)); it++) {
    if (cur.length < 3) return cur;
    const next: LngLat[] = [cur[0]];
    for (let i = 1; i < cur.length - 1; i++) {
      const q: LngLat = [0.75 * cur[i][0] + 0.25 * cur[i + 1][0], 0.75 * cur[i][1] + 0.25 * cur[i + 1][1]];
      const r: LngLat = [0.25 * cur[i][0] + 0.75 * cur[i + 1][0], 0.25 * cur[i][1] + 0.75 * cur[i + 1][1]];
      next.push(q, r);
    }
    next.push(cur[cur.length - 1]);
    cur = next;
  }
  return cur;
}

/** Resample a polyline at (approximately) equal spacing, keeping endpoints. */
export function resampleLine(pts: LngLat[], spacingM: number): LngLat[] {
  if (pts.length < 2 || spacingM <= 0) return pts.slice();
  const total = lineLengthM(pts);
  if (total <= spacingM) return [pts[0], pts[pts.length - 1]];
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));
  const out: LngLat[] = [pts[0]];
  let carry = 0;
  for (let i = 1; i < local.length; i++) {
    const a = local[i - 1];
    const b = local[i];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let pos = spacingM - carry;
    while (pos <= segLen && segLen > 1e-9) {
      const t = pos / segLen;
      out.push(fromLocal(proj, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]));
      pos += spacingM;
    }
    carry = segLen - (pos - spacingM);
    if (carry < 0) carry = 0;
  }
  const last = pts[pts.length - 1];
  if (haversineM(out[out.length - 1], last) > 0.01) out.push(last);
  return out;
}

export function rotatePoints(pts: LngLat[], center: LngLat, angleDeg: number): LngLat[] {
  const proj = localProjection(center);
  const a = (angleDeg * DEG);
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const C = toLocal(proj, center);
  return pts.map((p) => {
    const P = toLocal(proj, p);
    const x = P[0] - C[0];
    const y = P[1] - C[1];
    return fromLocal(proj, [C[0] + x * cos - y * sin, C[1] + x * sin + y * cos]);
  });
}

/** Offset a polyline by `distM` (positive = left of travel direction). */
export function offsetLine(pts: LngLat[], distM: number): LngLat[] {
  if (pts.length < 2 || distM === 0) return pts.slice();
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));
  const offsets: Array<[number, number]> = [];
  const normals: Array<[number, number]> = local.map((_, i) => {
    const prev = local[Math.max(0, i - 1)];
    const next = local[Math.min(local.length - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.hypot(dx, dy) || 1;
    return [-dy / len, dx / len];
  });
  local.forEach((_, i) => {
    const n1 = normals[Math.max(0, i - 1)];
    const n2 = normals[Math.min(local.length - 1, i + 1)];
    let nx = n1[0] + n2[0];
    let ny = n1[1] + n2[1];
    const len = Math.hypot(nx, ny);
    if (len < 1e-6) { nx = n1[0]; ny = n1[1]; }
    else { const dot = Math.max(-1, Math.min(1, (n1[0] * nx + n1[1] * ny) / len)); nx /= len / Math.max(0.35, dot); ny /= len / Math.max(0.35, dot); }
    offsets.push([nx * distM, ny * distM]);
  });
  return local.map((p, i) => fromLocal(proj, [p[0] + offsets[i][0], p[1] + offsets[i][1]]));
}

/** Extend a polyline from one end by `extendM`, continuing the end direction. */
export function extendLine(pts: LngLat[], at: "start" | "end", extendM: number): LngLat[] {
  if (pts.length < 2) return pts.slice();
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));
  if (at === "end") {
    const a = local[local.length - 2];
    const b = local[local.length - 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return [...pts, fromLocal(proj, [b[0] + (dx / len) * extendM, b[1] + (dy / len) * extendM])];
  }
  const a = local[1];
  const b = local[0];
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy) || 1;
  return [fromLocal(proj, [b[0] + (dx / len) * extendM, b[1] + (dy / len) * extendM]), ...pts];
}

export function splitLineAt(pts: LngLat[], index: number): [LngLat[], LngLat[]] | null {
  if (pts.length < 3 || index < 1 || index > pts.length - 2) return null;
  return [pts.slice(0, index + 1), pts.slice(index)];
}

export function joinLines(a: LngLat[], b: LngLat[], tolM = 3): { points: LngLat[]; joined: "end-start" | "end-end" | "start-start" | "start-end" } | null {
  const combos: Array<{ joined: "end-start" | "end-end" | "start-start" | "start-end"; p: LngLat; q: LngLat; f: (x: LngLat[], y: LngLat[]) => LngLat[] }> = [
    { joined: "end-start", p: a[a.length - 1], q: b[0], f: (x, y) => [...x, ...y] },
    { joined: "end-end", p: a[a.length - 1], q: b[b.length - 1], f: (x, y) => [...x, ...y.slice().reverse()] },
    { joined: "start-start", p: a[0], q: b[0], f: (x, y) => [...y.slice().reverse(), ...x] },
    { joined: "start-end", p: a[0], q: b[b.length - 1], f: (x, y) => [...y, ...x] },
  ];
  let best: { joined: "end-start" | "end-end" | "start-start" | "start-end"; d: number; f: (x: LngLat[], y: LngLat[]) => LngLat[] } | null = null;
  for (const c of combos) {
    const d = haversineM(c.p, c.q);
    if (!best || d < best.d) best = { joined: c.joined, d, f: c.f };
  }
  if (!best || best.d > tolM) return null;
  const merged = dedupe(best.f(a, b), 0.05);
  return { points: merged, joined: best.joined };
}

/* --------------------------------------------------------------------------
 * Area operations
 * ------------------------------------------------------------------------ */

export interface SquareResult {
  ring: Ring;
  ok: boolean;
  reason?: string;
  meanAngleErrorBeforeDeg: number;
  meanAngleErrorAfterDeg: number;
  areaChangePct: number;
}

/** Beat a ring towards right angles, preserving size/position as far as possible. */
export function squareRing(ring: Ring): SquareResult {
  const pts = openRing(dedupe(ring, 0.05));
  const n = pts.length;
  const fail = (reason: string): SquareResult => ({
    ring: closeRing(pts),
    ok: false,
    reason,
    meanAngleErrorBeforeDeg: meanCornerDeviation(pts),
    meanAngleErrorAfterDeg: meanCornerDeviation(pts),
    areaChangePct: 0,
  });
  if (n < 4) return fail("A square operation needs at least 4 corners.");
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));

  // Dominant orientation: weighted circular mean of edge bearings (mod 90°).
  let sc = 0;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const a = local[i];
    const b = local[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const w = Math.hypot(dx, dy);
    const th = Math.atan2(dy, dx);
    sc += w * Math.cos(4 * th);
    ss += w * Math.sin(4 * th);
  }
  const theta = Math.atan2(ss, sc) / 4;

  const rot = (xy: [number, number]): [number, number] => {
    const c = Math.cos(-theta);
    const s = Math.sin(-theta);
    return [xy[0] * c - xy[1] * s, xy[0] * s + xy[1] * c];
  };
  const unrot = (xy: [number, number]): [number, number] => {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return [xy[0] * c - xy[1] * s, xy[0] * s + xy[1] * c];
  };

  const frame = local.map(rot);
  // Snap each edge to the nearest axis while preserving its projected length.
  const dirs: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const a = frame[i];
    const b = frame[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const horizontal = Math.abs(dx) >= Math.abs(dy);
    dirs.push(horizontal ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dy) || 1]);
  }
  // Build vertices as intersections of consecutive snapped edge lines.
  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const prevDir = dirs[(i - 1 + n) % n];
    const dir = dirs[i];
    const pPrev = frame[(i - 1 + n) % n];
    const p = frame[i];
    const denom = prevDir[0] * dir[1] - prevDir[1] * dir[0];
    if (Math.abs(denom) < 1e-9) {
      out.push(p); // collinear edges: keep the vertex as-is
      continue;
    }
    // pPrev + t*prevDir = p + u*dir
    const dx = p[0] - pPrev[0];
    const dy = p[1] - pPrev[1];
    const t = (dx * dir[1] - dy * dir[0]) / denom;
    out.push([pPrev[0] + t * prevDir[0], pPrev[1] + t * prevDir[1]]);
  }

  const resultLocal = out.map(unrot).map((xy) => fromLocal(proj, xy));
  const resultRing = closeRing(resultLocal);

  const areaBefore = ringAreaM2(pts);
  const areaAfter = ringAreaM2(resultRing);
  const areaChangePct = areaBefore > 0 ? ((areaAfter - areaBefore) / areaBefore) * 100 : 0;
  const maxShift = Math.max(...local.map((xy, i) => Math.hypot(xy[0] - out[i][0], xy[1] - out[i][1])));
  const perimeter = local.reduce((s, xy, i) => s + Math.hypot(xy[0] - local[(i + 1) % n][0], xy[1] - local[(i + 1) % n][1]), 0) || 1;

  const before = meanCornerDeviation(pts);
  const after = meanCornerDeviation(resultRing);
  if (before > 40) {
    return { ring: resultRing, ok: false, reason: "This shape is far from orthogonal — squaring would distort it badly. Straighten or edit its corners manually first.", meanAngleErrorBeforeDeg: before, meanAngleErrorAfterDeg: after, areaChangePct };
  }
  if (Math.abs(areaChangePct) > 45 || maxShift > perimeter * 0.25) {
    return { ring: resultRing, ok: false, reason: "Squaring would move corners too far for this outline.", meanAngleErrorBeforeDeg: before, meanAngleErrorAfterDeg: after, areaChangePct };
  }
  return { ring: resultRing, ok: true, meanAngleErrorBeforeDeg: before, meanAngleErrorAfterDeg: after, areaChangePct };
}

function meanCornerDeviation(ring: Ring): number {
  const pts = openRing(dedupe(ring, 0.05));
  const n = pts.length;
  if (n < 3) return 0;
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const prev = local[(i - 1 + n) % n];
    const cur = local[i];
    const next = local[(i + 1) % n];
    const a1 = Math.atan2(prev[1] - cur[1], prev[0] - cur[0]);
    const a2 = Math.atan2(next[1] - cur[1], next[0] - cur[0]);
    let ang = Math.abs(((a1 - a2) * 180) / Math.PI);
    if (ang > 180) ang = 360 - ang;
    sum += Math.abs(ang - 90);
  }
  return sum / n;
}

export interface CircularizeResult {
  ring: Ring;
  ok: boolean;
  reason?: string;
  fitErrorPct: number;
}

/** Fit a circle through a ring's vertices and redistribute them evenly. */
export function circularizeRing(ring: Ring): CircularizeResult {
  const pts = openRing(dedupe(ring, 0.05));
  const n = pts.length;
  const fail = (reason: string, fitErrorPct = 100): CircularizeResult => ({ ring: closeRing(pts), ok: false, reason, fitErrorPct });
  if (n < 5) return fail("Circularize needs at least 5 vertices.");
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));
  const cx = local.reduce((s, p) => s + p[0], 0) / n;
  const cy = local.reduce((s, p) => s + p[1], 0) / n;
  const radii = local.map((p) => Math.hypot(p[0] - cx, p[1] - cy));
  const r = radii.reduce((s, x) => s + x, 0) / n;
  if (r < 1) return fail("This ring is too small to circularize.");
  const fitErrorPct = (radii.reduce((s, x) => s + Math.abs(x - r), 0) / n / r) * 100;
  if (fitErrorPct > 30) return fail("These vertices do not form anything close to a circle (fit error " + fitErrorPct.toFixed(0) + "%).", fitErrorPct);
  const area = signedAreaM2(pts);
  const dir = area >= 0 ? 1 : -1;
  const startAngle = Math.atan2(local[0][1] - cy, local[0][0] - cx);
  const count = Math.max(n, 8);
  const out: LngLat[] = [];
  for (let i = 0; i < count; i++) {
    const a = startAngle + dir * ((2 * Math.PI * i) / count);
    out.push(fromLocal(proj, [cx + r * Math.cos(a), cy + r * Math.sin(a)]));
  }
  return { ring: closeRing(out), ok: true, fitErrorPct };
}

/* --------------------------------------------------------------------------
 * Alignment to a reference path (vector tracing)
 * ------------------------------------------------------------------------ */

export interface AlignOptions {
  sampleSpacingM?: number;
  searchRadiusM?: number;
  simplifyToleranceM?: number;
  minCoverage?: number;
}

export interface AlignStats {
  baselineMeanOffsetM: number;
  snappedMeanOffsetM: number;
  coverage: number;
  maxShiftM: number;
  vertices: number;
  referenceSegments: number;
}

export interface AlignResult {
  points: LngLat[];
  stats: AlignStats;
  uncertain: boolean;
  reason?: string;
}

/**
 * Align a roughly drawn line to a set of reference polylines (surveyed paths,
 * OSM-cached roads, imported reference geometry). Endpoints are preserved.
 * This is vector tracing: no imagery is invented, and uncertainty is reported
 * when the reference does not clearly support the rough line.
 */
export function alignToReference(rough: LngLat[], referenceLines: LngLat[][], opts: AlignOptions = {}): AlignResult {
  const sampleSpacingM = opts.sampleSpacingM ?? 3;
  const searchRadiusM = opts.searchRadiusM ?? 30;
  const simplifyToleranceM = opts.simplifyToleranceM ?? 1.2;
  const minCoverage = opts.minCoverage ?? 0.75;

  const refSegs = polylineSegments(referenceLines.filter((l) => l.length >= 2));
  const baseStats: AlignStats = { baselineMeanOffsetM: Infinity, snappedMeanOffsetM: 0, coverage: 0, maxShiftM: 0, vertices: rough.length, referenceSegments: refSegs.length };
  if (rough.length < 2) return { points: rough.slice(), stats: baseStats, uncertain: true, reason: "The selected line needs at least two vertices." };
  if (refSegs.length === 0) return { points: rough.slice(), stats: baseStats, uncertain: true, reason: "No reference geometry is available. Load OSM roads or import a reference layer first." };

  const samples = resampleLine(rough, sampleSpacingM);
  let snappedCount = 0;
  let baselineSum = 0;
  let snappedSum = 0;
  let maxShiftM = 0;
  const snapped: Array<LngLat | null> = samples.map((p, i) => {
    if (i === 0 || i === samples.length - 1) return null; // endpoints preserved
    let best: { d: number; point: LngLat } | null = null;
    for (const s of refSegs) {
      const r = distancePointToSegmentM(p, s.a, s.b);
      if (!best || r.distM < best.d) best = { d: r.distM, point: r.point };
    }
    if (!best) return null;
    baselineSum += best.d;
    if (best.d <= searchRadiusM) {
      snappedCount++;
      snappedSum += best.d;
      maxShiftM = Math.max(maxShiftM, haversineM(p, best.point));
      return best.point;
    }
    return null;
  });

  // Moving-average smoothing over snapped points to avoid zig-zag between segments.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < snapped.length - 1; i++) {
      const a = snapped[i - 1];
      const b = snapped[i];
      const c = snapped[i + 1];
      if (a && b && c) snapped[i] = [(a[0] + 2 * b[0] + c[0]) / 4, (a[1] + 2 * b[1] + c[1]) / 4];
    }
  }

  const candidate: LngLat[] = [rough[0]];
  for (let i = 1; i < samples.length - 1; i++) {
    const s = snapped[i];
    if (s) {
      const last = candidate[candidate.length - 1];
      if (haversineM(last, s) >= 0.5) candidate.push(s);
    } else candidate.push(samples[i]);
  }
  candidate.push(rough[rough.length - 1]);
  const simplified = simplifyLine(candidate, simplifyToleranceM);
  const sampledTotal = Math.max(1, samples.length - 2);
  const stats: AlignStats = {
    baselineMeanOffsetM: baselineSum / sampledTotal,
    snappedMeanOffsetM: snappedCount > 0 ? snappedSum / snappedCount : Infinity,
    coverage: snappedCount / sampledTotal,
    maxShiftM,
    vertices: simplified.length,
    referenceSegments: refSegs.length,
  };
  const uncertain = stats.coverage < minCoverage || stats.maxShiftM > searchRadiusM * 1.5;
  const reason = !uncertain ? undefined : stats.coverage < minCoverage
    ? `Only ${(stats.coverage * 100).toFixed(0)}% of the line lies near the reference — part of the reference may be missing.`
    : `Part of the line would move ${Math.round(stats.maxShiftM)} m to reach the reference; that is unusually far.`;
  return { points: simplified, stats, uncertain, reason };
}

/** Point-in-ring test (ray casting; ring may be open or closed). */
export function pointInRing(p: LngLat, ring: Ring): boolean {
  const pts = openRing(ring);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1];
    const xj = pts[j][0], yj = pts[j][1];
    const intersects = yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Ring winding: counter-clockwise (positive signed area) or clockwise. */
export function ringWinding(ring: Ring): "ccw" | "cw" {
  return signedAreaM2(ring) >= 0 ? "ccw" : "cw";
}

/** Reflect points across the line through a and b. */
export function reflectPoints(pts: LngLat[], a: LngLat, b: LngLat): LngLat[] {
  const proj = localProjection(a);
  const A = toLocal(proj, a);
  const B = toLocal(proj, b);
  const dx = B[0] - A[0];
  const dy = B[1] - A[1];
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return pts.slice();
  return pts.map((p) => {
    const P = toLocal(proj, p);
    const t = ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / len2;
    const foot: [number, number] = [A[0] + t * dx, A[1] + t * dy];
    return fromLocal(proj, [2 * foot[0] - P[0], 2 * foot[1] - P[1]]);
  });
}

/** Trim a line between two fractions of its total length (0..1). */
export function trimLine(pts: LngLat[], startFrac: number, endFrac: number): LngLat[] {
  if (pts.length < 2) return pts.slice();
  if (endFrac <= startFrac) return pts.slice();
  const total = lineLengthM(pts);
  if (total <= 0) return pts.slice();
  const startM = Math.max(0, Math.min(1, startFrac)) * total;
  const endM = Math.max(0, Math.min(1, endFrac)) * total;
  const proj = localProjection(centroid(pts));
  const local = pts.map((p) => toLocal(proj, p));
  const out: LngLat[] = [];
  let travelled = 0;
  for (let i = 1; i < local.length; i++) {
    const a = local[i - 1];
    const b = local[i];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (segLen <= 0) continue;
    const segStart = travelled;
    const segEnd = travelled + segLen;
    if (segEnd >= startM && segStart <= endM) {
      const t0 = Math.max(0, (startM - segStart) / segLen);
      const t1 = Math.min(1, (endM - segStart) / segLen);
      if (out.length === 0) out.push(fromLocal(proj, [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0]));
      out.push(fromLocal(proj, [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1]));
    }
    travelled = segEnd;
    if (travelled > endM) break;
  }
  return dedupe(out, 0.05);
}

/** Translate points by metres east/north. */
export function translatePoints(pts: LngLat[], eastM: number, northM: number): LngLat[] {
  const proj = localProjection(pts[0] ?? [0, 0]);
  return pts.map((p) => fromLocal(proj, [toLocal(proj, p)[0] + eastM, toLocal(proj, p)[1] + northM]));
}

/** Shortest bearing of a polyline in degrees (0 = north, 90 = east). */
export function lineBearingDeg(pts: LngLat[]): number {
  if (pts.length < 2) return 0;
  const a = pts[0];
  const b = pts[pts.length - 1];
  const proj = localProjection(a);
  const A = toLocal(proj, a);
  const B = toLocal(proj, b);
  return ((Math.atan2(B[0] - A[0], B[1] - A[1]) * 180) / Math.PI + 360) % 360;
}

/* --------------------------------------------------------------------------
 * Validity
 * ------------------------------------------------------------------------ */

export function segmentIntersection(a: LngLat, b: LngLat, c: LngLat, d: LngLat): LngLat | null {
  const proj = localProjection(a);
  const A = toLocal(proj, a), B = toLocal(proj, b), C = toLocal(proj, c), D = toLocal(proj, d);
  const r = [B[0] - A[0], B[1] - A[1]];
  const s = [D[0] - C[0], D[1] - C[1]];
  const denom = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(denom) < 1e-12) return null;
  const t = ((C[0] - A[0]) * s[1] - (C[1] - A[1]) * s[0]) / denom;
  const u = ((C[0] - A[0]) * r[1] - (C[1] - A[1]) * r[0]) / denom;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return fromLocal(proj, [A[0] + t * r[0], A[1] + t * r[1]]);
}

/** Self-intersections of a ring (adjacent segments excluded; open ring input). */
export function selfIntersections(ring: Ring): LngLat[] {
  const pts = openRing(ring);
  const n = pts.length;
  const out: LngLat[] = [];
  if (n < 4) return out;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      if (j === i || j === (i + 1) % n || (j + 1) % n === i) continue;
      const c = pts[j];
      const d = pts[(j + 1) % n];
      const hit = segmentIntersection(a, b, c, d);
      if (hit) out.push(hit);
    }
  }
  return out;
}

export interface PolyValidity {
  valid: boolean;
  problems: string[];
}

export function polygonValidity(ring: Ring): PolyValidity {
  const problems: string[] = [];
  const open = openRing(ring);
  if (open.length < 3) problems.push("A polygon needs at least 3 distinct vertices.");
  if (ring.length >= 2) {
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Math.abs(first[0] - last[0]) > 1e-9 || Math.abs(first[1] - last[1]) > 1e-9) problems.push("The ring is not closed (first and last vertex differ).");
  }
  for (let i = 1; i < open.length; i++) if (haversineM(open[i - 1], open[i]) < 0.01) { problems.push("Duplicate consecutive vertices."); break; }
  if (selfIntersections(ring).length > 0) problems.push("The outline crosses itself.");
  if (open.length >= 3 && ringAreaM2(open) < 0.5) problems.push("The enclosed area is essentially zero.");
  return { valid: problems.length === 0, problems };
}
