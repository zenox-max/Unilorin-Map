/**
 * Geographic feature taxonomy — the single source of truth for what a
 * feature is and which application systems depend on it.
 *
 * A feature's standardized metadata is `kind` (place | building | road |
 * path) plus its editor-confirmed `properties.category`. The category may
 * be *suggested* from the feature name/geometry (see suggestCategory) but
 * the editor's confirmed value always wins. Classification turns that
 * metadata into the list of systems that must be synchronized on publish:
 *
 *   place    → authoritative store, map layers, search index, backend
 *   building → … + 3D rendering
 *   road     → authoritative store, map layers, routing graph, backend
 *   path     → authoritative store, map layers, routing graph, backend
 *
 * New kinds/categories only extend these tables — no downstream code
 * changes and no manual registration anywhere else.
 */
export type GeoKind = "place" | "building" | "road" | "path";
export type GeoSystemId =
  | "authoritative-store"
  | "map-layers"
  | "search-index"
  | "buildings-3d"
  | "routing-graph"
  | "backend";

export interface GeoFeatureLike {
  id: string;
  kind: string;
  geometry: { type: string; coordinates: unknown };
  properties?: {
    name?: unknown;
    category?: unknown;
    aliases?: unknown;
    description?: unknown;
    verification?: unknown;
    [key: string]: unknown;
  };
}

export interface GeoClassification {
  kind: GeoKind;
  category: string;
  systems: GeoSystemId[];
  searchable: boolean;
}

export const GEO_KINDS: GeoKind[] = ["place", "building", "road", "path"];

export function isGeoKind(v: unknown): v is GeoKind {
  return typeof v === "string" && (GEO_KINDS as string[]).includes(v);
}

export function collectCoords(value: unknown, out: [number, number][] = []): [number, number][] {
  if (Array.isArray(value) && value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number") {
    out.push([value[0], value[1]]);
  } else if (Array.isArray(value)) {
    value.forEach((x) => collectCoords(x, out));
  }
  return out;
}

export function haversineM(a: [number, number], b: [number, number]): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** Name-keyword → category rules, most specific first. Suggestions only —
 *  the editor confirms or overrides in the inspector. */
const NAME_CATEGORY_RULES: Array<[RegExp, string]> = [
  [/hospital|clinic|medical|health centre|health center|pharmacy/, "health"],
  [/library/, "library"],
  [/mosque|church|cathedral|chapel|worship/, "worship"],
  [/hostel|hall of residence|residence hall/, "hostel"],
  [/restaurant|cafeteria|eatery|food court|fast food|buka/, "restaurant"],
  [/cafe|coffee/, "cafe"],
  [/\bbank\b/, "bank"],
  [/\batm\b/, "atm"],
  [/parking|car park/, "parking"],
  [/bus stop|bus park|motor park|bus station/, "transport"],
  [/stadium|sports|pitch|gymnasium/, "sports"],
  [/lecture|theatre|theater|auditorium/, "lecture_hall"],
  [/laboratory|\blab\b/, "laboratory"],
  [/senate|administration|admin(istrative)?\b|registry/, "administration"],
  [/faculty|school|department|institute/, "faculty"],
  [/security/, "security"],
  [/\bgate\b/, "gate"],
];

const KIND_DEFAULT_CATEGORY: Record<GeoKind, string> = {
  place: "other",
  building: "facility",
  road: "road",
  path: "pedestrian_path",
};

export function inferredCategory(f: GeoFeatureLike): string {
  const name = typeof f.properties?.name === "string" ? f.properties.name.toLowerCase() : "";
  for (const [pattern, category] of NAME_CATEGORY_RULES) {
    if (pattern.test(name)) return category;
  }
  return isGeoKind(f.kind) ? KIND_DEFAULT_CATEGORY[f.kind] : "other";
}

/** The editor-confirmed category: explicit metadata wins, inference fills gaps. */
export function categoryOf(f: GeoFeatureLike): string {
  const c = f.properties?.category;
  return typeof c === "string" && c.trim() ? c.trim() : inferredCategory(f);
}

/**
 * Suggest a category for the editor to confirm. Returns null when the
 * editor already chose a specific category (anything other than the
 * generic placeholders) or when the inference matches it.
 */
export function suggestCategory(f: GeoFeatureLike): string | null {
  const inferred = inferredCategory(f);
  const current = typeof f.properties?.category === "string" ? f.properties.category.trim() : "";
  if (!inferred || inferred === current) return null;
  if (current && current !== "other" && current !== "facility") return null;
  return inferred;
}

export function classifyFeature(f: GeoFeatureLike): GeoClassification {
  const kind: GeoKind = isGeoKind(f.kind) ? f.kind : "place";
  const category = categoryOf(f);
  const verification = typeof f.properties?.verification === "string" ? f.properties.verification : "";
  const searchable = verification !== "rejected" && (kind === "place" || kind === "building");
  const systems: GeoSystemId[] = ["authoritative-store", "map-layers"];
  if (searchable) systems.push("search-index");
  if (kind === "building") systems.push("buildings-3d");
  if (kind === "road" || kind === "path") systems.push("routing-graph");
  systems.push("backend");
  return { kind, category, systems, searchable };
}

export interface FeatureSchemaResult {
  errors: string[];
  warnings: string[];
}

/** Schema validation shared by the publish pipeline (mirrors the backend's
 *  validateFeature rules so local and server behaviour agree). */
export function validateFeatureSchema(f: GeoFeatureLike): FeatureSchemaResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!f || typeof f !== "object") return { errors: ["feature must be an object"], warnings };
  if (typeof f.id !== "string" || !f.id) errors.push("feature.id (string) is required");
  if (!isGeoKind(f.kind)) errors.push("feature.kind must be place|building|road|path");
  const geom = f.geometry;
  if (!geom || typeof geom.type !== "string" || !Array.isArray(geom.coordinates)) {
    errors.push("feature.geometry with type + coordinates is required");
    return { errors, warnings };
  }
  if (!["Point", "LineString", "Polygon", "MultiPolygon"].includes(geom.type)) {
    errors.push(`unsupported geometry type ${geom.type}`);
  }
  const pts = collectCoords(geom.coordinates);
  if (pts.length === 0) errors.push("geometry has no coordinates");
  if (pts.some(([lng, lat]) => !Number.isFinite(lng) || !Number.isFinite(lat) || lng < -180 || lng > 180 || lat < -90 || lat > 90)) {
    errors.push("coordinate out of range");
  }
  if (geom.type === "Polygon") {
    const ring = Array.isArray(geom.coordinates) ? (geom.coordinates[0] as unknown[]) : [];
    if (!Array.isArray(ring) || ring.length < 4) errors.push("polygon needs at least 4 positions (closed ring)");
    else {
      const first = ring[0] as [number, number];
      const last = ring[ring.length - 1] as [number, number];
      if (Array.isArray(first) && Array.isArray(last) && (first[0] !== last[0] || first[1] !== last[1])) {
        errors.push("polygon ring is not closed");
      }
    }
  }
  if (geom.type === "LineString" && pts.length < 2) errors.push("line needs at least 2 points");
  const name = typeof f.properties?.name === "string" ? f.properties.name.trim() : "";
  if ((f.kind === "place" || f.kind === "building") && !name) errors.push("places/buildings require a name");
  if (f.kind === "building" && geom.type !== "Polygon" && geom.type !== "MultiPolygon") {
    warnings.push("building has no footprint polygon — 3D extrusion will use its point location");
  }
  if ((f.kind === "road" || f.kind === "path") && geom.type === "LineString") {
    const props = f.properties ?? {};
    if (props.pedestrian === "no" && props.vehicle === "no") errors.push("both pedestrian and vehicle access are 'no' — not routable");
  }
  return { errors, warnings };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** Content hash for idempotent diffing: re-publishing an unchanged feature
 *  is a no-op, and retries never create duplicate records (stable IDs). */
export function featureContentHash(f: GeoFeatureLike): string {
  const text = stableStringify({ id: f.id, kind: f.kind, geometry: f.geometry, properties: f.properties ?? {} });
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Approximate outer-ring area in m² (equirectangular scaling, campus-accurate). */
export function polygonAreaM2(geometry: { type: string; coordinates: unknown }): number {
  const ring = geometry.type === "Polygon" && Array.isArray(geometry.coordinates)
    ? (geometry.coordinates[0] as [number, number][])
    : geometry.type === "MultiPolygon" && Array.isArray(geometry.coordinates)
      ? ((geometry.coordinates[0] as [number, number][][])?.[0] ?? [])
      : [];
  if (!Array.isArray(ring) || ring.length < 3) return 0;
  const lat0 = (ring[0]?.[1] ?? 0) * Math.PI / 180;
  const kx = Math.cos(lat0) * 111320;
  const ky = 110540;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    sum += x1 * kx * (y2 * ky) - x2 * kx * (y1 * ky);
  }
  return Math.abs(sum / 2);
}

export type HeightSource = "measured" | "estimated" | "from-floors" | "fallback-area";
export interface EffectiveHeight {
  heightM: number;
  source: HeightSource;
}

/**
 * Building height for 3D extrusion, most-trusted first:
 *  1. measured height_m (height_method/height_source marking survey data)
 *  2. estimated height_m recorded by the editor
 *  3. floors (levels × 3.2 m — the same factor the 3D paint uses)
 *  4. documented footprint-area fallback (>1000 m² → 9 m, >400 m² → 6 m,
 *     otherwise 3.5 m), mirroring the places-3d layer paint expression.
 */
export function effectiveBuildingHeight(f: GeoFeatureLike): EffectiveHeight {
  const p = (f.properties ?? {}) as Record<string, unknown>;
  const measured = Number(p.height_m);
  if (Number.isFinite(measured) && measured > 0) {
    const isMeasured = p.height_method === "measured" || p.height_source === "survey";
    return { heightM: measured, source: isMeasured ? "measured" : "estimated" };
  }
  const levels = Number(p.levels);
  if (Number.isFinite(levels) && levels > 0) return { heightM: levels * 3.2, source: "from-floors" };
  const area = polygonAreaM2(f.geometry);
  if (area > 1000) return { heightM: 9, source: "fallback-area" };
  if (area > 400) return { heightM: 6, source: "fallback-area" };
  return { heightM: 3.5, source: "fallback-area" };
}
