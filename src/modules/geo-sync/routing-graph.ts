/**
 * Validated pedestrian/vehicle routing graph over published road & footpath
 * segments. This is the in-application routing network: a segment only
 * becomes routable when its connected component is anchored at a real
 * place (endpoint/vertex within tolerance of a place or building), so a
 * random disconnected line an editor drew is never silently navigable.
 *
 * Connectivity (§4): two segments connect when any endpoint of one lies
 * within CONNECT_M of any vertex of the other (covers endpoint→endpoint
 * joins, T-junctions and snapped drawing). Components that touch at least
 * one anchor (place/building centroid) are routable; isolated components
 * are reported as needing review. Access flags filter per mode:
 * foot uses pedestrian access, car uses vehicle access.
 *
 * Live turn-by-turn routing still runs on OSRM (demo or the self-hosted
 * routers rebuilt from the Router rebuild pack); the registry flags when
 * a rebuild is needed instead of pretending the new segment already routes.
 */
import { collectCoords, haversineM, type GeoFeatureLike } from "./taxonomy";

export const CONNECT_M = 20;
export const ANCHOR_M = 25;

export interface RoutableSegment {
  id: string;
  kind: "road" | "path";
  name: string;
  points: [number, number][];
  pedestrian: boolean;
  vehicle: boolean;
}

export interface SegmentReport {
  id: string;
  exists: boolean;
  routableFoot: boolean;
  routableCar: boolean;
  componentSize: number;
  anchored: boolean;
  componentSegments: string[];
}

export interface GraphEvaluation {
  routable: Set<string>;
  needsReview: Set<string>;
  inaccessible: Set<string>;
  componentCount: number;
  componentBySegment: Map<string, number>;
  anchoredComponents: Set<number>;
}

export function segmentFromGeoFeature(f: GeoFeatureLike): RoutableSegment | null {
  if (f.kind !== "road" && f.kind !== "path") return null;
  const points = collectCoords(f.geometry?.coordinates);
  if (points.length < 2) return null;
  const p = (f.properties ?? {}) as Record<string, unknown>;
  return {
    id: f.id,
    kind: f.kind,
    name: typeof p.name === "string" ? p.name : f.id,
    points,
    pedestrian: p.pedestrian !== "no",
    vehicle: p.vehicle === "yes",
  };
}

export class RoutingGraph {
  private readonly segments = new Map<string, RoutableSegment>();
  private anchors: [number, number][] = [];
  private version = 0;
  private cache: Partial<Record<"foot" | "car", GraphEvaluation>> = {};

  private invalidate(): void {
    this.version++;
    this.cache = {};
  }

  setAnchors(points: [number, number][]): void {
    this.anchors = points.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    this.invalidate();
  }

  upsertSegment(segment: RoutableSegment): void {
    this.segments.set(segment.id, segment);
    this.invalidate();
  }

  removeSegment(id: string): void {
    if (this.segments.delete(id)) this.invalidate();
  }

  clear(): void {
    this.segments.clear();
    this.invalidate();
  }

  get size(): number {
    return this.segments.size;
  }

  has(id: string): boolean {
    return this.segments.has(id);
  }

  segmentIds(): string[] {
    return [...this.segments.keys()];
  }

  private evaluateMode(mode: "foot" | "car"): GraphEvaluation {
    const cached = this.cache[mode];
    if (cached) return cached;
    const segs = [...this.segments.values()].filter((s) => (mode === "foot" ? s.pedestrian : s.vehicle));
    const inaccessible = new Set([...this.segments.keys()].filter((id) => !segs.some((s) => s.id === id)));
    // Union-find over segments.
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root)!;
      let cur = x;
      while (parent.get(cur) !== root) {
        const next = parent.get(cur)!;
        parent.set(cur, root);
        cur = next;
      }
      return root;
    };
    for (const s of segs) parent.set(s.id, s.id);
    const near = (a: [number, number][], b: [number, number][]): boolean => {
      for (const p of a) for (const q of b) if (haversineM(p, q) <= CONNECT_M) return true;
      return false;
    };
    for (let i = 0; i < segs.length; i++) {
      for (let j = i + 1; j < segs.length; j++) {
        const a = segs[i], b = segs[j];
        const aEnds: [number, number][] = [a.points[0], a.points[a.points.length - 1]];
        const bEnds: [number, number][] = [b.points[0], b.points[b.points.length - 1]];
        if (near(aEnds, b.points) || near(bEnds, a.points)) {
          const ra = find(a.id), rb = find(b.id);
          if (ra !== rb) parent.set(ra, rb);
        }
      }
    }
    const componentBySegment = new Map<string, number>();
    const components = new Map<string, string[]>();
    for (const s of segs) {
      const root = find(s.id);
      const list = components.get(root) ?? [];
      list.push(s.id);
      components.set(root, list);
    }
    const anchoredComponents = new Set<number>();
    let idx = 0;
    const routable = new Set<string>();
    const needsReview = new Set<string>();
    for (const [root, ids] of components) {
      const compIdx = idx++;
      for (const id of ids) componentBySegment.set(id, compIdx);
      let anchored = false;
      if (this.anchors.length > 0) {
        outer: for (const id of ids) {
          const seg = this.segments.get(id)!;
          for (const pt of seg.points) {
            for (const anchor of this.anchors) {
              if (haversineM(pt, anchor) <= ANCHOR_M) { anchored = true; break outer; }
            }
          }
        }
      }
      if (anchored) {
        anchoredComponents.add(compIdx);
        for (const id of ids) routable.add(id);
      } else {
        for (const id of ids) needsReview.add(id);
      }
      void root;
    }
    const evaluation: GraphEvaluation = {
      routable,
      needsReview,
      inaccessible,
      componentCount: components.size,
      componentBySegment,
      anchoredComponents,
    };
    this.cache[mode] = evaluation;
    return evaluation;
  }

  /** Routable foot/car evaluation of the whole graph (cached per version). */
  evaluate(mode: "foot" | "car" = "foot"): GraphEvaluation {
    return this.evaluateMode(mode);
  }

  reportFor(id: string): SegmentReport {
    const seg = this.segments.get(id);
    if (!seg) {
      return { id, exists: false, routableFoot: false, routableCar: false, componentSize: 0, anchored: false, componentSegments: [] };
    }
    const foot = this.evaluateMode("foot");
    const car = this.evaluateMode("car");
    const compIdx = foot.componentBySegment.get(id);
    const componentSegments = compIdx === undefined
      ? []
      : [...foot.componentBySegment.entries()].filter(([, c]) => c === compIdx).map(([sid]) => sid);
    return {
      id,
      exists: true,
      routableFoot: foot.routable.has(id),
      routableCar: car.routable.has(id),
      componentSize: Math.max(componentSegments.length, 1),
      anchored: compIdx !== undefined ? foot.anchoredComponents.has(compIdx) : false,
      componentSegments,
    };
  }

  summary(): { segments: number; routableFoot: number; routableCar: number; needsReviewFoot: number; components: number; version: number } {
    const foot = this.evaluateMode("foot");
    const car = this.evaluateMode("car");
    return {
      segments: this.segments.size,
      routableFoot: foot.routable.size,
      routableCar: car.routable.size,
      needsReviewFoot: foot.needsReview.size,
      components: foot.componentCount,
      version: this.version,
    };
  }
}
