/**
 * GeographicSyncRegistry — event-driven registration & synchronization.
 *
 * The host application registers *system adapters* (authoritative store,
 * map layers, search index, 3D renderer, routing graph, backend, …; any
 * future module may register more). When a feature is published, the
 * registry classifies it (taxonomy), diffs it by content hash, then runs
 * each applicable adapter as a job with one automatic retry. Adapters are
 * idempotent and keyed by the feature's stable ID, so retries and
 * re-publishes never create duplicates.
 *
 * Per-feature synchronization status is tracked and observable:
 *   draft → validating → published → synchronizing →
 *   synchronized | failed | needs-review
 * A subsystem failure marks the feature Failed (never a silent success);
 * connectors that cannot yet accept a feature (e.g. a disconnected road)
 * mark it Needs review. Status changes are emitted to subscribers and can
 * be snapshotted/restored by the host (localStorage or backend).
 */
import {
  classifyFeature,
  effectiveBuildingHeight,
  featureContentHash,
  suggestCategory,
  validateFeatureSchema,
  type GeoClassification,
  type GeoFeatureLike,
  type GeoSystemId,
} from "./taxonomy";
import { RoutingGraph, segmentFromGeoFeature, type RoutableSegment } from "./routing-graph";

export type { GeoClassification, GeoFeatureLike, GeoSystemId };
export { classifyFeature, effectiveBuildingHeight, featureContentHash, suggestCategory, validateFeatureSchema };

export type SyncStatus =
  | "draft"
  | "validating"
  | "published"
  | "synchronizing"
  | "synchronized"
  | "failed"
  | "needs-review";

export interface SystemResult {
  system: string;
  ok: boolean;
  skipped?: boolean;
  needsReview?: boolean;
  message?: string;
  attempts: number;
}

export interface AdapterResult {
  ok: boolean;
  skipped?: boolean;
  needsReview?: boolean;
  message?: string;
}

export interface SyncContext {
  operation: "publish" | "retry" | "remove";
  classification: GeoClassification;
  registry: GeographicSyncRegistry;
}

export interface GeoSystemAdapter {
  id: string;
  label: string;
  appliesTo(feature: GeoFeatureLike, classification: GeoClassification): boolean;
  sync(feature: GeoFeatureLike, ctx: SyncContext): Promise<AdapterResult> | AdapterResult;
  remove?(feature: GeoFeatureLike, ctx: SyncContext): Promise<AdapterResult> | AdapterResult;
}

export interface FeatureSyncRecord {
  id: string;
  kind: string;
  category: string;
  status: SyncStatus;
  hash: string;
  systems: SystemResult[];
  message?: string;
  attempts: number;
  updatedAt: string;
}

export interface SyncLogEntry {
  at: string;
  level: "info" | "ok" | "warn" | "error";
  featureId?: string;
  text: string;
}

export interface SyncSnapshot {
  records: FeatureSyncRecord[];
  log: SyncLogEntry[];
  routerRebuildNeeded: boolean;
}

type Listener = (registry: GeographicSyncRegistry) => void;

const MAX_ATTEMPTS_PER_SYSTEM = 2;

export class GeographicSyncRegistry {
  readonly routingGraph = new RoutingGraph();
  private readonly systems = new Map<string, GeoSystemAdapter>();
  private readonly records = new Map<string, FeatureSyncRecord>();
  private readonly listeners = new Set<Listener>();
  private logEntries: SyncLogEntry[] = [];
  private routerRebuildNeededFlag = false;

  /* --- taxonomy delegates (single entry point for host code) ---------- */
  classify(f: GeoFeatureLike): GeoClassification { return classifyFeature(f); }
  suggestCategoryFor(f: GeoFeatureLike): string | null { return suggestCategory(f); }
  validateSchema(f: GeoFeatureLike) { return validateFeatureSchema(f); }
  contentHash(f: GeoFeatureLike): string { return featureContentHash(f); }
  effectiveHeight(f: GeoFeatureLike) { return effectiveBuildingHeight(f); }
  segmentFromFeature(f: GeoFeatureLike): RoutableSegment | null { return segmentFromGeoFeature(f); }

  /* --- system registration -------------------------------------------- */
  registerSystem(adapter: GeoSystemAdapter): void {
    if (this.systems.has(adapter.id)) throw new Error(`Geo system '${adapter.id}' is already registered.`);
    this.systems.set(adapter.id, adapter);
    this.addLog("info", `System registered: ${adapter.label} (${adapter.id})`);
    this.notify();
  }

  getSystem(id: string): GeoSystemAdapter | undefined {
    return this.systems.get(id);
  }

  systemIds(): string[] {
    return [...this.systems.keys()];
  }

  /* --- status tracking -------------------------------------------------- */
  getRecord(id: string): FeatureSyncRecord | undefined {
    return this.records.get(id);
  }

  allRecords(): FeatureSyncRecord[] {
    return [...this.records.values()];
  }

  get log(): SyncLogEntry[] {
    return [...this.logEntries];
  }

  get routerRebuildNeeded(): boolean {
    return this.routerRebuildNeededFlag;
  }

  markRouterRebuildNeeded(): void {
    if (!this.routerRebuildNeededFlag) {
      this.routerRebuildNeededFlag = true;
      this.addLog("warn", "OSRM router rebuild needed before live routing uses the latest published roads/paths (use “Download router rebuild pack”).");
      this.notify();
    }
  }

  clearRouterRebuildNeeded(): void {
    if (this.routerRebuildNeededFlag) {
      this.routerRebuildNeededFlag = false;
      this.addLog("ok", "Router rebuild pack downloaded — rebuild pending on the OSRM hosts.");
      this.notify();
    }
  }

  markStatus(f: GeoFeatureLike, status: SyncStatus, message?: string, systems?: SystemResult[]): FeatureSyncRecord {
    const classification = classifyFeature(f);
    const record: FeatureSyncRecord = {
      id: f.id,
      kind: classification.kind,
      category: classification.category,
      status,
      hash: featureContentHash(f),
      systems: systems ?? this.records.get(f.id)?.systems ?? [],
      message,
      attempts: this.records.get(f.id)?.attempts ?? 0,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(f.id, record);
    this.notify();
    return record;
  }

  beginValidation(features: GeoFeatureLike[]): void {
    for (const f of features) this.markStatus(f, "validating");
  }

  /** Register an already-published feature (load-time reconciliation). A
   *  persisted Failed record wins (retry stays available after restart);
   *  otherwise routability decides Synchronized vs Needs review. */
  registerExisting(f: GeoFeatureLike, opts?: { needsReview?: boolean }): FeatureSyncRecord {
    const existing = this.records.get(f.id);
    if (existing && existing.hash === featureContentHash(f) && existing.status !== "synchronized") {
      return existing; // keep failed / needs-review state across restarts
    }
    const classification = classifyFeature(f);
    const needsReview = opts?.needsReview === true;
    const record: FeatureSyncRecord = {
      id: f.id,
      kind: classification.kind,
      category: classification.category,
      status: needsReview ? "needs-review" : "synchronized",
      hash: featureContentHash(f),
      systems: classification.systems.map((s) => ({
        system: s,
        ok: true,
        message: needsReview && s === "routing-graph" ? "Excluded from routing graph (disconnected)" : "Registered on load",
        attempts: 1,
      })),
      message: needsReview ? "Published but excluded from the routing graph (disconnected)" : "Registered from the authoritative published dataset",
      attempts: existing?.attempts ?? 0,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(f.id, record);
    return record;
  }

  /* --- synchronization pipeline ---------------------------------------- */
  async syncFeature(f: GeoFeatureLike, opts?: { operation?: "publish" | "retry"; force?: boolean }): Promise<FeatureSyncRecord> {
    const classification = classifyFeature(f);
    const hash = featureContentHash(f);
    const existing = this.records.get(f.id);
    if (!opts?.force && existing?.status === "synchronized" && existing.hash === hash) {
      this.addLog("info", `"${f.properties?.name ?? f.id}" unchanged — synchronization skipped (idempotent).`, f.id);
      return existing;
    }
    const record: FeatureSyncRecord = {
      id: f.id,
      kind: classification.kind,
      category: classification.category,
      status: "synchronizing",
      hash,
      systems: [],
      attempts: (existing?.attempts ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(f.id, record);
    this.notify();

    const ctx: SyncContext = { operation: opts?.operation ?? "publish", classification, registry: this };
    const results: SystemResult[] = [];
    for (const systemId of classification.systems) {
      const adapter = this.systems.get(systemId);
      if (!adapter) {
        results.push({ system: systemId, ok: false, message: `System '${systemId}' is not registered`, attempts: 0 });
        continue;
      }
      if (!adapter.appliesTo(f, classification)) {
        results.push({ system: systemId, ok: true, skipped: true, message: "Not applicable", attempts: 0 });
        continue;
      }
      let tries = 0;
      let result: SystemResult | null = null;
      while (tries < MAX_ATTEMPTS_PER_SYSTEM) {
        tries++;
        try {
          const r = await adapter.sync(f, ctx);
          result = { system: systemId, ok: r.ok, skipped: r.skipped, needsReview: r.needsReview, message: r.message, attempts: tries };
          break;
        } catch (err) {
          if (tries >= MAX_ATTEMPTS_PER_SYSTEM) {
            result = { system: systemId, ok: false, message: err instanceof Error ? err.message : String(err), attempts: tries };
          }
        }
      }
      results.push(result!);
    }
    const failed = results.filter((r) => !r.ok && !r.skipped);
    const needsReviewSystems = results.filter((r) => r.needsReview);
    record.systems = results;
    record.status = failed.length > 0 ? "failed" : needsReviewSystems.length > 0 ? "needs-review" : "synchronized";
    record.message = failed.length > 0
      ? `Failed: ${failed.map((r) => `${r.system} (${r.message ?? "error"})`).join("; ")}`
      : needsReviewSystems.length > 0
        ? needsReviewSystems.map((r) => r.message ?? `${r.system} needs review`).join("; ")
        : "Synchronized";
    record.updatedAt = new Date().toISOString();
    this.records.set(f.id, record);
    const label = typeof f.properties?.name === "string" && f.properties.name ? f.properties.name : f.id;
    if (record.status === "failed") this.addLog("error", `"${label}": ${record.message}`, f.id);
    else if (record.status === "needs-review") this.addLog("warn", `"${label}": ${record.message}`, f.id);
    else this.addLog("ok", `"${label}" synchronized (${classification.category}).`, f.id);
    this.notify();
    return record;
  }

  async retryFeature(f: GeoFeatureLike): Promise<FeatureSyncRecord> {
    return this.syncFeature(f, { operation: "retry", force: true });
  }

  async removeFeature(f: GeoFeatureLike): Promise<void> {
    const classification = classifyFeature(f);
    const ctx: SyncContext = { operation: "remove", classification, registry: this };
    for (const systemId of classification.systems) {
      const adapter = this.systems.get(systemId);
      if (!adapter?.remove) continue;
      try {
        await adapter.remove(f, ctx);
      } catch (err) {
        this.addLog("warn", `Removal from ${systemId} failed for "${f.id}": ${err instanceof Error ? err.message : String(err)}`, f.id);
      }
    }
    this.records.delete(f.id);
    this.addLog("info", `"${typeof f.properties?.name === "string" && f.properties.name ? f.properties.name : f.id}" removed from every registered system.`, f.id);
    this.notify();
  }

  /* --- persistence (host-owned storage) --------------------------------- */
  snapshot(): SyncSnapshot {
    return {
      records: this.allRecords(),
      log: this.logEntries.slice(-100),
      routerRebuildNeeded: this.routerRebuildNeededFlag,
    };
  }

  restore(snapshot: SyncSnapshot | null | undefined): void {
    if (!snapshot) return;
    if (Array.isArray(snapshot.records)) {
      this.records.clear();
      for (const r of snapshot.records) {
        if (r && typeof r.id === "string" && typeof r.status === "string") this.records.set(r.id, r);
      }
    }
    if (Array.isArray(snapshot.log)) this.logEntries = snapshot.log.slice(-100);
    this.routerRebuildNeededFlag = snapshot.routerRebuildNeeded === true;
  }

  summary(): {
    systems: string[];
    byStatus: Record<SyncStatus, number>;
    failedIds: string[];
    needsReviewIds: string[];
    routerRebuildNeeded: boolean;
    routing: ReturnType<RoutingGraph["summary"]>;
  } {
    const byStatus: Record<SyncStatus, number> = {
      draft: 0, validating: 0, published: 0, synchronizing: 0, synchronized: 0, failed: 0, "needs-review": 0,
    };
    const failedIds: string[] = [];
    const needsReviewIds: string[] = [];
    for (const r of this.records.values()) {
      if (r.status in byStatus) byStatus[r.status]++;
      if (r.status === "failed") failedIds.push(r.id);
      if (r.status === "needs-review") needsReviewIds.push(r.id);
    }
    return {
      systems: this.systemIds(),
      byStatus,
      failedIds,
      needsReviewIds,
      routerRebuildNeeded: this.routerRebuildNeededFlag,
      routing: this.routingGraph.summary(),
    };
  }

  /* --- events ------------------------------------------------------------ */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  addLog(level: SyncLogEntry["level"], text: string, featureId?: string): void {
    this.logEntries.push({ at: new Date().toISOString(), level, featureId, text });
    if (this.logEntries.length > 200) this.logEntries = this.logEntries.slice(-200);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try { listener(this); } catch { /* listeners must not break the pipeline */ }
    }
  }
}
