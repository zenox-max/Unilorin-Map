import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { BuildingModel, FootprintRings, MaterialSpec, RoofType } from "./types";
import { openRing } from "../geometry-engine";

const DEG = Math.PI / 180;

/* --------------------------------------------------------------------------
 * Local projection and footprint helpers
 * ------------------------------------------------------------------------ */

interface LocalRing { points: Array<[number, number]>; }

function projectFootprint(rings: FootprintRings): { origin: [number, number]; rings: LocalRing[] } {
  const outer = openRing(rings[0] ?? []);
  const origin: [number, number] = outer.length > 0
    ? [outer.reduce((s, p) => s + p[0], 0) / outer.length, outer.reduce((s, p) => s + p[1], 0) / outer.length]
    : [0, 0];
  const mx = 111320 * Math.cos((origin[1] * Math.PI) / 180);
  const my = 110540;
  const project = (ring: Array<[number, number]>): LocalRing => ({
    points: openRing(ring).map(([lng, lat]) => [(lng - origin[0]) * mx, (lat - origin[1]) * my] as [number, number]),
  });
  return { origin, rings: rings.filter((r) => r.length >= 3).map(project) };
}

function signedArea2D(points: Array<[number, number]>): number {
  let s = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

function ensureOuterCCW(points: Array<[number, number]>): Array<[number, number]> {
  return signedArea2D(points) >= 0 ? points : [...points].reverse();
}

function pointInRing2D(p: [number, number], ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/* --------------------------------------------------------------------------
 * Materials and procedural textures
 * ------------------------------------------------------------------------ */

const textureCache = new Map<string, THREE.Texture | null>();

function shade(hex: string, amount: number): string {
  const normalized = hex.replace("#", "");
  const num = Number.parseInt(normalized.length === 3 ? normalized.split("").map((c) => c + c).join("") : normalized, 16);
  const r = Math.max(0, Math.min(255, (num >> 16) + amount));
  const g = Math.max(0, Math.min(255, ((num >> 8) & 255) + amount));
  const b = Math.max(0, Math.min(255, (num & 255) + amount));
  return `rgb(${r},${g},${b})`;
}

function makeTexture(spec: MaterialSpec): THREE.Texture | null {
  const key = `${spec.preset}|${spec.color}`;
  if (textureCache.has(key)) return textureCache.get(key) ?? null;
  if (spec.preset === "glass" || spec.preset === "tinted-glass" || spec.preset === "aluminium") {
    textureCache.set(key, null);
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");
  if (!ctx) { textureCache.set(key, null); return null; }
  ctx.scale(4, 4); // draw in the original 128-space; rasterize at 512 for sharper close-ups
  ctx.fillStyle = spec.color;
  ctx.fillRect(0, 0, 128, 128);
  const noise = (count: number, alpha: number, spread: number): void => {
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = `rgba(${Math.random() > 0.5 ? 255 : 0},${Math.random() > 0.5 ? 255 : 0},${Math.random() > 0.5 ? 255 : 0},${alpha})`;
      const s = 1 + Math.random() * spread;
      ctx.fillRect(Math.random() * 128, Math.random() * 128, s, s);
    }
  };
  if (spec.preset === "brick") {
    ctx.strokeStyle = shade(spec.color, -45);
    ctx.lineWidth = 2;
    for (let row = 0; row < 8; row++) {
      const y = row * 16;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(128, y);
      ctx.stroke();
      const offset = row % 2 === 0 ? 0 : 16;
      for (let x = offset; x < 128; x += 32) {
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x, y + 16);
        ctx.stroke();
      }
    }
    noise(180, 0.05, 2);
  } else if (spec.preset === "metal-roof") {
    for (let y = 0; y < 128; y += 16) {
      ctx.fillStyle = shade(spec.color, y % 32 === 0 ? 12 : -14);
      ctx.fillRect(0, y, 128, 6);
    }
    noise(90, 0.04, 1);
  } else if (spec.preset === "ceramic-roof") {
    for (let y = 0; y < 128; y += 20) {
      for (let x = 0; x < 128; x += 20) {
        ctx.fillStyle = shade(spec.color, ((x / 20 + y / 20) % 2 === 0) ? 9 : -9);
        ctx.beginPath();
        ctx.arc(x + 10, y + 18, 12, Math.PI, 2 * Math.PI);
        ctx.fill();
      }
    }
    noise(60, 0.05, 1);
  } else if (spec.preset === "wood") {
    for (let x = 0; x < 128; x += 10) {
      ctx.fillStyle = shade(spec.color, Math.sin(x) * 14);
      ctx.fillRect(x, 0, 5, 128);
    }
  } else if (spec.preset === "stone") {
    for (let y = 0; y < 128; y += 24) {
      for (let x = 0; x < 128; x += 32) {
        ctx.fillStyle = shade(spec.color, ((x + y) / 8) % 3 === 0 ? -16 : Math.random() * 20);
        ctx.fillRect(x + 1, y + 1, 30, 22);
      }
    }
    noise(160, 0.05, 3);
  } else if (spec.preset === "tiles") {
    ctx.strokeStyle = shade(spec.color, -28);
    ctx.lineWidth = 2;
    for (let i = 0; i <= 128; i += 32) {
      ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 128); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(128, i); ctx.stroke();
    }
    noise(60, 0.03, 1);
  } else if (spec.preset === "asphalt") {
    noise(900, 0.12, 2);
  } else if (spec.preset === "plaster") {
    noise(220, 0.035, 2);
  } else {
    noise(320, 0.045, 2);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.repeat.set(spec.textureScale, spec.textureScale);
  textureCache.set(key, texture);
  return texture;
}

const materialCache = new Map<string, THREE.MeshStandardMaterial>();

function getMaterial(spec: MaterialSpec): THREE.MeshStandardMaterial {
  const key = JSON.stringify(spec);
  const cached = materialCache.get(key);
  if (cached) return cached;
  const glass = spec.preset === "glass" || spec.preset === "tinted-glass";
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(spec.color),
    roughness: glass ? Math.min(spec.roughness, 0.18) : spec.roughness,
    metalness: glass ? Math.max(spec.metalness, 0.25) : spec.metalness,
    transparent: spec.opacity < 0.999,
    opacity: spec.opacity,
    side: THREE.FrontSide,
    map: makeTexture(spec),
  });
  if (glass) {
    mat.envMapIntensity = 1.4;
    mat.depthWrite = spec.opacity > 0.9;
  }
  materialCache.set(key, mat);
  return mat;
}

/* --------------------------------------------------------------------------
 * Oriented bounding box for roof placement
 * ------------------------------------------------------------------------ */

interface Obb { center: [number, number]; u: [number, number]; v: [number, number]; long: number; short: number; angle: number; }

function convexHull(points: Array<[number, number]>): Array<[number, number]> {
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length <= 3) return pts;
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Array<[number, number]> = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Array<[number, number]> = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function orientedBoundingBox(points: Array<[number, number]>): Obb {
  const hull = convexHull(points);
  let best: { angle: number; minX: number; maxX: number; minY: number; maxY: number; area: number } | null = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const cos = Math.cos(-angle);
    const sin = Math.sin(-angle);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of hull) {
      const x = p[0] * cos - p[1] * sin;
      const y = p[0] * sin + p[1] * cos;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const area = (maxX - minX) * (maxY - minY);
    if (!best || area < best.area) best = { angle, minX, maxX, minY, maxY, area };
  }
  if (!best) return { center: [0, 0], u: [1, 0], v: [0, 1], long: 1, short: 1, angle: 0 };
  const cx = (best.minX + best.maxX) / 2;
  const cy = (best.minY + best.maxY) / 2;
  const cos = Math.cos(best.angle);
  const sin = Math.sin(best.angle);
  const center: [number, number] = [cx * cos - cy * sin, cx * sin + cy * cos];
  const width = best.maxX - best.minX;
  const depth = best.maxY - best.minY;
  const longAxis: [number, number] = width >= depth ? [cos, sin] : [-sin, cos];
  const shortAxis: [number, number] = width >= depth ? [-sin, cos] : [cos, sin];
  return {
    center,
    u: longAxis,
    v: shortAxis,
    long: Math.max(width, depth),
    short: Math.min(width, depth),
    angle: width >= depth ? best.angle : best.angle + Math.PI / 2,
  };
}

/* --------------------------------------------------------------------------
 * Roof geometry — derived from the ACTUAL footprint rings (source of truth)
 * --------------------------------------------------------------------------
 * Every eave/top ring below is an offset of the mapped footprint ring itself
 * (same vertex count/order, mitred corners), and every cap is triangulated
 * from the footprint polygon with its holes via THREE.ShapeUtils
 * (earcut: concave, irregular and holed polygons supported). The oriented
 * bounding box is used ONLY to size the roof height/ridge direction — never
 * as the roof outline. Multipolygon features reach here one component at a
 * time (see BuildingModelMapLayer.rebuild), so each component keeps its own
 * outline.
 * ------------------------------------------------------------------------ */

type Pt2 = [number, number];
type Pt3 = [number, number, number];

function cleanRing(points: Pt2[]): Pt2[] {
  const out: Pt2[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || Math.abs(last[0] - p[0]) > 1e-9 || Math.abs(last[1] - p[1]) > 1e-9) out.push([p[0], p[1]]);
  }
  if (out.length > 1) {
    const f = out[0], l = out[out.length - 1];
    if (Math.abs(f[0] - l[0]) <= 1e-9 && Math.abs(f[1] - l[1]) <= 1e-9) out.pop();
  }
  return out;
}

/** CCW outer rings / CW holes, so the ring's right-hand side faces away from the building material. */
function normalizeRing(points: Pt2[], wantCCW: boolean): Pt2[] {
  const pts = cleanRing(points);
  if (pts.length < 3) return pts;
  const ccw = signedArea2D(pts) >= 0;
  return ccw === wantCCW ? pts : [...pts].reverse();
}

/**
 * Mitred polygon offset. dist > 0 moves the ring to its right-hand side —
 * outward for a CCW exterior ring, into the void for a CW hole ring.
 * Vertex count and order are preserved (needed for slope correspondence).
 */
function offsetRing(points: Pt2[], dist: number): Pt2[] {
  const n = points.length;
  if (n < 3 || dist === 0) return points.map((p) => [p[0], p[1]] as Pt2);
  const rightNormal = (a: Pt2, b: Pt2): Pt2 => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return [dy / len, -dx / len];
  };
  return points.map((p, i) => {
    const prev = points[(i - 1 + n) % n];
    const next = points[(i + 1) % n];
    const nPrev = rightNormal(prev, p);
    const nNext = rightNormal(p, next);
    const mx = nPrev[0] + nNext[0], my = nPrev[1] + nNext[1];
    const mLen = Math.hypot(mx, my);
    if (mLen < 1e-9) return [p[0] + nNext[0] * dist, p[1] + nNext[1] * dist] as Pt2;
    const dir: Pt2 = [mx / mLen, my / mLen];
    const cosHalf = Math.max(0.35, dir[0] * nNext[0] + dir[1] * nNext[1]);
    const scale = Math.min(2.5, 1 / cosHalf);
    return [p[0] + dir[0] * dist * scale, p[1] + dir[1] * dist * scale] as Pt2;
  });
}

/**
 * Earcut triangulation of a footprint (outer + holes), cached by the ring
 * coordinates so repeated rebuilds of unchanged buildings reuse the faces.
 * Returns index triples into [outer..., hole0..., hole1...].
 */
const triangulationCache = new Map<string, number[][]>();
function triangulateFootprint(rings: Pt2[][]): number[][] | null {
  if (rings.length === 0 || rings[0].length < 3) return null;
  const key = rings.map((r) => r.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(";")).join("|");
  const cached = triangulationCache.get(key);
  if (cached) return cached;
  let faces: number[][] | null = null;
  try {
    const contour = rings[0].map((p) => new THREE.Vector2(p[0], p[1]));
    const holes = rings.slice(1).filter((r) => r.length >= 3).map((r) => r.map((p) => new THREE.Vector2(p[0], p[1])));
    faces = THREE.ShapeUtils.triangulateShape(contour, holes);
  } catch {
    faces = null;
  }
  if (faces && faces.length > 0) {
    if (triangulationCache.size >= 512) triangulationCache.clear();
    triangulationCache.set(key, faces);
  }
  return faces && faces.length > 0 ? faces : null;
}

function buildRoofGeometry(model: BuildingModel, footprint: LocalRing[]): THREE.BufferGeometry | null {
  const rawOuter = footprint[0]?.points;
  if (!rawOuter || rawOuter.length < 3) return null;
  const spec = model.roof;
  const base = model.heightM;
  const height = Math.max(0.05, spec.heightM);
  const thickness = Math.max(0.12, spec.thicknessM);
  const overhang = Math.max(0, Math.min(spec.overhangM, 4));
  const topZ = base + height;

  const outer = normalizeRing(rawOuter, true);
  const holes = footprint.slice(1).map((r) => normalizeRing(r.points, false)).filter((r) => r.length >= 3);
  if (outer.length < 3) return null;

  const obb = orientedBoundingBox(outer);
  const ridgeRotation = spec.ridgeDirectionDeg * DEG;
  const cosR = Math.cos(ridgeRotation), sinR = Math.sin(ridgeRotation);
  const u2: Pt2 = [obb.u[0] * cosR - obb.u[1] * sinR, obb.u[0] * sinR + obb.u[1] * cosR];
  const v2: Pt2 = [obb.v[0] * cosR - obb.v[1] * sinR, obb.v[0] * sinR + obb.v[1] * cosR];
  const centre = obb.center;
  const proj = (p: Pt2, axis: Pt2): number => (p[0] - centre[0]) * axis[0] + (p[1] - centre[1]) * axis[1];
  const extent = (axis: Pt2): [number, number] => {
    let lo = Infinity, hi = -Infinity;
    for (const p of outer) { const t = proj(p, axis); lo = Math.min(lo, t); hi = Math.max(hi, t); }
    return [lo, hi];
  };
  const [uLo, uHi] = extent(u2);
  const [vLo, vHi] = extent(v2);

  // Rings parallel to the footprint: eave (footprint + overhang) and insets.
  const eaveRings: Pt2[][] = [offsetRing(outer, overhang), ...holes.map((h) => offsetRing(h, overhang))];
  const inset = Math.max(1, Math.min(obb.short * 0.45, obb.long * 0.45, Math.max(1.2, height * 0.9)));
  const insetRings = (d: number): Pt2[][] => [offsetRing(outer, -d), ...holes.map((h) => offsetRing(h, -d))];
  const atZ = (rings: Pt2[][], z: number): Pt3[][] => rings.map((r) => r.map((p) => [p[0], p[1], z] as Pt3));

  const positions: number[] = [];
  const uvs: number[] = [];
  const pushPt = (p: Pt3): void => { positions.push(p[0], p[1], p[2]); uvs.push(p[0] * 0.25, p[1] * 0.25); };
  const tri = (a: Pt3, b: Pt3, c: Pt3): void => { pushPt(a); pushPt(b); pushPt(c); };
  const quad = (a: Pt3, b: Pt3, c: Pt3, d: Pt3): void => { tri(a, b, c); tri(a, c, d); };

  /** Vertical fascia from a ring's (possibly sloped) top edge down to the wall top. */
  const skirt = (rings: Pt3[][]): void => {
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const t0 = ring[i], t1 = ring[(i + 1) % ring.length];
        const b0: Pt3 = [t0[0], t0[1], base];
        const b1: Pt3 = [t1[0], t1[1], base];
        tri(t0, b0, b1);
        tri(t0, b1, t1);
      }
    }
  };
  /** Slopes between two corresponding rings (same vertex count/order). */
  const slopes = (lower: Pt3[][], upper: Pt3[][]): void => {
    for (let r = 0; r < Math.min(lower.length, upper.length); r++) {
      const lo = lower[r], up = upper[r];
      for (let i = 0; i < lo.length; i++) {
        const j = (i + 1) % lo.length;
        quad(lo[i], lo[j], up[j], up[i]);
      }
    }
  };
  /** Exact-footprint cap: earcut faces over the given rings, z per vertex. */
  const cap = (rings: Pt3[][]): boolean => {
    const flat: Pt3[] = rings.flat();
    const faces = triangulateFootprint(rings.map((r) => r.map((p) => [p[0], p[1]] as Pt2)));
    if (!faces) return false;
    for (const f of faces) {
      const a = flat[f[0]], b = flat[f[1]], c = flat[f[2]];
      if (!a || !b || !c) continue;
      // Force +Z (upward) winding regardless of source ring orientation.
      const area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (area2 < 0) tri(a, c, b); else tri(a, b, c);
    }
    return true;
  };
  const eave = atZ(eaveRings, base);

  switch (spec.type) {
    case "flat":
    case "custom": {
      const top = atZ(eaveRings, base + thickness);
      cap(top);
      skirt(top);
      break;
    }
    case "hip": {
      const top = atZ(insetRings(inset), topZ);
      slopes(atZ(eaveRings, base), top);
      cap(top);
      skirt(eave);
      break;
    }
    case "mansard": {
      const mid = atZ(insetRings(inset * 0.35), base + height * 0.68);
      const top = atZ(insetRings(inset), topZ);
      slopes(eave, mid);
      slopes(mid, top);
      cap(top);
      break;
    }
    case "gable": {
      const ridgeHalf = Math.max(0, (uHi - uLo) / 2 - inset);
      const ridgeMid = (uLo + uHi) / 2;
      const toRidge = (rings: Pt2[][]): Pt3[][] => rings.map((r) => r.map((p) => {
        const t = Math.max(-ridgeHalf, Math.min(ridgeHalf, proj(p, u2) - ridgeMid));
        const along = ridgeMid + t;
        return [centre[0] + u2[0] * along, centre[1] + u2[1] * along, topZ] as Pt3;
      }));
      slopes(eave, toRidge(insetRings(inset)));
      skirt(eave);
      break;
    }
    case "pyramid": {
      if (holes.length > 0) {
        const top = atZ(insetRings(inset), topZ);
        slopes(atZ(eaveRings, base), top);
        cap(top);
      } else {
        const ring = eave[0];
        const apex: Pt3 = [centre[0], centre[1], topZ];
        for (let i = 0; i < ring.length; i++) tri(ring[i], ring[(i + 1) % ring.length], apex);
      }
      skirt(eave);
      break;
    }
    case "shed": {
      const span = vHi - vLo;
      const sloped: Pt3[][] = eaveRings.map((r) => r.map((p) => {
        const t = span > 1e-6 ? (proj(p, v2) - vLo) / span : 0.5;
        return [p[0], p[1], base + thickness + height * Math.max(0, Math.min(1, t))] as Pt3;
      }));
      cap(sloped);
      skirt(sloped);
      break;
    }
    case "curved": {
      const span = vHi - vLo;
      const segments = Math.max(3, Math.min(12, Math.round(spec.curveSegments)));
      const zAt = (p: Pt2): number => {
        const t = span > 1e-6 ? Math.max(0, Math.min(1, (proj(p, v2) - vLo) / span)) : 0.5;
        return base + Math.sin(Math.PI * t) * height + thickness * 0.5;
      };
      // Densify edges at the barrel's level lines so the curve is carried by
      // real vertices (boundary-only corners would all sit at z = base).
      const densify = (ring: Pt2[]): Pt3[] => {
        const out: Pt3[] = [];
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i], b = ring[(i + 1) % ring.length];
          out.push([a[0], a[1], zAt(a)]);
          if (span <= 1e-6) continue;
          const ta = proj(a, v2), tb = proj(b, v2);
          const hits: number[] = [];
          for (let s = 1; s < segments; s++) {
            const level = vLo + (s / segments) * span;
            if ((level > Math.min(ta, tb) && level < Math.max(ta, tb)) && Math.abs(tb - ta) > 1e-9) hits.push((level - ta) / (tb - ta));
          }
          hits.sort((x, y) => x - y);
          for (const f of hits) {
            const p: Pt2 = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
            out.push([p[0], p[1], zAt(p)]);
          }
        }
        return out;
      };
      const curved: Pt3[][] = eaveRings.map(densify);
      cap(curved);
      skirt(curved);
      break;
    }
    default: {
      const top = atZ(eaveRings, base + thickness);
      cap(top);
      skirt(top);
      break;
    }
  }

  if (positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geom.computeVertexNormals();
  return geom;
}


/* --------------------------------------------------------------------------
 * Facade builder: windows, door, canopy, columns, balconies
 * ------------------------------------------------------------------------ */

interface FacadeBatch {
  frame: THREE.BufferGeometry[];
  glass: THREE.BufferGeometry[];
  door: THREE.BufferGeometry[];
  column: THREE.BufferGeometry[];
  wall: THREE.BufferGeometry[];
}

function boxAt(w: number, d: number, h: number, x: number, y: number, z: number, angle: number): THREE.BufferGeometry {
  const geom = new THREE.BoxGeometry(w, d, h);
  geom.rotateZ(angle);
  geom.translate(x, y, z);
  return geom;
}

function addFacadeDetails(group: THREE.Group, model: BuildingModel, outer: Array<[number, number]>): void {
  if (outer.length < 3) return;
  const batches: FacadeBatch = { frame: [], glass: [], door: [], column: [], wall: [] };
  const edges = outer.map((p, i) => {
    const q = outer[(i + 1) % outer.length];
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const len = Math.hypot(dx, dy);
    const nx = dy / (len || 1);
    const ny = -dx / (len || 1);
    const mid: [number, number] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    const outside = !pointInRing2D([mid[0] + nx * 0.8, mid[1] + ny * 0.8], outer);
    return { p, q, dx, dy, len, nx: outside ? nx : -nx, ny: outside ? ny : -ny, mid, angle: Math.atan2(dy, dx) };
  }).filter((e) => e.len >= 2.5);
  if (edges.length === 0) return;
  const maxLen = Math.max(...edges.map((e) => e.len));
  const longest = edges.reduce((a, b) => (a.len >= b.len ? a : b));

  const spec = model.windows;
  const useEdges = spec.sides === "all" ? edges : spec.sides === "long" ? edges.filter((e) => e.len >= maxLen * 0.6) : [longest];
  if (spec.enabled) {
    const rows = Math.max(1, Math.min(12, Math.round(spec.rows)));
    const floorStep = model.heightM / Math.max(1, model.floors);
    for (const edge of useEdges) {
      const usable = edge.len - 1.4;
      const step = Math.max(0.9, spec.widthM + spec.spacingM);
      const columns = Math.max(1, Math.min(Math.round(spec.columns), Math.floor((usable + spec.spacingM) / step)));
      const total = columns * spec.widthM + (columns - 1) * spec.spacingM;
      const start = -total / 2 + spec.widthM / 2;
      for (let r = 0; r < rows; r++) {
        const zCenter = Math.min(model.heightM - 0.6, spec.sillM + r * floorStep + spec.heightM / 2);
        if (zCenter <= 0.4) continue;
        for (let c = 0; c < columns; c++) {
          const along = start + c * (spec.widthM + spec.spacingM);
          const x = edge.mid[0] + (edge.dx / (edge.len || 1)) * along + edge.nx * 0.08;
          const y = edge.mid[1] + (edge.dy / (edge.len || 1)) * along + edge.ny * 0.08;
          batches.frame.push(boxAt(spec.widthM + 0.14, 0.16, spec.heightM + 0.14, x, y, zCenter, edge.angle));
          batches.glass.push(boxAt(spec.widthM, 0.07, spec.heightM, x + edge.nx * 0.06, y + edge.ny * 0.06, zCenter, edge.angle));
        }
      }
    }
  }

  const door = model.door;
  if (door.enabled) {
    const angle = longest.angle;
    const x = longest.mid[0] + longest.nx * 0.1;
    const y = longest.mid[1] + longest.ny * 0.1;
    batches.door.push(boxAt(door.widthM, 0.2, door.heightM, x, y, door.heightM / 2, angle));
    if (door.canopy) {
      batches.door.push(boxAt(door.widthM + 1.8, 1.6, 0.18, x + longest.nx * 0.5, y + longest.ny * 0.5, door.heightM + 0.35, angle));
    }
    if (door.columns > 0) {
      const count = Math.min(8, Math.max(2, Math.round(door.columns)));
      const spacing = Math.min(longest.len - 1, door.widthM + 1.2);
      for (let i = 0; i < count; i++) {
        const t = count === 1 ? 0 : (i / (count - 1) - 0.5) * spacing;
        const cx = longest.mid[0] + (longest.dx / (longest.len || 1)) * t + longest.nx * 0.75;
        const cy = longest.mid[1] + (longest.dy / (longest.len || 1)) * t + longest.ny * 0.75;
        const geom = new THREE.CylinderGeometry(0.22, 0.24, 3.4, 10);
        geom.rotateX(Math.PI / 2);
        geom.translate(cx, cy, 1.7);
        batches.column.push(geom);
      }
    }
  }

  if (model.components.balconies) {
    const floors = Math.max(1, model.floors);
    const sideEdges = edges.filter((e) => e.len >= maxLen * 0.6);
    for (let f = 1; f < floors; f++) {
      const z = f * (model.heightM / floors) + 0.1;
      for (const edge of sideEdges) {
        const x = edge.mid[0] + edge.nx * 0.75;
        const y = edge.mid[1] + edge.ny * 0.75;
        batches.wall.push(boxAt(3.2, 1.4, 0.16, x, y, z, edge.angle));
        if (model.components.railings) {
          batches.frame.push(boxAt(3.2, 0.06, 0.9, edge.mid[0] + edge.nx * 1.42, edge.mid[1] + edge.ny * 1.42, z + 0.55, edge.angle));
        }
      }
    }
  }

  const addMerged = (geoms: THREE.BufferGeometry[], spec: MaterialSpec, name: string): void => {
    if (geoms.length === 0) return;
    const merged = mergeGeometries(geoms, false);
    for (const g of geoms) g.dispose();
    if (!merged) return;
    const mesh = new THREE.Mesh(merged, getMaterial(spec));
    mesh.name = name;
    mesh.castShadow = true;
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    group.add(mesh);
  };
  addMerged(batches.frame, model.windows.frame, "window-frames");
  addMerged(batches.glass, model.windows.glass, "window-glass");
  addMerged(batches.door, model.door.material, "doors-canopy");
  addMerged(batches.column, model.materials.column, "columns");
  addMerged(batches.wall, model.materials.wall, "balconies");

  if (model.components.rooftopUnits && (model.roof.type === "flat" || model.roof.type === "custom")) {
    const obb = orientedBoundingBox(outer);
    for (let i = 0; i < 2; i++) {
      const offset = (i === 0 ? -0.18 : 0.2) * obb.long;
      const ux = obb.center[0] + obb.u[0] * offset;
      const uy = obb.center[1] + obb.u[1] * offset;
      // Never plant a rooftop unit outside the real footprint (e.g. in the
      // notch of an L-shaped building, where the OBB centre can fall).
      if (!pointInRing2D([ux, uy], outer)) continue;
      const geom = boxAt(2.4, 1.8, 1.1, ux, uy, model.heightM + 0.55, obb.angle);
      const mesh = new THREE.Mesh(geom, getMaterial(model.materials.roof));
      mesh.name = "rooftop-unit";
      mesh.castShadow = true;
    mesh.frustumCulled = false;
      group.add(mesh);
    }
  }
}

/* --------------------------------------------------------------------------
 * Public builder
 * ------------------------------------------------------------------------ */

export interface BuildOptions {
  detail?: "full" | "shell";
}

export function buildBuildingGroup(model: BuildingModel, footprint: FootprintRings, opts: BuildOptions = {}): THREE.Group {
  const group = new THREE.Group();
  group.name = `building-${model.featureId}`;
  group.userData.featureId = model.featureId;
  const projected = projectFootprint(footprint);
  const outer = projected.rings[0]?.points;
  if (!outer || outer.length < 3) {
    group.userData.empty = true;
    return group;
  }
  const ccw = ensureOuterCCW(outer);
  const shape = new THREE.Shape(ccw.map(([x, y]) => new THREE.Vector2(x, y)));
  for (const hole of projected.rings.slice(1)) {
    const path = new THREE.Path([...hole.points].reverse().map(([x, y]) => new THREE.Vector2(x, y)));
    shape.holes.push(path);
  }
  const height = Math.max(1, model.heightM);
  const bodyGeom = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false, curveSegments: 2 });
  bodyGeom.computeVertexNormals();
  const body = new THREE.Mesh(bodyGeom, getMaterial(model.materials.wall));
  body.name = "walls";
  body.castShadow = true;
  body.frustumCulled = false;
  body.receiveShadow = true;
  group.add(body);

  const plinthHeight = 0.55;
  const plinthGeom = new THREE.ExtrudeGeometry(shape, { depth: plinthHeight, bevelEnabled: false, curveSegments: 2 });
  plinthGeom.translate(0, 0, -plinthHeight * 0.45);
  const plinth = new THREE.Mesh(plinthGeom, getMaterial(model.materials.foundation));
  plinth.name = "foundation";
  plinth.receiveShadow = true;
  plinth.frustumCulled = false;
  group.add(plinth);

  const roofGeom = buildRoofGeometry(model, projected.rings);
  if (roofGeom) {
    const roofMat = getMaterial(model.materials.roof).clone();
    roofMat.side = THREE.DoubleSide;
    roofMat.userData.owned = true;
    const roof = new THREE.Mesh(roofGeom, roofMat);
    roof.name = "roof";
    roof.castShadow = true;
    roof.frustumCulled = false;
    roof.receiveShadow = true;
    group.add(roof);
  }
  if (opts.detail !== "shell") {
    addFacadeDetails(group, model, ccw);
  }

  group.position.z = model.groundElevationM;
  group.userData.heightM = height;
  group.userData.origin = projected.origin;
  group.userData.footprintArea = Math.abs(signedArea2D(ccw));
  return group;
}

/* --------------------------------------------------------------------------
 * Imported GLB / GLTF models
 * ------------------------------------------------------------------------ */

export async function loadImportedModel(source: NonNullable<BuildingModel["imported"]>): Promise<THREE.Group> {
  let root: THREE.Group;
  if (source.kind === "obj") {
    const obj = await new OBJLoader().loadAsync(source.url);
    root = obj as THREE.Group;
    // OBJ files have no embedded materials with maps in this pipeline;
    // give untextured meshes a neutral masonry material.
    const fallback = new THREE.MeshStandardMaterial({ color: 0xb9b2a4, roughness: 0.85, metalness: 0.03 });
    root.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (mesh.isMesh) {
        const mat = mesh.material as THREE.Material | THREE.Material[];
        const needsFallback = !mat || (Array.isArray(mat) ? mat.some((m) => !m) : !(mat as THREE.MeshStandardMaterial).map);
        if (needsFallback && !Array.isArray(mat)) mesh.material = fallback;
      }
    });
  } else {
    const gltf = await new GLTFLoader().loadAsync(source.url);
    root = gltf.scene;
  }
  root.name = `imported-${source.name}`;
  // GLTF/OBJ are Y-up; the geographic builder frame is Z-up. Stand the
  // asset up inside a wrapper that then carries the geographic transform.
  const wrapper = new THREE.Group();
  wrapper.name = `imported-wrap-${source.name}`;
  root.rotation.x = Math.PI / 2;
  wrapper.add(root);
  wrapper.scale.setScalar(Math.max(0.1, source.scale));
  wrapper.rotation.z = source.rotationDeg * DEG;
  wrapper.position.z = source.elevationM;
  root = wrapper;
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
      const mats = Array.isArray((obj as THREE.Mesh).material) ? (obj as THREE.Mesh).material as THREE.MeshStandardMaterial[] : [(obj as THREE.Mesh).material as THREE.MeshStandardMaterial];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (std?.map) { std.map.anisotropy = 8; std.map.needsUpdate = true; }
      }
    }
  });
  return root;
}

/* --------------------------------------------------------------------------
 * Validation + disposal
 * ------------------------------------------------------------------------ */

// validateModel lives in ./types (pure, three-free) and is re-exported here
// so existing imports from procedural keep working.
export { validateModel } from "./types";

export function disposeGroup(group: THREE.Group): void {
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) {
      mesh.geometry?.dispose();
      if (Array.isArray(mesh.material)) {
        for (const m of mesh.material) if (m.userData.owned) m.dispose();
      } else if (mesh.material && (mesh.material as THREE.Material).userData.owned) {
        (mesh.material as THREE.Material).dispose();
      }
    }
  });
}

export const ROOF_TYPES: Array<{ id: RoofType; label: string }> = [
  { id: "flat", label: "Flat roof" },
  { id: "gable", label: "Gable roof" },
  { id: "hip", label: "Hip roof" },
  { id: "pyramid", label: "Pyramid roof" },
  { id: "shed", label: "Shed roof" },
  { id: "mansard", label: "Mansard roof" },
  { id: "curved", label: "Curved roof" },
  { id: "custom", label: "Custom / flat infill" },
];
