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
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) { textureCache.set(key, null); return null; }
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
  texture.anisotropy = 4;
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
 * Roof geometry
 * ------------------------------------------------------------------------ */

function buildRoofGeometry(model: BuildingModel, footprint: LocalRing[]): THREE.BufferGeometry | null {
  const outer = footprint[0]?.points;
  if (!outer || outer.length < 3) return null;
  const obb = orientedBoundingBox(outer);
  const spec = model.roof;
  const overhang = Math.max(0, spec.overhangM);
  const halfLong = obb.long / 2 + overhang;
  const halfShort = obb.short / 2 + overhang;
  const base = model.heightM;
  const height = Math.max(0.05, spec.heightM);
  const ridgeRotation = (spec.ridgeDirectionDeg * DEG);
  const cosR = Math.cos(ridgeRotation);
  const sinR = Math.sin(ridgeRotation);
  const u: [number, number] = [obb.u[0] * cosR - obb.u[1] * sinR, obb.u[0] * sinR + obb.u[1] * cosR];
  const v: [number, number] = [obb.v[0] * cosR - obb.v[1] * sinR, obb.v[0] * sinR + obb.v[1] * cosR];
  const center = obb.center;
  const point = (a: number, b: number, z: number): [number, number, number] => [
    center[0] + a * u[0] + b * v[0],
    center[1] + a * u[1] + b * v[1],
    z,
  ];
  const positions: number[] = [];
  const uvs: number[] = [];
  const tri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]): void => {
    positions.push(...a, ...b, ...c);
    uvs.push(a[0] * 0.25, a[1] * 0.25, b[0] * 0.25, b[1] * 0.25, c[0] * 0.25, c[1] * 0.25);
  };
  const quad = (a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number]): void => {
    tri(a, b, c);
    tri(a, c, d);
  };
  const A = point(-halfLong, -halfShort, base);
  const B = point(halfLong, -halfShort, base);
  const C = point(halfLong, halfShort, base);
  const D = point(-halfLong, halfShort, base);

  const flatRoof = (): void => {
    const geom = new THREE.BoxGeometry(halfLong * 2, halfShort * 2, Math.max(0.12, spec.thicknessM));
    geom.rotateZ(obb.angle + ridgeRotation);
    geom.translate(center[0], center[1], base + Math.max(0.12, spec.thicknessM) / 2);
    const nonIndexed = geom.toNonIndexed();
    const pos = nonIndexed.getAttribute("position");
    const uv = nonIndexed.getAttribute("uv");
    for (let i = 0; i < pos.count; i++) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      uvs.push(uv ? uv.getX(i) * 0.25 : 0, uv ? uv.getY(i) * 0.25 : 0);
    }
    nonIndexed.dispose();
    geom.dispose();
  };

  if (spec.type === "flat") {
    flatRoof();
  } else if (spec.type === "gable") {
    const R1 = point(-halfLong, 0, base + height);
    const R2 = point(halfLong, 0, base + height);
    quad(A, B, R2, R1);
    quad(C, D, R1, R2);
    tri(B, C, R2);
    tri(D, A, R1);
  } else if (spec.type === "hip") {
    const rl = Math.max(0.5, halfLong - halfShort);
    const R1 = point(-rl, 0, base + height);
    const R2 = point(rl, 0, base + height);
    quad(A, B, R2, R1);
    quad(C, D, R1, R2);
    tri(B, C, R2);
    tri(D, A, R1);
  } else if (spec.type === "pyramid") {
    const apex = point(0, 0, base + height);
    tri(A, B, apex);
    tri(B, C, apex);
    tri(C, D, apex);
    tri(D, A, apex);
  } else if (spec.type === "shed") {
    const C2 = point(halfLong, halfShort, base + height);
    const D2 = point(-halfLong, halfShort, base + height);
    quad(A, B, C2, D2);
    tri(A, D2, D);
    tri(B, C, C2);
  } else if (spec.type === "mansard") {
    const inset = 0.72;
    const midZ = base + height * 0.68;
    const mA = point(-halfLong * inset, -halfShort * inset, midZ);
    const mB = point(halfLong * inset, -halfShort * inset, midZ);
    const mC = point(halfLong * inset, halfShort * inset, midZ);
    const mD = point(-halfLong * inset, halfShort * inset, midZ);
    quad(A, B, mB, mA);
    quad(B, C, mC, mB);
    quad(C, D, mD, mC);
    quad(D, A, mA, mD);
    const rl = Math.max(0.4, halfLong * inset - halfShort * inset);
    const R1 = point(-rl, 0, base + height);
    const R2 = point(rl, 0, base + height);
    quad(mA, mB, R2, R1);
    quad(mC, mD, R1, R2);
    tri(mB, mC, R2);
    tri(mD, mA, R1);
  } else if (spec.type === "curved") {
    const segments = Math.max(3, Math.min(12, Math.round(spec.curveSegments)));
    const rings: Array<[number, number, number][]> = [];
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const y = -halfShort + t * halfShort * 2;
      const z = base + Math.sin(Math.PI * t) * height;
      rings.push([point(-halfLong, y, z), point(halfLong, y, z)]);
    }
    for (let i = 1; i < rings.length; i++) {
      const a = rings[i - 1][0], b = rings[i - 1][1], c = rings[i][1], d = rings[i][0];
      quad(a, b, c, d);
    }
    for (const side of [0, 1]) {
      const x = side === 0 ? -halfLong : halfLong;
      const baseCenter = point(x, 0, base);
      for (let i = 1; i < rings.length; i++) {
        const t0 = (i - 1) / segments;
        const t1 = i / segments;
        const y0 = -halfShort + t0 * halfShort * 2;
        const y1 = -halfShort + t1 * halfShort * 2;
        const z0 = base + Math.sin(Math.PI * t0) * height;
        const z1 = base + Math.sin(Math.PI * t1) * height;
        tri(baseCenter, point(x, y0, z0), point(x, y1, z1));
      }
    }
    // Fascia edges hide gaps between the body top and the curved roof.
    quad(A, B, point(halfLong, -halfShort, base + Math.max(0.15, spec.thicknessM)), point(-halfLong, -halfShort, base + Math.max(0.15, spec.thicknessM)));
    quad(C, D, point(-halfLong, halfShort, base + Math.max(0.15, spec.thicknessM)), point(halfLong, halfShort, base + Math.max(0.15, spec.thicknessM)));
  } else {
    flatRoof();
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
      const geom = boxAt(2.4, 1.8, 1.1, obb.center[0] + obb.u[0] * offset, obb.center[1] + obb.u[1] * offset, model.heightM + 0.55, obb.angle);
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
    }
  });
  return root;
}

/* --------------------------------------------------------------------------
 * Validation + disposal
 * ------------------------------------------------------------------------ */

export function validateModel(model: BuildingModel): string[] {
  const problems: string[] = [];
  if (!Number.isFinite(model.heightM) || model.heightM <= 0) problems.push("Building height must be greater than 0 m.");
  if (model.heightM > 300) problems.push("Building height over 300 m is implausible for this campus.");
  if (!Number.isFinite(model.floors) || model.floors < 1) problems.push("Floor count must be at least 1.");
  if (model.roof.heightM < 0) problems.push("Roof height cannot be negative.");
  if (model.roof.type === "curved" && model.roof.curveSegments < 3) problems.push("Curved roofs need at least 3 segments.");
  if (model.imported && (!model.imported.url || !model.imported.license.trim())) {
    problems.push("An imported model needs a source URL and a licence/attribution.");
  }
  if (model.groundElevationM < -10) problems.push("The model is positioned more than 10 m below ground.");
  return problems;
}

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
