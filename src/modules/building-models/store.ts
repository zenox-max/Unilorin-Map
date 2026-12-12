import type { BuildingModel, ModelVersionEntry } from "./types";
import { MODEL_STORAGE_KEY, MODEL_VERSIONS_KEY, cloneModel } from "./types";

type Listener = () => void;

/**
 * Building model store. Records are keyed by the stable geographic feature
 * ID; model assets are data URLs or same-origin URLs referenced from the
 * record. Version history keeps the last 12 saved models per feature.
 */
type RemoteSyncFn = (featureId: string, model: BuildingModel | null, versions: ModelVersionEntry[]) => void;

export class BuildingModelStore {
  private models = new Map<string, BuildingModel>();
  private versions = new Map<string, ModelVersionEntry[]>();
  private listeners = new Set<Listener>();
  private revision = 0;
  private remoteSync: RemoteSyncFn | null = null;

  /** Register the authoritative-backend sync (wired by Map Studio, which
   *  owns the API base/token). Local storage remains a cache; the backend
   *  record wins on hydrate when it is newer. */
  setRemoteSync(fn: RemoteSyncFn | null): void {
    this.remoteSync = fn;
  }

  /** Merge backend records into the local cache (newer updatedAt wins).
   *  Returns how many records changed. */
  hydrateRemote(records: Array<{ featureId: string; model: BuildingModel; versions?: ModelVersionEntry[] }>): number {
    let changed = 0;
    for (const rec of records) {
      if (!rec?.model || typeof rec.model.featureId !== "string") continue;
      const local = this.models.get(rec.model.featureId);
      if (!local || String(rec.model.updatedAt) > String(local.updatedAt)) {
        this.models.set(rec.model.featureId, cloneModel(rec.model));
        if (Array.isArray(rec.versions)) this.versions.set(rec.model.featureId, rec.versions.map((v) => ({ ...v, model: cloneModel(v.model) })));
        changed++;
      }
    }
    if (changed > 0) {
      this.persist();
      this.emit();
    }
    return changed;
  }

  private pushRemote(featureId: string, model: BuildingModel | null): void {
    if (!this.remoteSync) return;
    try {
      const versions = (this.versions.get(featureId) ?? []).map((v) => ({ ...v, model: cloneModel(v.model) }));
      this.remoteSync(featureId, model ? cloneModel(model) : null, versions);
    } catch { /* offline — local cache still authoritative for this session */ }
  }

  constructor() {
    this.load();
  }

  private load(): void {
    try {
      const raw = localStorage.getItem(MODEL_STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const m = item as BuildingModel;
          if (m && typeof m.featureId === "string" && typeof m.heightM === "number") this.models.set(m.featureId, m);
        }
      }
    } catch { /* storage unavailable — start empty */ }
    try {
      const raw = localStorage.getItem(MODEL_VERSIONS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === "object") {
        for (const [id, entries] of Object.entries(parsed as Record<string, unknown>)) {
          if (Array.isArray(entries)) this.versions.set(id, entries as ModelVersionEntry[]);
        }
      }
    } catch { /* optional */ }
  }

  private persist(): void {
    try {
      localStorage.setItem(MODEL_STORAGE_KEY, JSON.stringify([...this.models.values()]));
      const versionObj: Record<string, ModelVersionEntry[]> = {};
      for (const [id, entries] of this.versions) versionObj[id] = entries;
      localStorage.setItem(MODEL_VERSIONS_KEY, JSON.stringify(versionObj));
    } catch {
      // Storage full: keep the in-memory model authoritative for this session.
    }
  }

  private emit(): void {
    this.revision++;
    for (const fn of this.listeners) fn();
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getRevision(): number { return this.revision; }
  list(): BuildingModel[] { return [...this.models.values()]; }
  ids(): string[] { return [...this.models.keys()]; }
  get(featureId: string): BuildingModel | undefined {
    const found = this.models.get(featureId);
    return found ? cloneModel(found) : undefined;
  }
  has(featureId: string): boolean { return this.models.has(featureId); }

  save(model: BuildingModel): BuildingModel {
    const previous = this.models.get(model.featureId);
    const next: BuildingModel = {
      ...cloneModel(model),
      version: (previous?.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    if (previous) {
      const entries = this.versions.get(next.featureId) ?? [];
      entries.push({ at: previous.updatedAt, version: previous.version, model: cloneModel(previous) });
      this.versions.set(next.featureId, entries.slice(-12));
    }
    this.models.set(next.featureId, next);
    this.persist();
    this.emit();
    this.pushRemote(next.featureId, next);
    return cloneModel(next);
  }

  remove(featureId: string): boolean {
    const had = this.models.delete(featureId);
    if (had) {
      this.persist();
      this.emit();
      this.pushRemote(featureId, null);
    }
    return had;
  }

  versionsFor(featureId: string): ModelVersionEntry[] {
    return (this.versions.get(featureId) ?? []).map((entry) => ({ ...entry, model: cloneModel(entry.model) }));
  }

  restoreVersion(featureId: string, index: number): BuildingModel | undefined {
    const entries = this.versions.get(featureId) ?? [];
    const entry = entries[index];
    if (!entry) return undefined;
    return this.save(entry.model);
  }

  clear(): void {
    this.models.clear();
    this.versions.clear();
    try {
      localStorage.removeItem(MODEL_STORAGE_KEY);
      localStorage.removeItem(MODEL_VERSIONS_KEY);
    } catch { /* optional */ }
    this.emit();
  }
}

export const buildingModelStore = new BuildingModelStore();
