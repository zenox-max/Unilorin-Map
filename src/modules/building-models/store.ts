import type { BuildingModel, ModelVersionEntry } from "./types";
import { MODEL_STORAGE_KEY, MODEL_VERSIONS_KEY, cloneModel } from "./types";

type Listener = () => void;

/**
 * Building model store. Records are keyed by the stable geographic feature
 * ID; model assets are data URLs or same-origin URLs referenced from the
 * record. Version history keeps the last 12 saved models per feature.
 */
export class BuildingModelStore {
  private models = new Map<string, BuildingModel>();
  private versions = new Map<string, ModelVersionEntry[]>();
  private listeners = new Set<Listener>();
  private revision = 0;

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
    return cloneModel(next);
  }

  remove(featureId: string): boolean {
    const had = this.models.delete(featureId);
    if (had) {
      this.persist();
      this.emit();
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
