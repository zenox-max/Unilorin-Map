/**
 * Shared duplicate-detection service for geographic features.
 *
 * One implementation behind every "possible duplicate" surface:
 * field-survey saves, the Add-a-Place wizard, live OSM merge dedupe and
 * Map Studio validation. Thresholds stay caller-configurable because the
 * surfaces have deliberately different semantics (see each call site);
 * the distance/name maths no longer drifts between them.
 *
 * Nothing here merges or deletes records — callers decide (warn, require
 * acknowledgement, or skip), and server submissions re-check server-side.
 */
import { haversineM, levenshtein, normalizeText } from "./geo-utils";

export type DuplicateCandidate = { id: string; name: string; lng: number; lat: number };

export type NearbyDuplicate = { id: string; name: string; distanceM: number; sameName: boolean };

export type NearbyDuplicateOptions = {
  /** Same-normalised-name matches within this radius (metres, exclusive). */
  sameNameRadiusM?: number;
  /** Any-name matches within this radius (metres, exclusive). */
  anyRadiusM?: number;
  limit?: number;
};

/**
 * Nearby possible duplicates for a candidate point/name.
 * Defaults match the Add-a-Place wizard: same name <100 m, anything <30 m.
 * The field-survey save passes { sameNameRadiusM: 30, anyRadiusM: 0 }.
 */
export function findNearbyDuplicates(
  candidate: { name: string; lng: number; lat: number; excludeId?: string | null },
  pool: DuplicateCandidate[],
  opts: NearbyDuplicateOptions = {},
): NearbyDuplicate[] {
  const sameNameRadiusM = opts.sameNameRadiusM ?? 100;
  const anyRadiusM = opts.anyRadiusM ?? 30;
  const limit = opts.limit ?? 8;
  const nm = normalizeText(candidate.name);
  return pool
    .filter((x) => x.id !== candidate.excludeId)
    .map((x) => ({
      id: x.id,
      name: x.name,
      d: haversineM([candidate.lng, candidate.lat], [x.lng, x.lat]),
      sameName: normalizeText(x.name) === nm,
    }))
    .filter((x) => (x.sameName && x.d < sameNameRadiusM) || x.d < anyRadiusM)
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => ({ id: x.id, name: x.name, distanceM: Math.round(x.d), sameName: x.sameName }));
}

/**
 * OSM-merge duplicate test: exact normalised/compact name match anywhere,
 * or a fuzzy name match (Levenshtein ≤ 2) within 120 m.
 */
export function isDuplicateOfAny(
  candidate: { name: string; lng: number; lat: number },
  pool: DuplicateCandidate[],
): boolean {
  const norm = normalizeText(candidate.name);
  const compact = norm.replace(/ /g, "");
  return pool.some((e) => {
    const en = normalizeText(e.name);
    if (en === norm || en.replace(/ /g, "") === compact) return true;
    const near = haversineM([candidate.lng, candidate.lat], [e.lng, e.lat]) < 120;
    return near && levenshtein(norm, en) <= 2;
  });
}

export type SameNamePair = { aId: string; bId: string; name: string; distanceM: number };

/** All same-normalised-name pairs within `radiusM` (Studio validation). */
export function findSameNamePairs(items: DuplicateCandidate[], radiusM = 50): SameNamePair[] {
  const pairs: SameNamePair[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]!;
      const b = items[j]!;
      if (normalizeText(a.name) !== normalizeText(b.name)) continue;
      const d = haversineM([a.lng, a.lat], [b.lng, b.lat]);
      if (d < radiusM) pairs.push({ aId: a.id, bId: b.id, name: a.name, distanceM: Math.round(d) });
    }
  }
  return pairs;
}
