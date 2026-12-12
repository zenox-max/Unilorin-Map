/* ============================================================================
 * UNILORIN Maps — Pedestrian navigation graph
 * ----------------------------------------------------------------------------
 * On-device pathfinding over the same authoritative segments the rest of
 * the app uses (published Studio roads/paths + surveyed paths). This engine
 * exists for the cases the external OSRM service cannot honour: temporary
 * closures, step-free preferences, offline fallback, and multi-stop leg
 * planning. It never invents geometry: routes only traverse real segment
 * vertices, with short connector links (<= LINK_M) mirroring the segment
 * connectivity tolerance used by the geo-sync RoutingGraph validation.
 * ========================================================================== */

import { haversineM, type LngLat } from "../geometry-engine";

export const LINK_M = 12;
export const SNAP_MAX_M = 150;
export const DEFAULT_WALK_SPEED_MPS = 1.4;

export interface NavSegment {
  id: string;
  name: string;
  kind: "road" | "path";
  points: LngLat[];
  roadType?: string;
  surface?: string;
  pedestrian: boolean;
  vehicle: boolean;
  steps?: boolean;
  wheelchair?: string;
}

export interface NavClosure {
  id: string;
  segmentId: string | null;
  label: string;
  kind: "road_closure" | "footpath_closure" | "construction" | "restricted" | "diversion";
  reason: string;
  source: string;
  startsAt: string; // ISO date
  endsAt: string; // ISO date, "" = open-ended
  geometry: LngLat[] | null;
  createdAt: string;
}

export interface NavNode {
  id: string;
  coord: LngLat;
}

export interface NavEdge {
  a: string;
  b: string;
  segmentId: string;
  lengthM: number;
}

export interface NavGraph {
  nodes: Map<string, NavNode>;
  adjacency: Map<string, NavEdge[]>;
  segments: Map<string, NavSegment>;
  stats: { nodes: number; edges: number; segments: number; junctions: number; linkEdges: number };
}

export interface RouteOptions {
  mode: "foot" | "car";
  stepFree?: boolean;
  closures?: NavClosure[];
  nowMs?: number;
  speedMps?: number;
}

export interface NavRoute {
  points: LngLat[];
  distanceM: number;
  durationS: number;
  segmentIds: string[];
  turns: number;
  unverifiedAccessSegments: number;
  source: "local-graph";
}

function nodeKey(p: LngLat): string {
  return `${Math.round(p[0] * 1e5)},${Math.round(p[1] * 1e5)}`;
}

export function isClosureActive(c: NavClosure, nowMs: number): boolean {
  const start = c.startsAt ? Date.parse(c.startsAt) : Number.NEGATIVE_INFINITY;
  const end = c.endsAt ? Date.parse(c.endsAt) : Number.POSITIVE_INFINITY;
  return nowMs >= start && nowMs <= end;
}

export function isClosureExpired(c: NavClosure, nowMs: number): boolean {
  return !!c.endsAt && Date.parse(c.endsAt) < nowMs;
}

function closureBlocksSegment(c: NavClosure, seg: NavSegment): boolean {
  if (c.segmentId && c.segmentId === seg.id) return true;
  if (!c.geometry || c.geometry.length === 0) return false;
  for (const sp of seg.points) {
    for (const cp of c.geometry) {
      if (haversineM(sp, cp) <= 15) return true;
    }
  }
  return false;
}

export function activeBlockingClosures(segments: NavSegment[], closures: NavClosure[], nowMs: number): NavClosure[] {
  return closures.filter((c) => isClosureActive(c, nowMs) && segments.some((s) => closureBlocksSegment(c, s)));
}

function isStepsSegment(seg: NavSegment): boolean {
  return seg.steps === true || seg.roadType === "steps" || seg.wheelchair === "no";
}

export function buildNavGraph(segments: NavSegment[]): NavGraph {
  const nodes = new Map<string, NavNode>();
  const adjacency = new Map<string, NavEdge[]>();
  const segMap = new Map<string, NavSegment>();
  const addNode = (p: LngLat): string => {
    const key = nodeKey(p);
    if (!nodes.has(key)) nodes.set(key, { id: key, coord: [p[0], p[1]] });
    return key;
  };
  const addEdge = (a: string, b: string, segmentId: string): void => {
    if (a === b) return;
    const na = nodes.get(a)!;
    const nb = nodes.get(b)!;
    const lengthM = haversineM(na.coord, nb.coord);
    if (lengthM <= 0) return;
    const list = adjacency.get(a) ?? [];
    list.push({ a, b, segmentId, lengthM });
    adjacency.set(a, list);
    const listB = adjacency.get(b) ?? [];
    listB.push({ a: b, b: a, segmentId, lengthM });
    adjacency.set(b, listB);
  };

  for (const seg of segments) {
    if (!seg || seg.points.length < 2) continue;
    segMap.set(seg.id, seg);
    const ids = seg.points.map(addNode);
    for (let i = 1; i < ids.length; i++) addEdge(ids[i - 1], ids[i], seg.id);
  }

  // Connector links between nearby nodes (mirrors segment connectivity tolerance).
  let linkEdges = 0;
  const coords = [...nodes.values()];
  const cell = 0.0002; // ~22 m buckets
  const buckets = new Map<string, NavNode[]>();
  for (const n of coords) {
    const key = `${Math.floor(n.coord[0] / cell)},${Math.floor(n.coord[1] / cell)}`;
    const arr = buckets.get(key) ?? [];
    arr.push(n);
    buckets.set(key, arr);
  }
  for (const n of coords) {
    const cx = Math.floor(n.coord[0] / cell);
    const cy = Math.floor(n.coord[1] / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const m of buckets.get(`${cx + dx},${cy + dy}`) ?? []) {
          if (m.id <= n.id) continue;
          if (haversineM(n.coord, m.coord) <= LINK_M) {
            addEdge(n.id, m.id, `link:${n.id}|${m.id}`);
            linkEdges++;
          }
        }
      }
    }
  }

  let junctions = 0;
  for (const list of adjacency.values()) {
    if (new Set(list.map((e) => e.segmentId)).size >= 3) junctions++;
  }
  let edgeCount = 0;
  for (const list of adjacency.values()) edgeCount += list.length;
  return {
    nodes,
    adjacency,
    segments: segMap,
    stats: { nodes: nodes.size, edges: edgeCount / 2, segments: segMap.size, junctions, linkEdges },
  };
}

function nearestNode(graph: NavGraph, pt: LngLat): { id: string; distM: number } | null {
  let best: { id: string; distM: number } | null = null;
  for (const n of graph.nodes.values()) {
    const d = haversineM(pt, n.coord);
    if (!best || d < best.distM) best = { id: n.id, distM: d };
  }
  return best && best.distM <= SNAP_MAX_M ? best : null;
}

interface HeapItem { id: string; d: number; }

function dijkstra(
  graph: NavGraph,
  start: string,
  goal: string,
  allowed: (segId: string) => boolean,
  bannedSegments: Set<string>,
): { dist: Map<string, number>; prev: Map<string, { from: string; segId: string }> } | null {
  const dist = new Map<string, number>();
  const prev = new Map<string, { from: string; segId: string }>();
  const heap: HeapItem[] = [{ id: start, d: 0 }];
  dist.set(start, 0);
  const push = (item: HeapItem): void => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (heap[parent].d <= heap[i].d) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  };
  const pop = (): HeapItem | undefined => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let smallest = i;
        if (l < heap.length && heap[l].d < heap[smallest].d) smallest = l;
        if (r < heap.length && heap[r].d < heap[smallest].d) smallest = r;
        if (smallest === i) break;
        [heap[smallest], heap[i]] = [heap[i], heap[smallest]];
        i = smallest;
      }
    }
    return top;
  };
  while (heap.length > 0) {
    const cur = pop()!;
    if (cur.d > (dist.get(cur.id) ?? Infinity)) continue;
    if (cur.id === goal) break;
    for (const e of graph.adjacency.get(cur.id) ?? []) {
      if (bannedSegments.has(e.segmentId)) continue;
      if (!allowed(e.segmentId)) continue;
      const nd = cur.d + e.lengthM;
      if (nd < (dist.get(e.b) ?? Infinity)) {
        dist.set(e.b, nd);
        prev.set(e.b, { from: cur.id, segId: e.segmentId });
        push({ id: e.b, d: nd });
      }
    }
  }
  if (!dist.has(goal)) return null;
  return { dist, prev };
}

function bearingDeg(a: LngLat, b: LngLat): number {
  const dx = (b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180);
  return (Math.atan2(dx, b[1] - a[1]) * 180) / Math.PI;
}

function countTurns(points: LngLat[]): number {
  let turns = 0;
  for (let i = 2; i < points.length; i++) {
    let diff = Math.abs(bearingDeg(points[i - 1], points[i]) - bearingDeg(points[i - 2], points[i - 1])) % 360;
    if (diff > 180) diff = 360 - diff;
    if (diff > 35) turns++;
  }
  return turns;
}

export function findRoute(
  graph: NavGraph,
  from: LngLat,
  to: LngLat,
  opts: RouteOptions,
): (NavRoute & { snappedFromM: number; snappedToM: number }) | null {
  const nowMs = opts.nowMs ?? Date.now();
  const speed = opts.speedMps && opts.speedMps > 0 ? opts.speedMps : DEFAULT_WALK_SPEED_MPS;
  const closures = (opts.closures ?? []).filter((c) => isClosureActive(c, nowMs));
  const blocked = new Set<string>();
  for (const seg of graph.segments.values()) {
    if (closures.some((c) => closureBlocksSegment(c, seg))) blocked.add(seg.id);
  }
  const allowed = (segId: string): boolean => {
    if (blocked.has(segId)) return false;
    if (segId.startsWith("link:")) return true;
    const seg = graph.segments.get(segId);
    if (!seg) return false;
    if (opts.mode === "foot" ? !seg.pedestrian : !seg.vehicle) return false;
    if (opts.stepFree && isStepsSegment(seg)) return false;
    return true;
  };
  const sNode = nearestNode(graph, from);
  const tNode = nearestNode(graph, to);
  if (!sNode || !tNode) return null;
  const res = dijkstra(graph, sNode.id, tNode.id, allowed, new Set());
  if (!res) return null;
  // Reconstruct path (in reverse)
  const revNodes: string[] = [tNode.id];
  const revSegs: string[] = [];
  let cur = tNode.id;
  while (cur !== sNode.id) {
    const p = res.prev.get(cur);
    if (!p) return null;
    revSegs.push(p.segId);
    revNodes.push(p.from);
    cur = p.from;
  }
  revNodes.reverse();
  revSegs.reverse();
  const points: LngLat[] = [[from[0], from[1]]];
  for (const nid of revNodes) {
    const coord = graph.nodes.get(nid)!.coord;
    const last = points[points.length - 1];
    if (haversineM(last, coord) > 0.05) points.push([coord[0], coord[1]]);
  }
  const lastPt = points[points.length - 1];
  if (haversineM(lastPt, to) > 0.05) points.push([to[0], to[1]]);
  const distanceM = res.dist.get(tNode.id)! + sNode.distM + tNode.distM;
  const segmentIds = [...new Set(revSegs.filter((id) => !id.startsWith("link:")))];
  let unverifiedAccessSegments = 0;
  if (opts.stepFree) {
    for (const sid of segmentIds) {
      const seg = graph.segments.get(sid);
      if (seg && !seg.surface && !isStepsSegment(seg) && seg.wheelchair === undefined) unverifiedAccessSegments++;
    }
  }
  return {
    points,
    distanceM,
    durationS: distanceM / speed,
    segmentIds,
    turns: countTurns(points),
    unverifiedAccessSegments,
    source: "local-graph",
    snappedFromM: sNode.distM,
    snappedToM: tNode.distM,
  };
}

/**
 * Alternative routes via segment-diversity search: repeatedly ban one
 * segment of the best route and re-route. Returns distinct routes sorted
 * by distance (fewest when the network offers no real alternative).
 */
export function findAlternatives(
  graph: NavGraph,
  from: LngLat,
  to: LngLat,
  opts: RouteOptions,
  maxRoutes = 3,
): Array<NavRoute & { snappedFromM: number; snappedToM: number }> {
  const first = findRoute(graph, from, to, opts);
  if (!first) return [];
  const found = [first];
  const seen = new Set([first.points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(";")]);
  const nowMs = opts.nowMs ?? Date.now();
  const speed = opts.speedMps && opts.speedMps > 0 ? opts.speedMps : DEFAULT_WALK_SPEED_MPS;
  const closures = (opts.closures ?? []).filter((c) => isClosureActive(c, nowMs));
  const blocked = new Set<string>();
  for (const seg of graph.segments.values()) {
    if (closures.some((c) => closureBlocksSegment(c, seg))) blocked.add(seg.id);
  }
  const allowed = (segId: string): boolean => {
    if (blocked.has(segId)) return false;
    if (segId.startsWith("link:")) return true;
    const seg = graph.segments.get(segId);
    if (!seg) return false;
    if (opts.mode === "foot" ? !seg.pedestrian : !seg.vehicle) return false;
    if (opts.stepFree && isStepsSegment(seg)) return false;
    return true;
  };
  const sNode = nearestNode(graph, from);
  const tNode = nearestNode(graph, to);
  if (!sNode || !tNode) return found;
  for (const banned of first.segmentIds) {
    if (found.length >= maxRoutes) break;
    const res = dijkstra(graph, sNode.id, tNode.id, allowed, new Set([banned]));
    if (!res) continue;
    // Reconstruct quickly by reusing findRoute logic through a banned-set route:
    // (dijkstra result here lacks reconstruction helper, so rebuild points.)
    const revNodes: string[] = [tNode.id];
    let cur = tNode.id;
    let guard = 0;
    while (cur !== sNode.id && guard++ < 100000) {
      const p = res.prev.get(cur);
      if (!p) break;
      revNodes.push(p.from);
      cur = p.from;
    }
    if (cur !== sNode.id) continue;
    revNodes.reverse();
    const points: LngLat[] = [[from[0], from[1]]];
    for (const nid of revNodes) {
      const coord = graph.nodes.get(nid)!.coord;
      if (haversineM(points[points.length - 1], coord) > 0.05) points.push([coord[0], coord[1]]);
    }
    if (haversineM(points[points.length - 1], to) > 0.05) points.push([to[0], to[1]]);
    const sig = points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(";");
    if (seen.has(sig)) continue;
    seen.add(sig);
    const distanceM = res.dist.get(tNode.id)! + sNode.distM + tNode.distM;
    found.push({
      points,
      distanceM,
      durationS: distanceM / speed,
      segmentIds: first.segmentIds.filter((id) => id !== banned),
      turns: countTurns(points),
      unverifiedAccessSegments: first.unverifiedAccessSegments,
      source: "local-graph",
      snappedFromM: sNode.distM,
      snappedToM: tNode.distM,
    });
  }
  return found.sort((a, b) => a.distanceM - b.distanceM);
}

/* --------------------------------------------------------------------------
 * Building entrances (verified only, never fabricated)
 * ------------------------------------------------------------------------ */

export interface EntrancePlace {
  id: string;
  name: string;
  coord: LngLat;
}

export interface EntranceResolution {
  /** Entrance-tagged places that genuinely serve this building. */
  verified: EntrancePlace[];
  /** Nearest footprint-edge point — derived access point, NOT a verified entrance. */
  approximateAccess: EntrancePlace | null;
}

export function resolveEntrances(
  centroid: LngLat,
  footprintPoints: LngLat[] | null,
  entrancePlaces: EntrancePlace[],
): EntranceResolution {
  const scored = entrancePlaces
    .map((e) => {
      const toCentroid = haversineM(e.coord, centroid);
      let toFootprint = Infinity;
      if (footprintPoints) {
        for (const p of footprintPoints) toFootprint = Math.min(toFootprint, haversineM(e.coord, p));
      }
      return { e, toCentroid, toFootprint };
    })
    .filter((s) => s.toCentroid <= 75 || s.toFootprint <= 25)
    .sort((a, b) => Math.min(a.toCentroid, a.toFootprint) - Math.min(b.toCentroid, b.toFootprint));
  let approximateAccess: EntrancePlace | null = null;
  if (scored.length === 0 && footprintPoints && footprintPoints.length > 0) {
    let best: { p: LngLat; d: number } | null = null;
    for (const p of footprintPoints) {
      const d = haversineM(p, centroid);
      if (!best || d < best.d) best = { p, d };
    }
    if (best) approximateAccess = { id: "approx-edge", name: "Building edge (approximate)", coord: best.p };
  }
  return { verified: scored.map((s) => s.e), approximateAccess };
}

/* --------------------------------------------------------------------------
 * Multi-stop ordering (origin fixed first, destination fixed last)
 * ------------------------------------------------------------------------ */

export function optimizeStopOrder<T extends { coord: LngLat }>(
  stops: T[],
  distFn: (a: LngLat, b: LngLat) => number = haversineM,
): T[] {
  if (stops.length <= 2) return stops.slice();
  const middle = stops.slice(1, -1);
  if (middle.length <= 1) return stops.slice();
  const head = stops[0];
  const tail = stops[stops.length - 1];
  // Nearest-neighbour construction
  const remaining = middle.slice();
  const order: T[] = [];
  let cur = head;
  while (remaining.length > 0) {
    let bi = 0;
    let bd = Infinity;
    remaining.forEach((s, i) => {
      const d = distFn(cur.coord, s.coord);
      if (d < bd) { bd = d; bi = i; }
    });
    cur = remaining.splice(bi, 1)[0];
    order.push(cur);
  }
  const totalOf = (seq: T[]): number => {
    let total = distFn(head.coord, seq[0].coord);
    for (let i = 1; i < seq.length; i++) total += distFn(seq[i - 1].coord, seq[i].coord);
    total += distFn(seq[seq.length - 1].coord, tail.coord);
    return total;
  };
  // 2-opt improvement on the middle sequence
  let improved = true;
  let best = totalOf(order);
  while (improved) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const candidate = order.slice();
        const seg = candidate.splice(i, j - i + 1).reverse();
        candidate.splice(i, 0, ...seg);
        const t = totalOf(candidate);
        if (t < best - 0.5) {
          order.splice(0, order.length, ...candidate);
          best = t;
          improved = true;
        }
      }
    }
  }
  return [head, ...order, tail];
}

export function estimateDurationS(distanceM: number, speedMps: number = DEFAULT_WALK_SPEED_MPS): number {
  return distanceM / Math.max(0.3, speedMps);
}
