/** UNILORIN Maps — Standalone Places Manager
 * A separate place management UI that operates independently from Map Studio.
 * Solves the lag issue by providing a lightweight, focused interface for:
 *   - Clicking on places and editing names
 *   - Moving places seamlessly (coordinate input)
 *   - Right-click context menu with useable buttons
 *   - Upload of names and pictures
 *   - Easy backend syncing
 *
 * This module uses the existing backend APIs (/api/studio/features, /api/public/features)
 * and database tables (features, place_profiles, place_media) for authoritative syncing.
 */
import type { StudioFeature } from "./studio";

// --- API helper ------------------------------------------------------------

const API_BASE = ((import.meta.env.VITE_STUDIO_API_URL as string | undefined) || (import.meta.env.VITE_API_URL as string | undefined) || "http://localhost:8787").replace(/\/+$/, "");
/** Same token the main app's login stores — reuse it instead of a separate field. */
const STUDIO_TOKEN_KEY = "unilorin-studio-token-v1";
export function getStudioToken(): string {
  try { return localStorage.getItem(STUDIO_TOKEN_KEY) || ""; } catch { return ""; }
}

/**
 * Fetch all published features from the backend.
 * If no auth token, falls back to the public feed.
 * Returns raw API data that we manually map to StudioFeature.
 */
export async function fetchPublishedFeatures(timeoutMs = 5000): Promise<any[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const url = new URL(`${API_BASE}/api/public/features`);
    url.searchParams.set("perPage", "200");
    // No `credentials`: the API authenticates with bearer tokens, and a
    // credentialed request is rejected by CORS (no allow-credentials header).
    const res = await fetch(url.toString(), { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return data.features || [];
  } catch (e) {
    console.error("Failed to fetch published features (using static fallback):", e);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** Static dataset fallback — same file the map itself loads when the backend is offline. */
export async function fetchStaticFeatures(): Promise<any[]> {
  try {
    const res = await fetch("/places.geojson");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data?.features) ? data.features : [];
  } catch (e) {
    console.error("Failed to fetch static places:", e);
    return [];
  }
}

/**
 * Upsert a single feature (place) to the backend.
 * Requires authentication (studio token).
 */
export async function upsertFeature(feature: StudioFeature, token: string): Promise<{ success: boolean; id: string; error?: string }> {
  try {
    const res = await fetch(`${API_BASE}/api/studio/features/bulk`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ features: [{ id: feature.id, kind: feature.kind, geometry: feature.geometry, properties: feature.properties, source: feature.source }] }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return { success: false, id: feature.id, error: res.status === 401 ? "Not signed in — sign in to the map first (401)" : (err.error || `HTTP ${res.status}`) };
    }
    return { success: true, id: feature.id };
  } catch (e) {
    console.error("Failed to upsert feature:", e);
    return { success: false, id: feature.id, error: e instanceof Error ? e.message : "Network error — is the backend running?" };
  }
}

/**
 * Delete a feature from the backend.
 */
export async function deleteFeature(id: string, token: string): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/api/studio/features/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      console.error("Failed to delete feature:", err);
      return false;
    }
    return true;
  } catch (e) {
    console.error("Failed to delete feature:", e);
    return false;
  }
}

/**
 * Publish selected features (mark as published).
 */
export async function publishFeatures(ids: string[], token: string): Promise<{ published: number; total: number; error?: string }> {
  try {
    const res = await fetch(`${API_BASE}/api/studio/publish`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ ids, label: "Published from Places Manager" }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return { published: 0, total: 0, error: res.status === 401 ? "Not signed in — sign in to the map first (401)" : res.status === 403 ? "Your account lacks the publish permission (403)" : (err.error || `HTTP ${res.status}`) };
    }
    const data = await res.json();
    return { published: data.published || 0, total: data.total || 0 };
  } catch (e) {
    console.error("Failed to publish features:", e);
    return { published: 0, total: 0, error: e instanceof Error ? e.message : "Network error — is the backend running?" };
  }
}

// --- Place model for the manager ------------------------------------------

/** Lightweight place record for the manager UI. */
export type ManagerPlace = {
  id: string;
  name: string;
  category: string;
  coordinates: [number, number];
  description?: string;
  photograph?: string; // storage key or data URL
  aliases: string[];
  verification: "provisional" | "submitted" | "verified" | "rejected";
  /** True if has unsaved local changes */
  dirty: boolean;
  /** Original backend data for diffing */
  originalHash?: string;
  /** Original geometry — reused on sync unless the place was moved, so Polygon footprints aren't flattened to Points. */
  geometry?: StudioFeature["geometry"];
  loadedCoordinates?: [number, number];
  /** Original properties — merged on sync so unrelated fields (campus, levels, centroid…) aren't wiped. */
  rawProperties?: Record<string, unknown>;
};

// --- Context menu ---------------------------------------------------------

/**
 * Position and show a context menu at the given mouse coordinates.
 * Keeps menu within viewport. Calls `onSelect` with the menu item ID when an item is clicked.
 */
export function showContextMenu(
  ev: MouseEvent,
  items: { id: string; label: string; disabled?: boolean }[],
  onSelect: (itemId: string) => void
): void {
  const menu = document.createElement("div");
  menu.className = "studio-context-menu";

  // Calculate position keeping menu within viewport
  const panelWidth = 200;
  let left = ev.pageX;
  let top = ev.pageY;

  // If menu would go off right edge, align left of cursor
  if (ev.pageX + panelWidth > window.innerWidth) {
    left = ev.pageX - panelWidth;
  }
  // If menu would go off bottom edge, align above cursor
  if (ev.pageY + menu.offsetHeight > window.innerHeight) {
    top = ev.pageY - menu.offsetHeight - 10;
  }

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  for (const item of items) {
    const disabled = item.disabled === true;
    const li = document.createElement("div");
    li.className = `studio-context-menu__item${disabled ? " disabled" : ""}`;
    li.textContent = item.label;
    li.style.cursor = disabled ? "default" : "pointer";
    li.style.userSelect = "none";
    li.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!disabled) {
        onSelect(item.id);
      }
      hideContextMenu();
    });
    menu.appendChild(li);
  }

  document.body.appendChild(menu);
  // Hide on click outside
  const onClick = (e: MouseEvent) => {
    if (menu.contains(e.target as Node)) return;
    hideContextMenu();
    document.removeEventListener("click", onClick);
  };
  document.addEventListener("click", onClick, { once: true });
}

/**
 * Hide the context menu if it exists.
 */
export function hideContextMenu(): void {
  const menu = document.querySelector<HTMLElement>(".studio-context-menu");
  if (menu) {
    menu.remove();
  }
}

// ========================================================================
// Main Places Manager
// ========================================================================

/**
 * PlacesManager — standalone UI for managing places independently of Map Studio.
 *
 * Renders a panel with:
 *   - Places list (searchable, filterable)
 *   - Inspector panel for editing selected place
 *   - Right-click context menu
 *   - Sync status badges
 *   - Publish button
 *
 * The panel uses the `.places-manager-panel` CSS class, which is distinct from
 * Map Studio's `.app-panel` class, so it remains accessible when Studio is open.
 */
export class PlacesManager {
  /** Unique panel class to avoid suppression by Map Studio's studio-open state. */
  public static PANEL_CLASS = "places-manager-panel";

  /** The root panel element — public for external toggle access. */
  public panel: HTMLDivElement;

  private listElement: HTMLDivElement;
  private inspectorElement: HTMLDivElement;
  private places: ManagerPlace[] = [];
  private searchQuery = "";
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private selectedPlace: ManagerPlace | null = null;
  private editSnapshot: ManagerPlace | null = null;
  private token: string | null = null;
  private syncBadge: HTMLSpanElement | null = null;
  private originalPlaces: Map<string, ManagerPlace> = new Map();

  /** Simple toast function — shows transient messages at bottom-right. */
  private toastDiv: HTMLDivElement | null = null;

  constructor() {
    // Create the toast container if not already present
    if (!document.querySelector<HTMLElement>(".places-manager-toast")) {
      this.toastDiv = document.createElement("div");
      this.toastDiv.className = "places-manager-toast";
      this.toastDiv.style.cssText = `
        position: fixed; z-index: 50; bottom: calc(var(--status-h, 36px) + 10px); left: 50%;
        transform: translateX(-50%); max-width: min(480px, calc(100vw - 32px));
        background: var(--surface-solid); border: 1px solid var(--border-strong);
        border-radius: var(--radius-pill); padding: var(--space-2) var(--space-4);
        font-size: var(--text-sm); font-weight: 500; box-shadow: var(--shadow-lg);
        opacity: 0; pointer-events: none; transition: opacity var(--ease-smooth) var(--ease-slow);
      `;
      document.body.appendChild(this.toastDiv);
    } else {
      this.toastDiv = document.querySelector<HTMLElement>(".places-manager-toast") as HTMLDivElement;
    }

    this.panel = document.createElement("div");
    this.panel.className = PlacesManager.PANEL_CLASS;
    this.panel.innerHTML = this.render();
    this.panel.hidden = true; // hidden until toggled — never a stray bar in the layout
    document.body.appendChild(this.panel);

    this.listElement = this.panel.querySelector<HTMLElement>(".places-list") as any;
    this.inspectorElement = this.panel.querySelector<HTMLElement>(".inspector-panel") as any;
    this.syncBadge = this.panel.querySelector<HTMLElement>("#syncBadge") as HTMLSpanElement;

    // Wire up events
    this.panel.addEventListener("click", (ev: MouseEvent) => this.handleClick(ev));
    this.panel.addEventListener("contextmenu", (ev: MouseEvent) => this.handleContextMenu(ev));
    this.panel.addEventListener("input", (ev: Event) => this.handleInput(ev));
    this.panel.addEventListener("change", (ev: Event) => this.handleChange(ev));

    // Initial load
    this.loadPlaces();
  }

  /** Render the full panel HTML */
  private render(): string {
    return `
      <div class="app-panel__header">
        <div class="app-panel__title">Places Manager</div>
        <button class="app-panel__close" aria-label="Close places manager">✕</button>
      </div>
      <div class="app-panel__body">
        <div class="places-toolbar">
          <input type="text" class="form-field places-manager__search" placeholder="Search places…" aria-label="Search places">
          <button class="button button--small button--secondary" id="syncBtn">Sync with Backend</button>
          <button class="button button--small button--primary" id="publishBtn" disabled>Publish Selected</button>
          <span id="syncBadge" class="survey-status survey-status--rejected" hidden></span>
        </div>
        <div class="places-list" id="placeList"></div>
        <div class="inspector-panel" id="inspectorPanel" hidden>
          <div class="inspector-panel__header">
            <span class="inspector-panel__title" id="inspectorTitle">Select a place to edit</span>
            <button class="inspector-panel__close" aria-label="Close inspector">✕</button>
          </div>
          <div class="inspector-panel__body" id="inspectorBody">
            <!-- Dynamic inspector content -->
          </div>
          <div class="inspector-panel__actions">
            <button class="button button--primary button--small" id="inspectorSave">Save Changes</button>
            <button class="button button--secondary button--small" id="inspectorCancel">Cancel</button>
          </div>
        </div>
      </div>
    `;
  }

  /** Show a transient toast message. */
  private toast(message: string): void {
    if (!this.toastDiv) return;
    this.toastDiv.textContent = message;
    this.toastDiv.style.opacity = "1" as any;
    this.toastDiv.style.pointerEvents = "auto" as any;
    // Hide after 3 seconds
    setTimeout(() => {
      const div = this.toastDiv!;
      div.style.opacity = "0";
      div.style.pointerEvents = "none";
    }, 3000);
  }

  /** Load places: backend public feed first, static places.geojson when offline/empty. */
  private async loadPlaces(): Promise<void> {
    let features = await fetchPublishedFeatures();
    if (features.length === 0) {
      features = await fetchStaticFeatures();
      if (features.length > 0) console.info(`[places-manager] backend empty/unreachable — loaded ${features.length} places from static dataset`);
    }
    this.places = features.map((f: any) => this.convertApiFeatureToManagerPlace(f));
    this.originalPlaces = new Map(this.places.map(p => [p.id, { ...p, dirty: false, originalHash: undefined }]));
    const publishBtn = this.panel.querySelector<HTMLButtonElement>("#publishBtn");
    if (publishBtn) publishBtn.disabled = this.places.length === 0;
    this.renderList();
    this.updateSyncBadge();
  }

  /** Convert API/static feature to ManagerPlace. Handles both shapes:
   *  backend ({name}) and static places.geojson ({common_name}, Polygon geom, PROVISIONAL status). */
  private convertApiFeatureToManagerPlace(f: any): ManagerPlace {
    const props = f.properties || {};
    const geomCoords = f.geometry?.coordinates;
    let coords: [number, number] = [Number(props.centroid_lng) || Number(props.lng) || 0, Number(props.centroid_lat) || Number(props.lat) || 0];
    if ((!coords[0] && !coords[1]) && Array.isArray(geomCoords)) {
      if (f.geometry.type === "Point" && geomCoords.length >= 2) {
        coords = [Number(geomCoords[0]) || 0, Number(geomCoords[1]) || 0];
      } else if (f.geometry.type === "Polygon" && Array.isArray(geomCoords[0])) {
        const ring = geomCoords[0].slice(0, -1); // drop closing duplicate
        if (ring.length) coords = [ring.reduce((s: number, c: any) => s + Number(c[0] || 0), 0) / ring.length, ring.reduce((s: number, c: any) => s + Number(c[1] || 0), 0) / ring.length];
      }
    }
    const v = typeof props.verification === "string" ? props.verification.toLowerCase() : typeof props.status === "string" ? props.status.toLowerCase() : "";
    return {
      id: String(f.id || props.id || ""),
      name: props.name || props.common_name || props.official_name || props.osm_name || String(f.id || props.id || ""),
      category: props.category || "other",
      coordinates: coords,
      description: props.description || props.review_note || undefined,
      photograph: typeof props.photograph === "string" ? props.photograph : undefined,
      aliases: Array.isArray(props.aliases) ? props.aliases : [props.aliases || ""].filter(Boolean),
      verification: (v === "submitted" || v === "verified" || v === "rejected" ? v : "provisional") as ManagerPlace["verification"],
      dirty: false,
      originalHash: undefined,
      geometry: f.geometry as StudioFeature["geometry"] | undefined,
      loadedCoordinates: [...coords] as [number, number],
      rawProperties: { ...props },
    };
  }

  /** Auth token: explicit override, else the token your map login already stored. */
  private authToken(): string {
    return this.token || getStudioToken();
  }

  /** Build the backend feature for a place, preserving original geometry/properties unless moved/edited. */
  private toStudioFeature(place: ManagerPlace): StudioFeature {
    const moved = !place.loadedCoordinates || place.coordinates[0] !== place.loadedCoordinates[0] || place.coordinates[1] !== place.loadedCoordinates[1];
    return {
      id: place.id,
      kind: "place" as const,
      geometry: moved || !place.geometry ? { type: "Point", coordinates: place.coordinates } : place.geometry,
      properties: {
        ...(place.rawProperties ?? {}),
        name: place.name,
        common_name: place.name,
        category: place.category,
        description: place.description,
        verification: place.verification,
        aliases: place.aliases,
        centroid_lng: place.coordinates[0],
        centroid_lat: place.coordinates[1],
        ...(place.photograph !== undefined && { photograph: place.photograph }),
      } as StudioFeature["properties"],
      source: "places-manager",
      updated_at: new Date().toISOString(),
    };
  }

  /** Places matching the current search query (name, category, aliases, id). */
  private filteredPlaces(): ManagerPlace[] {
    const q = this.searchQuery.trim().toLowerCase();
    if (!q) return this.places;
    return this.places.filter((p) =>
      p.name.toLowerCase().includes(q) ||
      p.category.replace(/_/g, " ").toLowerCase().includes(q) ||
      p.id.toLowerCase().includes(q) ||
      p.aliases.some((a) => a.toLowerCase().includes(q)));
  }

  /** Render the places list using DocumentFragment for efficient DOM updates */
  private renderList(): void {
    const visible = this.filteredPlaces();
    if (this.places.length === 0) {
      this.listElement.innerHTML = `<div class="search-empty">No places found. Backend unreachable and no static dataset loaded — start the backend (docker compose up -d) and reopen.</div>`;
      return;
    }
    if (visible.length === 0) {
      const msg = document.createElement("div");
      msg.className = "search-empty";
      msg.textContent = `No places match “${this.searchQuery.trim()}” (searched ${this.places.length} places). Clear the search to see all.`;
      this.listElement.replaceChildren(msg);
      return;
    }

    const fragment = document.createDocumentFragment();
    if (this.searchQuery.trim()) {
      const count = document.createElement("div");
      count.className = "studio__hint";
      count.style.margin = "var(--space-1) var(--space-2)";
      count.textContent = `${visible.length} of ${this.places.length} places`;
      fragment.appendChild(count);
    }

    visible.map((place) => {
      const row = document.createElement("div");
      row.className = "place-row";
      row.dataset.id = place.id;
      row.style.cssText = `border-color: var(--border); margin: var(--space-1) 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-md); background: var(--surface-elevated); cursor: pointer;`;

      row.innerHTML = `
        <div class="place-row__tile" style="width: 30px; height: 30px; border-radius: var(--radius-sm); background: ${this.categoryColor(place.category)}; flex: 0 0 auto; display: grid; place-items: center; color: #fff; font-size: var(--text-xs); font-weight: 800;">
          ${place.name.substring(0, 2).toUpperCase()}
        </div>
        <div class="place-row__main" style="flex: 1; min-width: 0; display: block;">
          <div class="place-row__name" style="display: block; font-size: var(--text-sm); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
            ${place.name}
          </div>
          <div class="place-row__meta" style="display: block; font-size: var(--text-xs); color: var(--muted); margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
            ${place.category.replace(/_/g, " ")}
          </div>
        </div>
        <div class="place-row__actions" style="display: flex; gap: var(--space-1); flex-wrap: wrap;">
          <button class="place-action button--small" data-action="edit" title="Edit place">✎</button>
          <button class="place-action button--small" data-action="move" title="Move place">📍</button>
          <button class="place-action button--small" data-action="photos" title="Upload photo">🖼️</button>
        </div>
      `;

      return row;
    }).forEach(row => fragment.appendChild(row));

    this.listElement.innerHTML = "";
    this.listElement.appendChild(fragment);

    // Add click handlers for each place row
    this.listElement.querySelectorAll<HTMLElement>(".place-row").forEach((row) => {
      row.addEventListener("click", (ev) => {
        // Don't trigger if click is on a button
        if ((ev.target as HTMLElement).classList.contains("place-action")) return;
        const id = row.dataset.id;
        if (id) this.selectPlace(id);
      });

      row.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        const id = row.dataset.id;
        if (!id) return;
        this.showContextMenu(ev, [
          { id: "edit", label: "Edit" },
          { id: "move", label: "Move" },
          { id: "photos", label: "Upload Photo" },
          { id: "delete", label: "Delete", disabled: false },
        ], (itemId) => this.handleContextAction(id, itemId));
      });
    });
  }

  /** Category color for UI */
  private categoryColor(cat: string): string {
    const colors: Record<string, string> = {
      faculty: "#7c5cd6", administration: "#4f8ff7", "health": "#e11d5c",
      "sports": "#22a06b", "hostel": "#d97706", "food": "#e11d5c", services: "#0891b2",
      "other": "#64748b",
    };
    return colors[cat.toLowerCase()] || "#64748b";
  }

  /** Select a place and show its inspector, optionally focusing a field. */
  private selectPlace(id: string, focus?: "name" | "coords" | "photo"): void {
    const place = this.places.find((p) => p.id === id);
    if (!place) return;

    this.selectedPlace = place;
    // Snapshot so Cancel can undo live field edits (name/category/photo mutate the object)
    this.editSnapshot = { ...place, coordinates: [...place.coordinates] as [number, number], aliases: [...place.aliases] };
    this.renderInspector(place);
    this.panel.querySelector<HTMLElement>("#inspectorPanel")!.hidden = false;
    this.panel.querySelector<HTMLElement>("#placeList")!.hidden = true;
    if (focus === "name") this.panel.querySelector<HTMLInputElement>("#placeNameInput")?.select();
    else if (focus === "coords") this.panel.querySelector<HTMLInputElement>("#placeLng")?.select();
    else if (focus === "photo") this.panel.querySelector<HTMLButtonElement>("#placePhotoBtn")?.click();
  }

  /** Close the inspector, restoring the pre-edit snapshot when cancelling. */
  private closeInspector(restore: boolean): void {
    if (restore && this.selectedPlace && this.editSnapshot) {
      const dirty = this.editSnapshot.dirty;
      Object.assign(this.selectedPlace, this.editSnapshot, { dirty });
    }
    this.selectedPlace = null;
    this.editSnapshot = null;
    this.panel.querySelector<HTMLElement>("#inspectorPanel")!.hidden = true;
    this.panel.querySelector<HTMLElement>("#placeList")!.hidden = false;
    this.renderList();
    this.updateSyncBadge();
  }

  /** What the ✎ / 📍 / 🖼️ row buttons (and right-click menu) actually do. */
  private handleRowAction(id: string, action: string): void {
    if (action === "edit") this.selectPlace(id, "name");
    else if (action === "move") this.selectPlace(id, "coords");
    else if (action === "photos") this.selectPlace(id, "photo");
  }

  /** Render the inspector panel for a place */
  private renderInspector(place: ManagerPlace): void {
    const categoryColors: Record<string, string> = {
      faculty: "#7c5cd6", administration: "#4f8ff7", "health": "#e11d5c",
      "sports": "#22a06b", "hostel": "#d97706", "food": "#e11d5c", services: "#0891b2",
      "other": "#64748b",
    };
    const color = categoryColors[place.category.toLowerCase()] || "#64748b";

    // Render into #inspectorBody ONLY — replacing the whole inspector panel
    // would delete the header and Save/Cancel actions that live outside it.
    const bodyEl = this.panel.querySelector<HTMLElement>("#inspectorBody") ?? this.inspectorElement;
    const titleEl = this.panel.querySelector<HTMLElement>("#inspectorTitle");
    if (titleEl) titleEl.textContent = place.name;
    bodyEl.innerHTML = `
      <div style="display: flex; align-items: center; gap: 8px; margin-bottom: var(--space-3);">
        <div style="width: 30px; height: 30px; border-radius: var(--radius-sm); background: ${color}; flex: 0 0 auto; display: grid; place-items: center; color: #fff; font-size: var(--text-xs); font-weight: 800;">
          ${place.name.substring(0, 2).toUpperCase()}
        </div>
        <div>
          <div class="inspector-panel__title" style="font-size: var(--text-lg); font-weight: 800; letter-spacing: -0.01em; line-height: 1.2;">
            ${place.name}
          </div>
          <div class="inspector-panel__subtitle" style="font-size: var(--text-xs); color: var(--muted); text-transform: capitalize;">
            ${place.category.replace(/_/g, " ")}
          </div>
        </div>
      </div>
      
      <div class="form-field" style="margin-bottom: var(--space-3);">
        <label style="font-size: var(--text-xs); font-weight: 700; color: var(--muted); letter-spacing: 0.04em;">Name</label>
        <input type="text" class="form-field__input" value="${place.name}" id="placeNameInput" style="width: 100%; height: 100%; padding: var(--space-2) var(--space-3); background: var(--surface-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); color: var(--ink);">
      </div>

      <div class="form-field" style="margin-bottom: var(--space-3);">
        <label style="font-size: var(--text-xs); font-weight: 700; color: var(--muted); letter-spacing: 0.04em;">Category</label>
        <select class="form-field" id="placeCategorySelect" style="width: 100%; height: 100%; padding: var(--space-2) var(--space-3); background: var(--surface-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); color: var(--ink);">
          <option value="faculty" ${place.category === "faculty" ? "selected" : ""}>Faculty</option>
          <option value="administration" ${place.category === "administration" ? "selected" : ""}>Administration</option>
          <option value="health" ${place.category === "health" ? "selected" : ""}>Health & Wellbeing</option>
          <option value="sports" ${place.category === "sports" ? "selected" : ""}>Sports & Recreation</option>
          <option value="hostel" ${place.category === "hostel" ? "selected" : ""}>Hostels & Residences</option>
          <option value="food" ${place.category === "food" ? "selected" : ""}>Food & Drink</option>
          <option value="services" ${place.category === "services" ? "selected" : ""}>Services</option>
          <option value="other" ${place.category === "other" ? "selected" : ""}>Other</option>
        </select>
      </div>

      <div class="form-field" style="margin-bottom: var(--space-3);">
        <label style="font-size: var(--text-xs); font-weight: 700; color: var(--muted); letter-spacing: 0.04em;">Description</label>
        <textarea class="form-field" id="placeDescription" rows="3" style="width: 100%; padding: var(--space-2) var(--space-3); background: var(--surface-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); color: var(--ink); resize: vertical;">${place.description || ""}</textarea>
      </div>

      <div class="form-field" style="margin-bottom: var(--space-3);">
        <label style="font-size: var(--text-xs); font-weight: 700; color: var(--muted); letter-spacing: 0.04em;">Verification Status</label>
        <select class="form-field" id="placeVerificationSelect" style="width: 100%; height: 100%; padding: var(--space-2) var(--space-3); background: var(--surface-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); color: var(--ink);">
          <option value="provisional" ${place.verification === "provisional" ? "selected" : ""}>Provisional</option>
          <option value="submitted" ${place.verification === "submitted" ? "selected" : ""}>Submitted</option>
          <option value="verified" ${place.verification === "verified" ? "selected" : ""}>Verified</option>
          <option value="rejected" ${place.verification === "rejected" ? "selected" : ""}>Rejected</option>
        </select>
      </div>

      <div class="form-field" style="margin-bottom: var(--space-3);">
        <label style="font-size: var(--text-xs); font-weight: 700; color: var(--muted); letter-spacing: 0.04em;">Aliases (comma-separated)</label>
        <input type="text" class="form-field" id="placeAliases" value="${place.aliases.join(", ")}" style="width: 100%; padding: var(--space-2) var(--space-3); background: var(--surface-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); color: var(--ink);">
        <div class="studio__hint" style="font-size: var(--text-xs); color: var(--muted); line-height: 1.5; margin-top: 4px;">
          Separate multiple aliases with commas
        </div>
      </div>

      <div class="form-field" style="margin-bottom: var(--space-3);">
        <label style="font-size: var(--text-xs); font-weight: 700; color: var(--muted); letter-spacing: 0.04em;">Coordinates</label>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); margin-top: var(--space-2);">
          <input type="number" class="form-field" id="placeLng" step="0.000001" value="${place.coordinates[0].toFixed(6)}" style="padding: var(--space-2) var(--space-3); background: var(--surface-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); color: var(--ink);" placeholder="Longitude">
          <input type="number" class="form-field" id="placeLat" step="0.000001" value="${place.coordinates[1].toFixed(6)}" style="padding: var(--space-2) var(--space-3); background: var(--surface-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-sm); color: var(--ink);" placeholder="Latitude">
        </div>
        <div class="studio__hint" style="font-size: var(--text-xs); color: var(--muted); line-height: 1.5; margin-top: 4px;">
          Move the place by entering new coordinates. Changes are marked as unsynced.
        </div>
      </div>

      <div class="form-field" style="margin-bottom: var(--space-3);">
        <label style="font-size: var(--text-xs); font-weight: 700; color: var(--muted); letter-spacing: 0.04em;">Photo</label>
        <div id="placePhotoSection">${this.photoSectionHTML(place)}</div>
        <input type="file" id="placePhotoUpload" accept="image/*" style="display: none;">
        <button type="button" class="button button--small button--secondary" style="height: auto; padding: var(--space-1) var(--space-2); font-size: var(--text-xs);" id="placePhotoBtn">${place.photograph ? "Change Image" : "Choose Image"}</button>
        <div class="studio__hint" style="font-size: var(--text-xs); color: var(--muted); line-height: 1.5; margin-top: 4px;">
          Direct upload: saved with the place on Sync (no moderation). JPG/PNG, up to ~12MB.
        </div>
      </div>
    `;

    // Wire up events (fields live in #inspectorBody; Save/Cancel live outside it, in the panel actions)
    const nameInput = bodyEl.querySelector<HTMLInputElement>("#placeNameInput")!;
    const categorySelect = bodyEl.querySelector<HTMLSelectElement>("#placeCategorySelect")!;
    const descTextarea = bodyEl.querySelector<HTMLTextAreaElement>("#placeDescription")!;
    const verificationSelect = bodyEl.querySelector<HTMLSelectElement>("#placeVerificationSelect")!;
    const aliasesInput = bodyEl.querySelector<HTMLInputElement>("#placeAliases")!;
    const lngInput = bodyEl.querySelector<HTMLInputElement>("#placeLng")!;
    const latInput = bodyEl.querySelector<HTMLInputElement>("#placeLat")!;
    this.bindPhotoControls();

    const saveBtn = this.panel.querySelector<HTMLButtonElement>("#inspectorSave");
    const cancelBtn = this.panel.querySelector<HTMLButtonElement>("#inspectorCancel");

    if (saveBtn) saveBtn.onclick = async () => {
      const lng = Number(lngInput.value), lat = Number(latInput.value);
      if (!Number.isFinite(lng) || !Number.isFinite(lat) || lng < -180 || lng > 180 || lat < -90 || lat > 90) {
        this.toast("Coordinates out of range — check longitude/latitude");
        return;
      }
      const ok = await this.savePlace({
        name: nameInput.value.trim(),
        category: categorySelect.value,
        description: descTextarea.value.trim(),
        verification: (verificationSelect.value as "provisional" | "submitted" | "verified" | "rejected"),
        aliases: aliasesInput.value.split(",").map((a: string) => a.trim()).filter((a: string) => a.length > 0),
        coordinates: [lng, lat],
        photograph: this.selectedPlace?.photograph,
      });
      if (ok) this.closeInspector(false);
      // on failure: stay in the inspector so edits aren't lost; savePlace already toasted the reason
    };

    if (cancelBtn) cancelBtn.onclick = () => this.closeInspector(true);
  }

  private photoSectionHTML(place: ManagerPlace): string {
    if (!place.photograph) return `<span style="font-size: var(--text-sm); color: var(--muted);">No photo yet</span>`;
    const safe = place.photograph.replace(/"/g, "&quot;");
    return `<div style="display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-2);"><img src="${safe}" style="width: 80px; height: 56px; border-radius: var(--radius-sm); object-fit: cover; background: var(--surface-elevated);"><span style="font-size: var(--text-sm); color: var(--muted);">Photo present</span></div>`;
  }

  private bindPhotoControls(): void {
    const photoBtn = this.panel.querySelector<HTMLButtonElement>("#placePhotoBtn");
    const photoUpload = this.panel.querySelector<HTMLInputElement>("#placePhotoUpload");
    if (!photoBtn || !photoUpload) return;
    photoBtn.onclick = () => photoUpload.click();
    photoUpload.onchange = () => {
      const file = photoUpload.files?.[0];
      if (!file || !this.selectedPlace) return;
      if (file.size > 12 * 1024 * 1024) { this.toast("Photo too large (max ~12MB)"); return; }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string" || !this.selectedPlace) return;
        this.selectedPlace.photograph = reader.result;
        this.selectedPlace.dirty = true;
        const section = this.panel.querySelector<HTMLElement>("#placePhotoSection");
        if (section && this.selectedPlace) section.innerHTML = this.photoSectionHTML(this.selectedPlace);
        photoBtn.textContent = "Change Image";
        this.updateSyncBadge();
        this.toast(`Photo ready: ${file.name} — press Save/Sync to upload`);
      };
      reader.readAsDataURL(file);
    };
  }

  /** Save place changes to backend. Returns true on success. */
  private async savePlace(changes: {
    name: string;
    category: string;
    description: string;
    verification: "provisional" | "submitted" | "verified" | "rejected";
    aliases: string[];
    coordinates: [number, number];
    photograph?: string | undefined;
  }): Promise<boolean> {
    const place = this.selectedPlace;
    if (!place) return false;
    if (!changes.name) { this.toast("Name can't be empty"); return false; }
    if (!this.authToken()) {
      place.dirty = true;
      this.updateSyncBadge();
      this.toast("Not signed in — sign in to the map first, then Save");
      return false;
    }

    // Apply edits locally first (preserving original geometry/raw props), then push.
    Object.assign(place, { name: changes.name, category: changes.category, description: changes.description, verification: changes.verification, aliases: changes.aliases, coordinates: changes.coordinates });
    if (changes.photograph !== undefined) place.photograph = changes.photograph;

    const result = await upsertFeature(this.toStudioFeature(place), this.authToken());
    if (!result.success) {
      place.dirty = true;
      this.updateSyncBadge();
      this.toast(`Save failed: ${result.error || "unknown error"}`);
      return false;
    }
    place.dirty = false;
    place.loadedCoordinates = [...place.coordinates];
    // NOTE: no loadPlaces() reload — the public feed only returns published
    // features, so a just-saved draft would vanish from the list.
    this.toast(`Saved “${place.name}”`);
    return true;
  }

  /** Update sync badge status */
  private updateSyncBadge(): void {
    // Count dirty (unsynced) places
    const dirtyCount = this.places.filter((p) => p.dirty).length;
    if (this.syncBadge) {
      if (dirtyCount > 0) {
        this.syncBadge.textContent = `${dirtyCount} unsynced`;
        this.syncBadge.style.color = "#ff6b7d";
        this.syncBadge.hidden = false;
      } else {
        this.syncBadge.textContent = "";
        this.syncBadge.hidden = true;
      }
    }
  }

  /** Show the context menu at given coordinates */
  private showContextMenu(ev: MouseEvent, items: { id: string; label: string; disabled?: boolean }[], onSelect: (itemId: string) => void): void {
    const menu = document.createElement("div");
    menu.className = "studio-context-menu";

    // Calculate position keeping menu within viewport
    const panelWidth = 200;
    let left = ev.pageX;
    let top = ev.pageY;

    // If menu would go off right edge, align left of cursor
    if (ev.pageX + panelWidth > window.innerWidth) {
      left = ev.pageX - panelWidth;
    }
    // If menu would go off bottom edge, align above cursor
    if (ev.pageY + menu.offsetHeight > window.innerHeight) {
      top = ev.pageY - menu.offsetHeight - 10;
    }

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    for (const item of items) {
      const disabled = item.disabled === true;
      const li = document.createElement("div");
      li.className = `studio-context-menu__item${disabled ? " disabled" : ""}`;
      li.textContent = item.label;
      li.style.cursor = disabled ? "default" : "pointer";
      li.style.userSelect = "none";
      li.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!disabled) {
          onSelect(item.id);
        }
        hideContextMenu();
      });
      menu.appendChild(li);
    }

    document.body.appendChild(menu);
    // Hide on click outside
    const onClick = (e: MouseEvent) => {
      if (menu.contains(e.target as Node)) return;
      hideContextMenu();
      document.removeEventListener("click", onClick);
    };
    document.addEventListener("click", onClick, { once: true });
  }

  /** Handle right-click context menu */
  private handleContextMenu(ev: MouseEvent): void {
    const target = ev.target as HTMLElement;
    const row = target?.closest<HTMLElement>(".place-row");
    if (!row) return;
    const id = row.dataset.id;
    if (!id) return;

    this.showContextMenu(ev, [
      { id: "edit", label: "Edit", disabled: false },
      { id: "move", label: "Move", disabled: false },
      { id: "photos", label: "Upload Photo", disabled: false },
      { id: "delete", label: "Delete", disabled: false },
    ], (itemId) => this.handleContextAction(id, itemId));
  }

  /** Handle context menu action */
  private handleContextAction(placeId: string, action: string): void {
    const place = this.places.find((p) => p.id === placeId);
    if (!place) return;

    switch (action) {
      case "edit":
        this.selectPlace(placeId);
        break;
      case "move":
        this.selectPlace(placeId, "coords");
        break;
      case "photos":
        this.selectPlace(placeId, "photo");
        break;
      case "delete":
        if (confirm(`Delete place "${place.name}"?`)) {
          const tok = this.authToken();
          if (tok) {
            deleteFeature(placeId, tok).then((deleted) => {
              if (deleted) {
                this.places = this.places.filter((p) => p.id !== placeId);
                this.originalPlaces.delete(placeId);
                this.renderList();
                this.updateSyncBadge();
                this.toast(`Place "${place.name}" deleted`);
              }
            });
          } else {
            this.toast("Authentication required to delete features");
          }
        }
        break;
    }
  }

  /** Handle click events */
  private handleClick(ev: MouseEvent): void {
    const target = ev.target as HTMLElement;

    // Toolbar buttons
    if (target.id === "syncBtn") {
      this.syncWithBackend();
      return;
    }
    if (target.id === "publishBtn") {
      this.publishSelected();
      return;
    }

    // Row action buttons (✎ edit / 📍 move / 🖼️ upload photo)
    const actionBtn = target.closest<HTMLElement>(".place-action");
    if (actionBtn) {
      const row = actionBtn.closest<HTMLElement>(".place-row");
      const id = row?.dataset.id;
      if (id && actionBtn.dataset.action) this.handleRowAction(id, actionBtn.dataset.action);
      return;
    }

    // Inspector close (✕ in inspector header) goes back to the list; panel close hides the panel.
    if (target.classList.contains("inspector-panel__close")) {
      this.closeInspector(true);
      return;
    }
    if (target.classList.contains("app-panel__close")) {
      this.panel.hidden = true;
      return;
    }

    // Place row clicks open the inspector
    if (target.closest(".place-row")) {
      const row = target.closest<HTMLElement>(".place-row");
      const id = row?.dataset.id;
      if (id) this.selectPlace(id);
    }
  }

  /** Handle input events */
  private handleInput(ev: Event): void {
    const target = ev.target as HTMLInputElement;
    if (target.classList.contains("places-manager__search")) {
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        this.searchQuery = target.value;
        this.renderList();
      }, 120);
      return;
    }
    if (target.id === "placeNameInput" || target.id === "placeAliases") {
      // Real-time update of selected place
      if (this.selectedPlace) {
        this.selectedPlace.name = target.value;
      }
    }
  }

  /** Handle change events */
  private handleChange(ev: Event): void {
    const target = ev.target as HTMLInputElement | HTMLSelectElement;

    if (target.id === "placeCategorySelect" || target.id === "placeVerificationSelect") {
      if (this.selectedPlace) {
        this.selectedPlace.category = (target as HTMLSelectElement).value;
      }
    }

    // Photo upload is handled in bindPhotoControls() (onchange) — not here,
    // to avoid double-handling the same change event.
  }

  /** Push every unsynced (dirty) place to the backend. Only successes are marked clean. */
  private async syncWithBackend(): Promise<void> {
    const dirtyPlaces = this.places.filter((p) => p.dirty);
    if (dirtyPlaces.length === 0) {
      this.toast("No unsynced changes");
      return;
    }
    const token = this.authToken();
    if (!token) {
      this.toast("Not signed in — sign in to the map first, then Sync");
      return;
    }
    const syncBtn = this.panel.querySelector<HTMLButtonElement>("#syncBtn");
    if (syncBtn) syncBtn.disabled = true;
    let saved = 0;
    let firstError = "";
    try {
      for (const place of dirtyPlaces) {
        const result = await upsertFeature(this.toStudioFeature(place), token);
        if (result.success) {
          place.dirty = false;
          place.loadedCoordinates = [...place.coordinates];
          saved++;
        } else if (!firstError) {
          firstError = result.error || "sync failed";
        }
      }
    } finally {
      if (syncBtn) syncBtn.disabled = false;
    }
    this.updateSyncBadge();
    this.renderList();
    if (saved > 0 && !firstError) this.toast(`${saved} place(s) synced with backend`);
    else if (saved > 0) this.toast(`${saved} synced, ${dirtyPlaces.length - saved} failed: ${firstError}`);
    else this.toast(`Sync failed: ${firstError}`);
  }

  /** Publish unsynced/edited places (saved drafts become published). */
  private async publishSelected(): Promise<void> {
    const pending = this.places.filter((p) => p.dirty);
    if (pending.length === 0) {
      this.toast("Nothing to publish — edit or move a place first, then Save/Sync");
      return;
    }
    const token = this.authToken();
    if (!token) {
      this.toast("Not signed in — sign in to the map first, then Publish");
      return;
    }
    // Ensure drafts exist in the DB before publishing them
    await this.syncWithBackend();
    const stillDirty = this.places.filter((p) => p.dirty);
    if (stillDirty.length > 0) {
      this.toast(`Publish aborted — ${stillDirty.length} place(s) failed to sync`);
      return;
    }
    const result = await publishFeatures(pending.map((p) => p.id), token);
    if (result.error) this.toast(`Publish failed: ${result.error}`);
    else this.toast(`${result.published} place(s) published`);
  }

  /** Show the panel */
  show(): void {
    this.panel.hidden = false;
    const searchInput = this.panel.querySelector<HTMLElement>(".places-manager__search");
    searchInput?.focus({ preventScroll: true });
  }

  /** Hide the panel (content is kept so reopening is instant) */
  hide(): void {
    this.panel.hidden = true;
    this.selectedPlace = null;
  }

  /** Toggle panel visibility */
  toggle(): void {
    if (this.panel.hidden) this.show();
    else this.hide();
  }
}

/** Convenience initializer */
export function initPlacesManager(): PlacesManager {
  return new PlacesManager();
}