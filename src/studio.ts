import type { ModalAction, Place, ServerUser, SurveyPath, SurveyStatus } from "./application";
/* Map Studio — lazily loaded chunk (dynamic import on first open).
   Shared app state/functions are injected via initStudio(ctx) from
   application.ts — no circular static import. Leaf utilities use the same
   direct imports as the app. */
import * as maplibregl from "maplibre-gl";;
import type { GeographicSyncRegistry, GeoSystemAdapter } from "./modules/geo-sync/sync-registry";;
import {
  alignToReference, circularizeRing, closestPointOnPolyline, ensureWinding, extendLine,
  joinLines, offsetLine, openRing as geoOpenRing, pointInRing as geoPointInRing,
  polygonAreaM2 as geoPolygonAreaM2, polygonValidity as geoPolygonValidity, reflectPoints,
  resampleLine, reverseLine, rotatePoints, segmentIntersection as geoSegmentIntersection,
  simplifyLine, smoothLine, squareRing, straightenLine, translatePoints, trimLine,
  type LngLat as GeoLngLat,
} from "./modules/geometry-engine";;
import { haversineM } from "./core/geo-utils";
import { findSameNamePairs, type DuplicateCandidate } from "./core/duplicate-detection";
import { createDefaultModel, cloneModel as cloneBuildingModel, validateModel as validateBuildingModel, type BuildingModel, type FootprintRings, type ModelVersionEntry } from "./modules/building-models/types";;
import { applyBuildingTemplate } from "./modules/building-models/building-assignment";
import { PROFILE_DESCRIPTIONS, PROFILE_TO_MAP_SETTING, getEffectiveSettings, getProfile, initialiseGraphicsProfile, onProfileChange, setProfile, type QualityProfile } from "./modules/graphics-settings";
import { buildingModelStore } from "./modules/building-models/store";;
import { isClosureActive, isClosureExpired } from "./modules/navigation-graph";
import type { BuildingModelMapLayer, BuildingMapEntry } from "./modules/building-models/map-layer";;
import type { BuildingModelEditor } from "./modules/building-models/editor";;

let app: ReturnType<typeof import("./application").buildStudioCtx>;
/* ========================================================================
   UNILORIN MAP STUDIO — integrated GIS editing environment.
   Edits the SAME datasets as the main app (places.geojson snapshot in
   memory + survey localStorage + OSM cache). Drafts autosave locally;
   publishing merges into the live places/survey-paths systems (search,
   details, 3D and layers update immediately) and snapshots a version
   for rollback. There is no backend in this project, so roles/audit are
   enforced client-side and recorded in localStorage — honest scope.
   ======================================================================== */
export type StudioKind = "place" | "building" | "road" | "path";

export type StudioRole = "viewer" | "editor" | "reviewer" | "administrator";

export type StudioFeature = {
  id: string;
  kind: StudioKind;
  geometry: { type: string; coordinates: unknown };
  properties: {
    name: string;
    category?: string;
    description?: string;
    photograph?: string;
    aliases?: string[];
    levels?: number | null;
    height_m?: number | null;
    road_type?: string;
    surface?: string;
    width_m?: number | null;
    oneway?: string;
    pedestrian?: string;
    vehicle?: string;
    verification: SurveyStatus;
    [key: string]: unknown;
  };
  source: string;
  osmWayId?: number;
  updated_at: string;
};

type StudioVersion = { id: string; at: string; label: string; author: string; features: StudioFeature[] };

type StudioAudit = { at: string; actor: string; action: string; detail: string };

const STUDIO_DRAFT_KEY = "unilorin-studio-draft-v1";

export const STUDIO_PUBLISHED_KEY = "unilorin-studio-published-v1";

const STUDIO_VERSIONS_KEY = "unilorin-studio-versions-v1";

const STUDIO_AUDIT_KEY = "unilorin-studio-audit-v1";

const STUDIO_ROLE_KEY = "unilorin-studio-role-v1";





/** Full selection (iD-style): primary is selectedStudioId, shift-click adds. */
let selectedStudioIds: string[] = [];

/** Selected geometry vertex: ring path into coordinates + vertex index. */
type StudioVertexRef = { featureId: string; ringPath: number[]; index: number };

let selectedVertex: StudioVertexRef | null = null;

let studioSplitPending: { featureId: string; firstIndex: number | null } | null = null;

let continueTargetId: string | null = null;

let holeTargetId: string | null = null;

let snapGuideMarker: maplibregl.Marker | null = null;

let suppressStudioMapClickUntil = 0;

let lastNudgePushAt = 0;

const studioOverlayCats = { transport: true, parking: true, boundaries: true };

let prevPlacesFilters: Map<string, unknown> | null = null;

let prevStudioSatellite: boolean | null = null;

const studioBgState: { source: "vector" | "osm-standard" | "satellite"; opacity: number } = { source: "vector", opacity: 1 };

// In-progress Studio overlay/background state kept referenced until its consumers land.
void lastNudgePushAt;
 void studioOverlayCats;
 void prevPlacesFilters;
 void prevStudioSatellite;
 void studioBgState;



const visibleKinds = new Set<StudioKind>(["place", "building", "road", "path"]);

type StudioHistoryEntry = { label: string; state: string; count: number };

let undoStack: StudioHistoryEntry[] = [];

let redoStack: StudioHistoryEntry[] = [];


let draftMarkers: maplibregl.Marker[] = [];


let drawMode: "click" | "freehand" = "click";

let freehandCapturing = false;

const studioLockedKinds = new Set<StudioKind>();

type StudioPreview = { featureId: string; label: string; geometry: StudioFeature["geometry"]; detail?: string; copyAsNew?: boolean; kindAfter?: StudioKind };

export let studioPreview: StudioPreview | null = null;

let vertexDragActive = false;

let buildingModelsVisible = true;

const BUILDING_LAYER_ID = "studio-building-models";

let buildingLayer: BuildingModelMapLayer | null = null;

let buildingLayerPromise: Promise<BuildingModelMapLayer> | null = null;

let buildingSyncIdleScheduled = false;

export let buildingEditor: BuildingModelEditor | null = null;

const STUDIO_HIT_LAYERS = ["studio-poly-fill", "studio-lines-road", "studio-lines-road-covered", "studio-lines-path", "studio-lines-path-covered", "studio-lines-path-steps", "studio-lines-bridge", "studio-points"];

function denyIfLocked(f: StudioFeature): boolean {
  if (studioLockedKinds.has(f.kind)) { app.toast(`The ${f.kind} layer is locked — unlock it in Map Data to edit.`); return true; }
  return false;
}


export const studioEl = document.createElement("section");

studioEl.className = "studio";

studioEl.hidden = true;

studioEl.setAttribute("aria-label", "UNILORIN Map Studio");

studioEl.innerHTML = `
  <header class="studio__header">
    <button type="button" class="button button--secondary button--small" id="studioExitBtn" aria-label="Back to app"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg><span>Back to app</span></button>
    <button type="button" class="studio-topbtn studio-topbtn--icon" id="studioSidebarToggle" aria-expanded="true" title="Show or hide the side panel" aria-label="Toggle side panel"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg></button>
    <div class="studio__title-wrap"><img class="studio__logo" src="/logo.png" alt=""><div><div class="studio__title">UNILORIN <em>Map Studio</em></div><div class="studio__draft-status" id="studioDraftStatus">Draft not loaded</div></div></div>
    <div class="studio-toptools" role="toolbar" aria-label="Drawing tools">
      <button type="button" class="studio-topbtn" data-tool="select" title="Browse / select features (V or 0)" aria-pressed="true"><span class="studio-topbtn__icon" aria-hidden="true">➤</span><span class="studio-topbtn__label">Browse</span></button>
      <button type="button" class="studio-topbtn" data-tool="place" title="Add a point — pick a preset on the left, then click the map (N or 1)" aria-pressed="false"><span class="studio-topbtn__icon" aria-hidden="true">●</span><span class="studio-topbtn__label">Point</span></button>
      <button type="button" class="studio-topbtn" data-tool="road" title="Add a line — road or footpath, via the presets on the left (L or 2)" aria-pressed="false"><span class="studio-topbtn__icon" aria-hidden="true">╱</span><span class="studio-topbtn__label">Line</span></button>
      <button type="button" class="studio-topbtn" data-tool="building" title="Add an area — building footprint or grounds (G or 3)" aria-pressed="false"><span class="studio-topbtn__icon" aria-hidden="true">▭</span><span class="studio-topbtn__label">Area</span></button>
    </div>
    <span class="studio-topspacer"></span>
    <button type="button" class="studio-topbtn studio-topbtn--icon" id="studioUndoBtn" title="Undo (Ctrl+Z)" aria-label="Undo" disabled>↶</button>
    <button type="button" class="studio-topbtn studio-topbtn--icon" id="studioRedoBtn" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" disabled>↷</button>
    <label class="studio__role-label">Role
      <select id="studioRoleSelect" class="studio__role-select" aria-label="Studio role">
        <option value="viewer">Viewer</option>
        <option value="editor">Editor</option>
        <option value="reviewer">Reviewer</option>
        <option value="administrator">Administrator</option>
      </select>
    </label>
    <span id="studioAuthArea" class="studio__auth"></span>
    <button type="button" class="button button--primary button--small studio-save-top" id="studioPublishBtn" title="Save your changes to UNILORIN Maps. Your draft autosaves as you edit; this checks validation and publishes.">Save changes<span id="studioChangeCount" class="studio-save-badge" hidden>0</span></button>
  </header>
  <aside class="studio__left" id="studioSidePanel" aria-label="Editing sidebar">
    <div id="studioBrowsePane">
      <div class="studio__section-title">Add feature</div>
      <div class="studio-search">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
        <input type="search" id="studioPresetSearch" placeholder="Search presets… (Library, Footpath)" aria-label="Search feature presets">
      </div>
      <div id="studioPresetPanel" class="studio-presetpanel" aria-label="Feature presets"></div>
      <div class="studio__hint" id="studioToolHint">Pick a preset, then click the map. Drawing snaps to nearby vertices.</div>
      <button type="button" class="button button--secondary button--small button--block studio-open-features" id="studioOpenFeaturesBtn" title="Open the places &amp; features list in its own panel">☰ Places &amp; features</button>
    </div>
    <div id="studioInspectorPane" hidden>
      <div id="studioInspector" class="studio__inspector"><div class="studio__hint">Select a feature on the map or in the list to edit its properties.</div></div>
    </div>
    <div class="studio-side-foot">
      <button type="button" class="tool-btn studio-freehand-btn" id="studioFreehandBtn" title="Freehand tracing: hold the mouse and trace a road or footpath; off = click-to-place" aria-pressed="false">✋ Freehand</button>
      <button type="button" class="button button--secondary button--small" id="studioExportBtn" title="Download the draft as a GeoJSON file">Export</button>
      <button type="button" class="button button--secondary button--small" id="studioImportBtn" title="Load a GeoJSON file into the draft">Import</button>
      <input type="file" id="studioImportInput" accept=".geojson,.json,application/geo+json" hidden>
    </div>
  </aside>
  <div class="studio__rail" role="toolbar" aria-label="Studio panels">
    <button type="button" class="studio-rail__btn" id="studioZoomInBtn" title="Zoom in" aria-label="Zoom in"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M11 8v6M8 11h6M20 20l-3.6-3.6"/></svg></button>
    <button type="button" class="studio-rail__btn" id="studioZoomOutBtn" title="Zoom out" aria-label="Zoom out"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M8 11h6M20 20l-3.6-3.6"/></svg></button>
    <button type="button" class="studio-rail__btn" id="studioLocateBtn" title="Centre on my location (falls back to campus centre)" aria-label="Centre on my location"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.4" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg></button>
    <div class="studio-rail__sep"></div>
    <button type="button" class="studio-rail__btn" data-panel="features" title="Places &amp; features list" aria-label="Places and features panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="background" title="Background imagery" aria-label="Background imagery panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m5 17 5-4 4 3 3-2 3 3"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="mapdata" title="Map data & layers" aria-label="Map data panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="history" title="History, versions & sync status" aria-label="History panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 2.6-6.4"/><path d="M3 4v5h5"/><path d="M12 8v4.5l3 1.8"/></svg><span class="studio-rail__badge" id="studioSyncBadge" hidden>0</span></button>
    <button type="button" class="studio-rail__btn" data-panel="navnet" title="Navigation network & closures" aria-label="Navigation network panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/><path d="M7 19h7a4 4 0 0 0 0-8H9a4 4 0 0 1 0-8"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="help" title="Help & shortcuts" aria-label="Help panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.3 2.4c-.8.3-1.3 1-1.3 1.9v.4"/><path d="M11.6 17.4h.01"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="graphics" title="Graphics Quality" aria-label="Graphics quality panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9 12l2 2 4-4m6 2a2 2 0 1 1-4 2 2 2 0 0 1 4-2z"/><ellipse cx="12" cy="15" rx="2" ry="1"/><path d="M2 9l4 4 5-3"/><path d="M11 5l3 4-1.5-2.5"/></svg></button>
  </div>
  <div class="studio__panel" id="studioPanel" hidden>
    <div class="studio__panel-head">
      <span class="studio__panel-title" id="studioPanelTitle">Background</span>
      <button type="button" class="studio__panel-close" id="studioPanelClose" aria-label="Close panel">✕</button>
    </div>
    <div class="studio__panel-body">
      <section data-panel-body="features" hidden>
        <div class="studio__section-title">Places &amp; features</div>
        <div class="studio-search">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
          <input type="search" id="studioSearchInput" placeholder="Search features…" aria-label="Search features">
        </div>
        <div id="studioFeatureList" class="studio__feature-list"></div>
        <div class="studio__hint">Select a place to edit it — the inspector opens in the left sidebar and this panel closes so the map stays clear.</div>
      </section>
      <section data-panel-body="background" hidden>
        <div class="studio__section-title">Backgrounds</div>
        <div id="studioBackground" class="studio-background">
          <label class="studio-bg-radio"><input type="radio" name="studio-bg-src" value="vector"><span>OpenStreetMap (vector)</span></label>
          <label class="studio-bg-radio"><input type="radio" name="studio-bg-src" value="osm-standard"><span>OpenStreetMap (Standard raster)</span></label>
          <label class="studio-bg-radio"><input type="radio" name="studio-bg-src" value="satellite"><span>Satellite imagery (Esri / Stadia)</span></label>
          <label class="studio-background__row">Opacity
            <input type="range" id="studioBgOpacity" min="10" max="100" value="100" aria-label="Background imagery opacity">
          </label>
          <div class="studio__hint" id="studioBgInfo">Vector basemap active.</div>
        </div>
      </section>
      <section data-panel-body="mapdata" hidden>
        <div class="studio__section-title">Data layers</div>
        <div id="studioLayers"></div>
        <div class="studio__section-title">Measurement</div>
        <label class="settings-row studio-layer-row"><span>Show live measurement</span><input type="checkbox" id="studioMeasureToggle" checked aria-label="Show live measurement"></label>
        <div class="studio__section-title">External data</div>
        <button type="button" class="button button--secondary button--small button--block" id="studioLoadOsmRoadsBtn">Load OSM roads for editing</button>
        <div class="studio__hint">Roads loaded from the local OSM cache give connectivity validation network context. © OpenStreetMap contributors.</div>
      </section>
      <section data-panel-body="validation" hidden>
        <div class="studio__section-title">Validation</div>
        <div id="studioValidationSummary" class="studio__hint studio-validation-summary">Validation runs automatically when this panel opens and after every edit. Connectivity is checked against other edited roads/paths (load OSM roads for network context).</div>
        <button type="button" class="button button--secondary button--small button--block studio-validation-rerun" id="studioValidationRerunBtn">Re-run validation</button>
        <div id="studioValidation" class="studio__validation"><div class="studio__hint">Checking features…</div></div>
        <div class="studio__hint">Click an issue to select and fly to its feature; use its Fix button where offered. Errors block publishing; warnings (e.g. disconnected endpoints) exclude that segment from routing until fixed.</div>
      </section>
      <section data-panel-body="history" hidden>
        <div class="studio__section-title">Editing history</div>
        <div id="studioHistory" class="studio-history"><div class="studio__hint">Operations you undo will appear here; click one to jump back to it.</div></div>
        <div class="studio__section-title">Versions & rollback</div>
        <div id="studioVersions" class="studio__versions"></div>
        <div class="studio__section-title">Audit log</div>
        <div id="studioAudit" class="studio__audit"></div>
        <div class="studio__section-title">Synchronisation</div>
        <button type="button" class="button button--secondary button--small button--block" id="studioOpenSyncBtn">Synchronisation status</button>
      </section>
      <section data-panel-body="sync" hidden>
        <div class="studio__section-title">Synchronization</div>
        <div id="studioSync" class="studio-sync">
          <div class="studio-sync__summary" id="studioSyncSummary">Publishing auto-registers every feature with search, map layers, 3D and routing.</div>
          <div class="studio-sync__actions">
            <button type="button" class="button button--secondary button--small" id="studioSyncRetryBtn" disabled>Retry failed sync</button>
            <button type="button" class="button button--secondary button--small" id="studioSyncPackBtn" hidden>Download router rebuild pack</button>
          </div>
          <div id="studioSyncLog" class="studio-sync__log"></div>
        </div>
      </section>
      <section data-panel-body="navnet" hidden>
        <div class="studio__section-title">Navigation network</div>
        <div id="studioNavNet"></div>
      </section>
      <section data-panel-body="graphics" hidden>
        <div class="studio__section-title">Graphics quality</div>
        <div id="studioGraphicsPanel" role="radiogroup" aria-label="Graphics quality profile"></div>
        <div id="studioGraphicsStatus" class="studio__hint"></div>
        <div class="studio__hint">Higher profiles render more facade detail and shadows; Performance keeps colours, roofs and essential detail with simplified geometry. Automatic adapts to your device and measured frame rate. The choice also drives Map quality in Settings.</div>
      </section>
      <section data-panel-body="help" hidden>
        <div class="studio__section-title">Keyboard shortcuts</div>
        <div class="studio-help">
          <div class="studio-help__row"><kbd>1</kbd> Point · <kbd>2</kbd> Line · <kbd>3</kbd> Area · <kbd>V</kbd> Select (or Reverse a selected line) · <kbd>N</kbd> Place · <kbd>G</kbd> Building · <kbd>L</kbd> Road · <kbd>F</kbd> Footpath · <kbd>E</kbd> Edit vertices</div>
          <div class="studio-help__row"><kbd>S</kbd> Straighten line · <kbd>Q</kbd> Square area · <kbd>O</kbd> Circularize · <kbd>A</kbd> Continue road · <kbd>X</kbd> Split at vertex · <kbd>R</kbd> Rotate +15° (preview)</div>
          <div class="studio-help__row"><kbd>Ctrl</kbd>+<kbd>Z</kbd> Undo · <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> Redo · <kbd>Ctrl</kbd>+<kbd>S</kbd> Save changes (your draft autosaves as you edit) · <kbd>Del</kbd> Remove vertex/feature · <kbd>?</kbd> This help</div>
          <div class="studio-help__row"><kbd>Enter</kbd> Finish drawing / apply preview · <kbd>Esc</kbd> Cancel preview or drawing · <kbd>,</kbd>/<kbd>.</kbd> Previous/next vertex · <kbd>Home</kbd>/<kbd>End</kbd> First/last vertex · Arrows nudge vertex (<kbd>Shift</kbd> = 10 m)</div>
          <div class="studio-help__row"><kbd>Shift</kbd>+click Add/remove features from the selection · right-click for the context menu · turn Freehand on and hold to trace roads/paths</div>
        </div>
        <div class="studio__section-title">About this editor</div>
        <div class="studio__hint">UNILORIN Map Studio edits UNILORIN's own geographic dataset — nothing is published to OpenStreetMap. Interface patterns follow the iD editor (ISC licence); imagery is shown for tracing only where the provider's terms allow it (Esri community terms, OSM CC BY-SA). Bing and Google imagery are not offered here.</div>
      </section>
    </div>
  </div>

  <div class="studio-draw-hud" id="studioDrawHud" hidden></div>
  <div class="studio-preview-bar" id="studioPreviewBar" role="status" hidden>
    <span id="studioPreviewText"></span>
    <button type="button" class="button button--primary button--small" id="studioPreviewApply">Apply</button>
    <button type="button" class="button button--secondary button--small" id="studioPreviewCancel">Cancel preview</button>
  </div>
  <div class="studio-model-workspace" id="studioModelWorkspace" hidden><div id="studioModelHost" style="height:100%"></div></div>
  <div class="studio__statusbar" aria-label="Studio status">
    <span id="studioCoords">—</span><span class="studio__statusbar-sep">·</span>
    <span id="studioZoom">Zoom —</span><span class="studio__statusbar-sep">·</span>
    <span id="studioSelInfo">No selection</span>
    <span class="studio__statusbar-sep" id="studioMeasureSep" hidden>·</span>
    <span id="studioMeasure" hidden></span>
    <span class="studio__statusbar-sep">·</span>
    <span class="studio-scalebar" title="Ground distance at the map centre"><span class="studio-scalebar__bar" id="studioScaleBar"></span><span id="studioScaleLabel">—</span></span>
    <span class="studio__statusbar-sep">·</span>
    <button type="button" class="studio-issuesbtn" id="studioIssuesBtn" hidden>⚠ <span id="studioIssueBadge">0</span></button>
    <span id="studioStatusCounts"></span>
  </div>`;

document.body.appendChild(studioEl);

const studioDraftStatus = studioEl.querySelector<HTMLElement>("#studioDraftStatus");

export const studioRoleSelect = studioEl.querySelector<HTMLSelectElement>("#studioRoleSelect");

const studioUndoBtn = studioEl.querySelector<HTMLButtonElement>("#studioUndoBtn");

const studioRedoBtn = studioEl.querySelector<HTMLButtonElement>("#studioRedoBtn");

const studioPublishBtn = studioEl.querySelector<HTMLButtonElement>("#studioPublishBtn");

const studioToolHint = studioEl.querySelector<HTMLElement>("#studioToolHint");


/** The Studio header wraps (role select, auth form, actions), so the side
 *  panels are positioned below its measured height instead of a fixed
 *  64px offset that the wrapped header could overlap. */
function syncStudioHeaderHeight(): void {
  const header = studioEl.querySelector<HTMLElement>(".studio__header");
  if (!header) return;
  const h = header.getBoundingClientRect().height;
  if (h > 0) studioEl.style.setProperty("--studio-header-h", `${Math.ceil(h)}px`);
}

window.addEventListener("resize", () => { if (app.studioOpenFlag) syncStudioHeaderHeight(); });

/* --- iD-style chrome: right rail + slide-over panels, sidebar collapse,
 *  segmented Add Feature bar, live search, Save badge, scale bar and
 *  live measurements ---------------------------------------------- */
type StudioPanelName = "features" | "background" | "mapdata" | "validation" | "history" | "sync" | "navnet" | "help" | "graphics";

let studioActivePanel: StudioPanelName | null = null;

const STUDIO_PANEL_TITLES: Record<StudioPanelName, string> = {
  features: "Places & Features",
  background: "Background",
  mapdata: "Map Data",
  validation: "Validation",
  history: "History",
  sync: "Synchronization",
  navnet: "Navigation Network",
  help: "Help",
  graphics: "Graphics Quality",
};

function renderNavNetPanel(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioNavNet");
  if (!host) return;
  host.replaceChildren();
  const graph = app.buildLocalNavGraph();
  const st = graph.stats;
  host.appendChild(app.mk("div", "studio__hint", `Pedestrian network: ${st.segments} segments · ${st.nodes} nodes · ${st.edges} edges · ${st.junctions} junctions · ${st.linkEdges} connector links. Directions routes on this graph when the routing service is unavailable, step-free is on, a closure applies, or you add intermediate stops.`));
  const field = (label: string, control: HTMLElement): HTMLElement => {
    const wrap = app.mk("label", "bm-field");
    wrap.append(app.mk("span", "", label), control);
    return wrap;
  };
  const segSel = app.mk("select", "form-field") as HTMLSelectElement;
  for (const seg of [...graph.segments.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const o = app.mk("option", "", `${seg.name} (${seg.id})`);
    o.value = seg.id;
    segSel.appendChild(o);
  }
  const kindSel = app.mk("select", "form-field") as HTMLSelectElement;
  for (const [v, l] of [["road_closure", "Road closure"], ["footpath_closure", "Footpath closure"], ["construction", "Construction zone"], ["restricted", "Restricted access"], ["diversion", "Temporary diversion"]] as Array<[string, string]>) {
    const o = app.mk("option", "", l);
    o.value = v;
    kindSel.appendChild(o);
  }
  const reasonIn = app.mk("input", "form-field") as HTMLInputElement;
  reasonIn.type = "text";
  reasonIn.placeholder = "Reason (e.g. roadworks)";
  const sourceIn = app.mk("input", "form-field") as HTMLInputElement;
  sourceIn.type = "text";
  sourceIn.placeholder = "Source (e.g. Works Dept notice)";
  const startIn = app.mk("input", "form-field") as HTMLInputElement;
  startIn.type = "date";
  const endIn = app.mk("input", "form-field") as HTMLInputElement;
  endIn.type = "date";
  const isAdmin = app.studioRole === "administrator";
  host.appendChild(app.mk("div", "studio__hint", isAdmin
    ? "Closures apply to route calculations immediately on this device for every segment below. Expired closures stop applying automatically."
    : "Only administrators can add or remove closures (switch role in the Studio header). You can still inspect the network."));
  const addBtn = app.mk("button", "button button--primary button--small button--block", "Add closure");
  addBtn.type = "button";
  addBtn.disabled = !isAdmin;
  addBtn.addEventListener("click", () => {
    const seg = graph.segments.get(segSel.value);
    app.addDirClosure({
      id: `closure-${Date.now().toString(36)}`,
      segmentId: segSel.value || null,
      label: seg?.name ?? segSel.value,
      kind: kindSel.value as "road_closure" | "footpath_closure" | "construction" | "restricted" | "diversion",
      reason: reasonIn.value.trim(),
      source: sourceIn.value.trim(),
      startsAt: startIn.value ? new Date(`${startIn.value}T00:00:00`).toISOString() : new Date().toISOString(),
      endsAt: endIn.value ? new Date(`${endIn.value}T23:59:59`).toISOString() : "",
      geometry: seg ? seg.points.map((p) => [p[0], p[1]] as [number, number]) : null,
      createdAt: new Date().toISOString(),
    });
    studioAudit("nav-closure-add", segSel.value);
    renderNavNetPanel();
    app.toast("Closure added — Directions now detours around this segment.");
  });
  host.append(
    field("Segment", segSel),
    field("Type", kindSel),
    field("Reason", reasonIn),
    field("Source", sourceIn),
    field("Starts", startIn),
    field("Expected reopening", endIn),
    addBtn,
  );
  const now = Date.now();
  for (const c of app.dirClosures) {
    const status = isClosureExpired(c, now) ? "expired — review" : isClosureActive(c, now) ? "active" : "scheduled";
    const row = app.mk("div", "studio-navnet-row");
    const del = app.mk("button", "button button--secondary button--small", "Remove");
    del.type = "button";
    del.disabled = !isAdmin;
    del.addEventListener("click", () => { app.removeDirClosure(c.id); studioAudit("nav-closure-remove", c.id); renderNavNetPanel(); });
    row.appendChild(app.mk("span", "", `${c.label} · ${c.kind.replaceAll("_", " ")} · ${status}${c.endsAt ? ` · until ${c.endsAt.slice(0, 10)}` : ""}${c.reason ? ` · ${c.reason}` : ""}`));
    row.appendChild(del);
    host.appendChild(row);
  }
  if (app.dirClosures.length === 0) host.appendChild(app.mk("div", "studio__hint", "No closures recorded."));
}

const GRAPHICS_PROFILES: QualityProfile[] = ["high", "balanced", "performance", "automatic"];
const GRAPHICS_PROFILE_LABELS: Record<QualityProfile, string> = { high: "High", balanced: "Balanced", performance: "Performance", automatic: "Automatic" };

function renderGraphicsPanel(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioGraphicsPanel");
  const status = studioEl.querySelector<HTMLElement>("#studioGraphicsStatus");
  if (!host) return;
  host.replaceChildren();
  const active = getProfile();
  for (const profile of GRAPHICS_PROFILES) {
    const btn = app.mk("button", "button button--secondary button--small button--block", GRAPHICS_PROFILE_LABELS[profile]) as HTMLButtonElement;
    btn.type = "button";
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(profile === active));
    btn.classList.toggle("layer-toggle--active", profile === active);
    btn.title = PROFILE_DESCRIPTIONS[profile];
    btn.addEventListener("click", () => { setProfile(profile); renderGraphicsPanel(); });
    host.appendChild(btn);
  }
  if (status) status.textContent = `${GRAPHICS_PROFILE_LABELS[active]}: ${PROFILE_DESCRIPTIONS[active]}`;
}

let graphicsWired = false;
function ensureGraphicsWiring(): void {
  if (graphicsWired) return;
  graphicsWired = true;
  initialiseGraphicsProfile(app.appSettings.mapQuality);
  onProfileChange((profile, settings) => {
    const setting = PROFILE_TO_MAP_SETTING[profile];
    if (app.appSettings.mapQuality !== setting) app.updateSetting("mapQuality", setting);
    buildingLayer?.setQualityProfile(profile, settings);
    if (app.appSettings.photoreal3d) void syncBuildingModels();
    if (studioActivePanel === "graphics") renderGraphicsPanel();
  });
}

function setStudioPanel(name: StudioPanelName | null): void {
  studioActivePanel = name;
  for (const body of studioEl.querySelectorAll<HTMLElement>("[data-panel-body]")) {
    body.hidden = body.dataset.panelBody !== name;
  }
  for (const btn of studioEl.querySelectorAll<HTMLButtonElement>(".studio-rail__btn[data-panel]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.panel === name));
  }
  const panel = studioEl.querySelector<HTMLElement>("#studioPanel");
  if (panel) panel.hidden = name === null;
  const title = studioEl.querySelector<HTMLElement>("#studioPanelTitle");
  if (title && name) title.textContent = STUDIO_PANEL_TITLES[name];
  /* Every panel re-renders from live state when opened, so what the rail
   * button promises (badge counts, layer list, versions, sync log…) is
   * what the panel shows — never a stale placeholder from Studio entry. */
  if (name === "navnet") renderNavNetPanel();
  else if (name === "features") renderFeatureList();
  else if (name === "validation") renderValidation();
  else if (name === "history") { renderStudioHistory(); renderStudioVersions(); renderStudioAudit(); }
  else if (name === "sync") renderStudioSyncPanel();
  else if (name === "mapdata") renderStudioLayersPanel();
  else if (name === "background" && (studioBgState.source !== "satellite" || (app.satelliteProvider === "stadia" ? app.stadiaLayerReady : app.satelliteLayerReady))) applyStudioBackground(studioBgState.source, studioBgState.opacity);
  else if (name === "graphics") renderGraphicsPanel();
}

for (const btn of studioEl.querySelectorAll<HTMLButtonElement>(".studio-rail__btn[data-panel]")) {
  btn.addEventListener("click", () => {
    const name = btn.dataset.panel as StudioPanelName;
    setStudioPanel(studioActivePanel === name ? null : name);
  });
}

studioEl.querySelector("#studioPanelClose")?.addEventListener("click", () => setStudioPanel(null));

studioEl.querySelector("#studioZoomInBtn")?.addEventListener("click", () => app.map.zoomIn());
studioEl.querySelector("#studioZoomOutBtn")?.addEventListener("click", () => app.map.zoomOut());
studioEl.querySelector("#studioLocateBtn")?.addEventListener("click", () => {
  app.requestUserLocation((coords) => {
    const fellBack = coords[0] === app.CAMPUS_CENTER[0] && coords[1] === app.CAMPUS_CENTER[1];
    app.map.flyTo({ center: coords, zoom: Math.max(app.map.getZoom(), fellBack ? 15.5 : 16), pitch: 0, duration: 700 });
    if (!fellBack) app.toast("Centred on your location.");
  });
});
/* Sidebar collapse — iD's "Inspect" toggle at the map's top-left. */
const studioSidebarToggle = studioEl.querySelector<HTMLButtonElement>("#studioSidebarToggle");

studioSidebarToggle?.addEventListener("click", () => {
  const hidden = studioEl.classList.toggle("studio--side-hidden");
  studioSidebarToggle.setAttribute("aria-expanded", String(!hidden));
});

/* Live search over the feature list (iD's "Search features"). */
let studioListQuery = "";

studioEl.querySelector<HTMLInputElement>("#studioSearchInput")?.addEventListener("input", (e) => {
  studioListQuery = (e.target as HTMLInputElement).value;
  renderFeatureList();
});

/* The places/features list lives in its own rail panel (moved out of the left
 * sidebar so it no longer covers features at the map's left edge); this
 * button in the sidebar is just a shortcut to open that panel. */
studioEl.querySelector<HTMLButtonElement>("#studioOpenFeaturesBtn")?.addEventListener("click", () => setStudioPanel("features"));

void studioListQuery;
 // read by renderFeatureList filtering (in-progress)
/* One Save action lives in the top toolbar (#studioPublishBtn, wired at
 * publishStudio below); its badge counts edits not yet in the published dataset. */
studioEl.querySelector<HTMLInputElement>("#studioPresetSearch")?.addEventListener("input", (e) => {
  studioPresetQuery = (e.target as HTMLInputElement).value;
  renderStudioPresetPanel();
});

studioEl.querySelector<HTMLButtonElement>("#studioIssuesBtn")?.addEventListener("click", () => { renderValidation(); setStudioPanel("validation"); });

studioEl.querySelector<HTMLButtonElement>("#studioOpenSyncBtn")?.addEventListener("click", () => setStudioPanel("sync"));

/** Pending edits vs the published dataset (added + updated + removed). */
function computeChangesetDiff(): { addedNames: string[]; updatedNames: string[]; removedNames: string[] } {
  const svc = getGeoSyncService();
  const prevSnap = loadPublishedSnapshot();
  const prevById = new Map(prevSnap.map((x) => [x.id, x]));
  const curIds = new Set(app.studioFeatures.map((x) => x.id));
  const isChanged = (x: StudioFeature): boolean => {
    const p = prevById.get(x.id);
    if (!p) return true;
    return svc ? svc.contentHash(p) !== svc.contentHash(x) : JSON.stringify(p) !== JSON.stringify(x);
  };
  return {
    addedNames: app.studioFeatures.filter((x) => !prevById.has(x.id)).map((x) => x.properties.name || x.id),
    updatedNames: app.studioFeatures.filter((x) => prevById.has(x.id) && isChanged(x)).map((x) => x.properties.name || x.id),
    removedNames: prevSnap.filter((x) => !curIds.has(x.id)).map((x) => x.properties.name || x.id),
  };
}

/** Last validation result — the single source for the rail badge, the
 *  status-bar issue count and the Validation panel, so they can never
 *  disagree (badge showing a number while the panel says "never run"). */
let cachedStudioValidation: StudioValidationMsg[] | null = null;

function syncStudioIssueBadge(list: StudioValidationMsg[]): void {
  /* The issue count lives in the bottom status bar (iD-style), not the rail. */
  const issueBadge = studioEl.querySelector<HTMLElement>("#studioIssueBadge");
  const btn = studioEl.querySelector<HTMLButtonElement>("#studioIssuesBtn");
  const errs = list.filter((m) => m.level === "error").length;
  const warns = list.length - errs;
  if (issueBadge) issueBadge.textContent = String(list.length);
  if (btn) {
    btn.hidden = list.length === 0;
    const label = list.length === 0
      ? "Validation: no issues"
      : `Validation: ${list.length} issue${list.length === 1 ? "" : "s"} (${errs} error${errs === 1 ? "" : "s"}, ${warns} warning${warns === 1 ? "" : "s"}) — click to see them`;
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }
}

function updateStudioChangeCounts(reuseIssues?: StudioValidationMsg[]): void {
  const diff = computeChangesetDiff();
  const n = diff.addedNames.length + diff.updatedNames.length + diff.removedNames.length;
  const badge = studioEl.querySelector<HTMLElement>("#studioChangeCount");
  if (badge) { badge.hidden = n === 0; badge.textContent = String(n); }
  const issues = reuseIssues ?? validateStudioFeatures();
  cachedStudioValidation = issues;
  syncStudioIssueBadge(issues);
  const counts = studioEl.querySelector<HTMLElement>("#studioStatusCounts");
  if (counts) counts.textContent = n === 0 ? "no changes" : `${n} change${n === 1 ? "" : "s"}`;
  if (studioActivePanel === "validation") renderValidation(issues);
}

/* Scale bar (iD shows ground distance bottom-left). */
function updateStudioScalebar(): void {
  if (!app.studioOpenFlag) return;
  const label = studioEl.querySelector<HTMLElement>("#studioScaleLabel");
  const bar = studioEl.querySelector<HTMLElement>("#studioScaleBar");
  if (!label || !bar) return;
  const mpp = (156543.03392 * Math.cos((app.map.getCenter().lat * Math.PI) / 180)) / Math.pow(2, app.map.getZoom());
  const target = mpp * 90;
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(target, 0.1))));
  let nice = pow;
  for (const c of [pow, 2 * pow, 5 * pow, 10 * pow]) if (c <= target) nice = c;
  bar.style.width = `${Math.max(24, Math.round(nice / mpp))}px`;
  label.textContent = nice >= 1000 ? `${+(nice / 1000).toFixed(1)} km` : `${+nice.toFixed(nice < 1 ? 1 : 0)} m`;
}

/* Live measurement of the selection or the in-progress drawing (PART 5). */
let studioMeasureVisible = true;

function formatStudioLength(m: number): string { return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`; }

function formatStudioArea(a: number): string { return a >= 10000 ? `${(a / 10000).toFixed(2)} ha` : `${Math.round(a)} m²`; }

function polygonAreaM2(ring: [number, number][]): number {
  if (ring.length < 3) return 0;
  const mx = 111320 * Math.cos((ring[0][1] * Math.PI) / 180);
  const my = 110540;
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    s += a[0] * mx * (b[1] * my) - b[0] * mx * (a[1] * my);
  }
  return Math.abs(s) / 2;
}

function studioGeometryAreaM2(f: StudioFeature): number {
  const c = f.geometry.coordinates as never;
  const polyArea = (rings: [number, number][][]): number =>
    Math.max(0, polygonAreaM2(rings[0] ?? []) - rings.slice(1).reduce((s, r) => s + polygonAreaM2(r), 0));
  if (f.geometry.type === "Polygon") return polyArea(c as [number, number][][]);
  if (f.geometry.type === "MultiPolygon") return (c as [number, number][][][]).reduce((s, p) => s + polyArea(p), 0);
  return 0;
}

function updateStudioMeasure(): void {
  const el = studioEl.querySelector<HTMLElement>("#studioMeasure");
  const sep = studioEl.querySelector<HTMLElement>("#studioMeasureSep");
  if (!el || !sep) return;
  let text = "";
  const f = app.studioFeatures.find((x) => x.id === app.selectedStudioId);
  if (f) {
    if (f.geometry.type === "LineString") {
      const pts = collectCoords(f.geometry);
      let len = 0;
      for (let i = 1; i < pts.length; i++) len += haversineM(pts[i - 1], pts[i]);
      text = `Length ${formatStudioLength(len)} · ${pts.length} pts`;
    } else if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") {
      text = `Area ≈ ${formatStudioArea(studioGeometryAreaM2(f))}`;
    } else if (f.geometry.type === "Point") {
      const c = collectCoords(f.geometry)[0];
      if (c) text = `${c[1].toFixed(6)}, ${c[0].toFixed(6)}`;
    }
  } else if (app.draftPoints.length >= 2) {
    let len = 0;
    for (let i = 1; i < app.draftPoints.length; i++) len += haversineM(app.draftPoints[i - 1], app.draftPoints[i]);
    text = `Drawing ${formatStudioLength(len)} · ${app.draftPoints.length} pts`;
  }
  const show = studioMeasureVisible && text.length > 0;
  el.hidden = !show;
  sep.hidden = !show;
  el.textContent = text;
}

studioEl.querySelector<HTMLInputElement>("#studioMeasureToggle")?.addEventListener("change", (e) => {
  studioMeasureVisible = (e.target as HTMLInputElement).checked;
  updateStudioMeasure();
});


export function renderStudioAuth(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioAuthArea");
  if (!host || !studioRoleSelect) return;
  host.replaceChildren();
  requestAnimationFrame(() => syncStudioHeaderHeight());
  studioRoleSelect.disabled = Boolean(app.serverUser);
  if (!app.API_URL) {
    const span = document.createElement("span");
    span.className = "studio__auth-mode";
    span.textContent = "Local mode";
    span.title = "Set VITE_API_URL to connect the backend (see README)";
    host.appendChild(span);
    return;
  }
  if (app.serverUser) {
    const label = document.createElement("span");
    label.className = "studio__auth-user";
    label.textContent = `${app.serverUser.email} · ${app.serverUser.role}`;
    const out = document.createElement("button");
    out.type = "button";
    out.className = "button button--secondary button--small";
    out.textContent = "Sign out";
    out.addEventListener("click", () => {
      app.setServerToken(null);
      app.setServerUser(null);
      try { localStorage.removeItem(app.STUDIO_TOKEN_KEY); localStorage.removeItem(app.STUDIO_USER_KEY); } catch { /* optional */ }
      studioRoleSelect.disabled = false;
      app.resetAccessState();
      renderStudioAuth();
      app.toast("Signed out. Studio is back in local mode.");
    });
    host.append(label, out);
    return;
  }
  const email = document.createElement("input");
  email.type = "email";
  email.className = "studio__auth-input";
  email.placeholder = "Email";
  email.setAttribute("aria-label", "Studio email");
  const pass = document.createElement("input");
  pass.type = "password";
  pass.className = "studio__auth-input";
  pass.placeholder = "Password";
  pass.setAttribute("aria-label", "Studio password");
  const doAuth = async (path: string, extra: Record<string, unknown> = {}) => {
    try {
      const res = await app.studioApiFetch(path, { method: "POST", body: JSON.stringify({ email: email.value.trim(), password: pass.value, ...extra }) });
      const data = (await res.json().catch(() => null)) as { token?: string; user?: ServerUser; error?: string } | null;
      if (!res.ok || !data?.token || !data.user) throw new Error(data?.error || `HTTP ${res.status}`);
      app.setServerToken(data.token);
      app.setServerUser(data.user);
      app.setStudioRole(data.user.role);
      try {
        localStorage.setItem(app.STUDIO_TOKEN_KEY, data.token);
        localStorage.setItem(app.STUDIO_USER_KEY, JSON.stringify(app.serverUser));
      } catch { /* optional */ }
      applyStudioRole();
      renderStudioAuth();
      app.experienceMode = "admin";
      app.applyAccessData(data);
      app.toast(`Signed in as ${data.user.email} (${data.user.role}).`);
      // Push the local draft up first so signing in never discards offline
      // work, then pull the server-authoritative set (local + server merged by id).
      await app.pushStudioToServer();
      await app.pullStudioFromServer();
      void hydrateBuildingModelsFromBackend();
    } catch (err) {
      app.toast(err instanceof Error ? err.message : "Sign-in failed. Is the backend running?");
    }
  };
  const loginBtn = document.createElement("button");
  loginBtn.type = "button";
  loginBtn.className = "button button--primary button--small";
  loginBtn.textContent = "Sign in";
  loginBtn.addEventListener("click", () => void doAuth("/api/auth/login"));
  const regBtn = document.createElement("button");
  regBtn.type = "button";
  regBtn.className = "button button--secondary button--small";
  regBtn.textContent = "Register";
  regBtn.title = "Creates a normal user account, then signs you in";
  regBtn.addEventListener("click", async () => { await doAuth("/api/auth/register"); });
  const hint = document.createElement("span");
  hint.className = "studio__auth-mode";
  hint.textContent = "Register = Viewer. Admins: Sign in.";
  host.append(email, pass, loginBtn, regBtn, hint);
}

// Unsaved-work tracking: inspector edits only reach the draft when the
// inspector's Save button is clicked, and a half-drawn geometry lives only
// in draftPoints. Both must be confirmed before leaving/switching.
let studioInspectorDirty = false;

let studioGuardBypass = false;

const studioInspectorHost = studioEl.querySelector<HTMLElement>("#studioInspector");

studioInspectorHost?.addEventListener("input", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest(".studio-preset__search, .studio-tag-new-key, .studio-tag-new-value")) return;
  studioInspectorDirty = true;
});

studioInspectorHost?.addEventListener("change", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest(".studio-preset__search, .studio-tag-new-key, .studio-tag-new-value")) return;
  studioInspectorDirty = true;
});


function studioCanEdit(): boolean { return app.studioRole !== "viewer"; }

function denyIfViewer(): boolean {
  if (!studioCanEdit()) { app.toast("Viewer role is read-only. Switch role (top bar) to edit."); return true; }
  return false;
}

export function applyStudioRole(): void {
  try { localStorage.setItem(STUDIO_ROLE_KEY, app.studioRole); } catch { /* optional */ }
  if (studioRoleSelect) studioRoleSelect.value = app.studioRole;
  for (const btn of studioEl.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
    btn.disabled = app.studioRole === "viewer" && btn.dataset.tool !== "select";
  }
  if (studioPublishBtn) studioPublishBtn.disabled = app.studioRole === "viewer";
  renderStudioPresetPanel();
  renderStudioVersions();
}

studioRoleSelect?.addEventListener("change", () => {
  const targetRole = (studioRoleSelect.value as StudioRole) || "editor";
  if (studioInspectorDirty && !studioGuardBypass && targetRole !== app.studioRole) {
    const previousRole = app.studioRole;
    studioRoleSelect.value = previousRole;
    confirmStudioDiscard({
      title: "Unsaved feature edits",
      body: "The selected feature has unsaved inspector edits. Save them before changing role, discard them, or cancel to keep editing.",
      saveLabel: "Save & change role",
      leaveLabel: "Discard & change role",
      onProceed: () => {
        studioGuardBypass = true;
        studioInspectorDirty = false;
        app.setStudioRole(targetRole);
        applyStudioRole();
        app.toast(`Studio role: ${app.studioRole}`);
        renderInspector();
        studioGuardBypass = false;
      },
    });
    return;
  }
  app.setStudioRole(targetRole);
  applyStudioRole();
  app.toast(`Studio role: ${app.studioRole}`);
  renderInspector();
});
function studioAudit(action: string, detail: string): void {
  try {
    const raw = localStorage.getItem(STUDIO_AUDIT_KEY);
    const list: StudioAudit[] = raw ? (JSON.parse(raw) as StudioAudit[]) : [];
    list.unshift({ at: new Date().toISOString(), actor: app.studioRole, action, detail });
    localStorage.setItem(STUDIO_AUDIT_KEY, JSON.stringify(list.slice(0, 60)));
  } catch { /* audit is best-effort locally */ }
  renderStudioAudit();
}

export function loadStudioVersions(): StudioVersion[] {
  try {
    const raw = localStorage.getItem(STUDIO_VERSIONS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as StudioVersion[]) : [];
  } catch { return []; }
}

function saveStudioVersions(v: StudioVersion[]): void {
  try { localStorage.setItem(STUDIO_VERSIONS_KEY, JSON.stringify(v.slice(0, 20))); } catch { /* optional */ }
}

function pushStudioVersion(label: string): void {
  const versions = loadStudioVersions();
  versions.unshift({
    id: `v-${Date.now().toString(36)}`,
    at: new Date().toISOString(),
    label,
    author: app.studioRole,
    features: JSON.parse(JSON.stringify(app.studioFeatures)) as StudioFeature[],
  });
  saveStudioVersions(versions);
  renderStudioVersions();
}

function geometryCentroid(geom: { type: string; coordinates: unknown }): [number, number] {
  const pts: [number, number][] = [];
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") pts.push([c[0] as number, c[1] as number]);
    else if (Array.isArray(c)) c.forEach(walk);
  };
  walk(geom.coordinates);
  if (pts.length === 0) return app.CAMPUS_CENTER;
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}

function seedStudioFeatures(): StudioFeature[] {
  const out: StudioFeature[] = [];
  for (const [placeIdx, pl] of app.places.entries()) {
    const p = pl.properties;
    const isBuilding = pl.geometry.type === "Polygon" || pl.geometry.type === "MultiPolygon";
    out.push({
      id: p.id ?? `place-${placeIdx}`,
      kind: isBuilding ? "building" : "place",
      geometry: pl.geometry as StudioFeature["geometry"],
      properties: {
        name: p.common_name ?? p.official_name ?? "Unnamed place",
        category: p.category,
        description: p.description ?? p.review_note ?? undefined,
        photograph: p.photograph ?? undefined,
        aliases: p.aliases,
        levels: p.levels ?? null,
        height_m: typeof p.height_est_m === "number" ? p.height_est_m : null,
        verification: p.needs_review ? "provisional" : "submitted",
      },
      source: (p.id ?? "").startsWith("osm-") ? "OpenStreetMap" : "places.geojson",
      updated_at: p.updated_at ?? new Date().toISOString(),
    });
  }
  for (const s of app.survey) {
    if (out.some((f) => f.id === s.id)) continue;
    out.push({
      id: s.id,
      kind: "place",
      geometry: { type: "Point", coordinates: [s.lng, s.lat] },
      properties: { name: s.name, category: s.category, description: s.notes || undefined, photograph: s.photograph, aliases: s.aliases, verification: s.status },
      source: "field survey",
      updated_at: s.updated_at ?? s.collected_at,
    });
  }
  for (const pth of app.surveyPaths) {
    if (out.some((f) => f.id === pth.id)) continue;
    out.push({
      id: pth.id,
      kind: "path",
      geometry: { type: "LineString", coordinates: pth.points },
      properties: { name: pth.name, description: pth.notes || undefined, road_type: "footway", verification: pth.status },
      source: "field survey",
      updated_at: pth.updated_at ?? pth.collected_at,
    });
  }
  return out;
}

function persistStudioDraft(): void {
  if (!app.appSettings.studioAutosave) {
    if (studioDraftStatus) studioDraftStatus.textContent = `Autosave off · ${app.studioFeatures.length} features in memory`;
    return;
  }
  try { localStorage.setItem(STUDIO_DRAFT_KEY, JSON.stringify(app.studioFeatures)); } catch { /* storage full/unavailable */ }
  if (studioDraftStatus) studioDraftStatus.textContent = `Draft autosaved ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${app.studioFeatures.length} features`;
}

export function loadStudioDraft(): void {
  if (app.studioLoaded) return;
  if (app.places.length === 0 && !localStorage.getItem(STUDIO_DRAFT_KEY)) return; // wait until the places dataset has loaded, then seed properly
  app.setStudioLoaded(true);
  try {
    const raw = localStorage.getItem(STUDIO_DRAFT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        app.setStudioFeatures(parsed as StudioFeature[]);
        if (studioDraftStatus) studioDraftStatus.textContent = `Draft recovered · ${app.studioFeatures.length} features`;
        return;
      }
    }
  } catch { /* seed below */ }
  app.setStudioFeatures(seedStudioFeatures());
  persistStudioDraft();
}

function ensureStudioLayers(): void {
  if (app.map.getSource("studio-features")) return;
  app.map.addSource("studio-features", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  app.map.addSource("studio-selected", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  app.map.addSource("studio-draft", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  app.map.addSource("studio-draft-guide", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  app.map.addSource("studio-preview", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  const beforeId = app.map.getStyle().layers?.find((l) => l.type === "symbol")?.id;
  app.map.addLayer({ id: "studio-poly-fill", type: "fill", source: "studio-features", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": ["case", ["==", ["get", "kind"], "building"], "#4f8ff7", "#22c55e"], "fill-opacity": 0.35 } }, beforeId);
  app.map.addLayer({ id: "studio-lines-road", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "road"], ["!=", ["get", "road_type"], "bridge"], ["!=", ["get", "road_type"], "tunnel"], ["!=", ["get", "covered"], "yes"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["match", ["get", "road_type"], "primary", "#dc2626", "trunk", "#b91c1c", "motorway", "#991b1b", "secondary", "#ea580c", "service", "#a8a29e", "#f59e0b"], "line-width": ["interpolate", ["linear"], ["zoom"], 13, 2.5, 16, 4, 18, 7], "line-opacity": 0.95 } }, beforeId);
  app.map.addLayer({ id: "studio-lines-road-covered", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "road"], ["==", ["get", "covered"], "yes"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#f59e0b", "line-width": ["interpolate", ["linear"], ["zoom"], 13, 2.5, 16, 4, 18, 6], "line-dasharray": [2, 1.4], "line-opacity": 0.95 } }, beforeId);
  app.map.addLayer({ id: "studio-lines-path", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "path"], ["!=", ["get", "road_type"], "steps"], ["!=", ["get", "road_type"], "corridor"], ["!=", ["get", "road_type"], "bridge"], ["!=", ["get", "road_type"], "tunnel"], ["!=", ["get", "covered"], "yes"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["match", ["get", "road_type"], "cycleway", "#38bdf8", "#22c55e"], "line-width": ["interpolate", ["linear"], ["zoom"], 13, 1.5, 16, 2.5, 18, 4], "line-opacity": 0.95 } }, beforeId);
  app.map.addLayer({ id: "studio-lines-path-covered", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "path"], ["any", ["==", ["get", "covered"], "yes"], ["==", ["get", "road_type"], "corridor"]]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#2dd4bf", "line-width": ["interpolate", ["linear"], ["zoom"], 13, 1.8, 16, 3, 18, 4.5], "line-dasharray": [2, 1.4], "line-opacity": 0.95 } }, beforeId);
  app.map.addLayer({ id: "studio-lines-path-steps", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "path"], ["==", ["get", "road_type"], "steps"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#c084fc", "line-width": 3, "line-dasharray": [1.2, 1], "line-opacity": 0.95 } }, beforeId);
  app.map.addLayer({ id: "studio-lines-bridge", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["any", ["==", ["get", "road_type"], "bridge"], ["==", ["get", "road_type"], "tunnel"]]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["match", ["get", "road_type"], "tunnel", "#334155", "#94a3b8"], "line-width": 4, "line-dasharray": [3, 2], "line-opacity": 0.95 } }, beforeId);
  app.map.addLayer({ id: "studio-points", type: "circle", source: "studio-features", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 6, "circle-color": ["case", ["==", ["get", "kind"], "building"], "#4f8ff7", "#e11d2e"], "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, beforeId);
  app.map.addLayer({ id: "studio-selected-line", type: "line", source: "studio-selected", filter: ["!=", ["geometry-type"], "Point"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#e11d2e", "line-width": 5, "line-opacity": 0.55 } }, beforeId);
  app.map.addLayer({ id: "studio-selected-point", type: "circle", source: "studio-selected", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 10, "circle-color": "rgba(225,29,46,0.25)", "circle-stroke-color": "#e11d2e", "circle-stroke-width": 2 } }, beforeId);
  app.map.addLayer({ id: "studio-draft-fill", type: "fill", source: "studio-draft", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#22d3ee", "fill-opacity": 0.25 } }, beforeId);
  app.map.addLayer({ id: "studio-draft-line", type: "line", source: "studio-draft", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": "#22d3ee", "line-width": 3, "line-dasharray": [2, 1.5] } }, beforeId);
  app.map.addLayer({ id: "studio-draft-points", type: "circle", source: "studio-draft", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 5, "circle-color": "#22d3ee", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, beforeId);
  app.map.addLayer({ id: "studio-draft-guide-line", type: "line", source: "studio-draft-guide", filter: ["!=", ["geometry-type"], "Point"], layout: { "line-cap": "round" }, paint: { "line-color": "#22d3ee", "line-width": 2, "line-dasharray": [2, 1.5], "line-opacity": 0.9 } }, beforeId);
  app.map.addLayer({ id: "studio-preview-fill", type: "fill", source: "studio-preview", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#e879f9", "fill-opacity": 0.18 } }, beforeId);
  app.map.addLayer({ id: "studio-preview-line", type: "line", source: "studio-preview", filter: ["!=", ["geometry-type"], "Point"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#e879f9", "line-width": 3.5, "line-dasharray": [2, 1.2] } }, beforeId);
  app.map.addLayer({ id: "studio-preview-point", type: "circle", source: "studio-preview", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 6, "circle-color": "#e879f9", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, beforeId);
}

function studioFeatureFC(): { type: "FeatureCollection"; features: unknown[] } {
  return {
    type: "FeatureCollection",
    features: app.studioFeatures.filter((f) => visibleKinds.has(f.kind)).map((f) => ({
      type: "Feature",
      id: f.id,
      properties: { id: f.id, kind: f.kind, name: f.properties.name, road_type: f.properties.road_type ?? "", covered: f.properties.covered ?? "", surface: f.properties.surface ?? "" },
      geometry: f.geometry,
    })),
  };
}

function refreshStudioLayers(): void {
  ensureStudioLayers();
  (app.map.getSource("studio-features") as maplibregl.GeoJSONSource).setData(studioFeatureFC() as never);
  const sel = app.studioFeatures.find((f) => f.id === app.selectedStudioId);
  const selectedIds = selectedStudioIds.length > 0 ? selectedStudioIds : (sel ? [sel.id] : []);
  (app.map.getSource("studio-selected") as maplibregl.GeoJSONSource).setData({
    type: "FeatureCollection",
    features: app.studioFeatures.filter((x) => selectedIds.includes(x.id)).map((x) => ({ type: "Feature", properties: { id: x.id }, geometry: x.geometry })),
  } as never);
  syncBuildingModels();
}

function pushUndoSnapshot(label = "Edit"): void {
  undoStack.push({ label, state: JSON.stringify(app.studioFeatures), count: app.studioFeatures.length });
  if (undoStack.length > app.appSettings.studioUndoLimit) undoStack.shift();
  redoStack = [];
  updateStudioUndoButtons();
  renderStudioHistory();
}

function renderStudioHistory(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioHistory");
  if (!host) return;
  host.replaceChildren();
  if (undoStack.length === 0 && redoStack.length === 0) {
    host.appendChild(app.mk("div", "studio__hint", "Undoable operations this session will appear here."));
    return;
  }
  undoStack.slice().reverse().forEach((entry, fromTop) => {
    const btn = app.mk("button", "studio-history__row", `${entry.label} · ${entry.count} features`);
    btn.type = "button";
    btn.title = `Click to undo back to before “${entry.label}”`;
    btn.addEventListener("click", () => {
      for (let i = 0; i <= fromTop; i++) undoStudio();
    });
    host.appendChild(btn);
  });
  redoStack.slice().reverse().forEach((entry) => {
    const row = app.mk("button", "studio-history__row studio-history__row--redo", `↷ ${entry.label}`);
    row.type = "button";
    row.title = "Click to redo this operation";
    row.addEventListener("click", () => redoStudio());
    host.appendChild(row);
  });
}

function updateStudioUndoButtons(): void {
  if (studioUndoBtn) studioUndoBtn.disabled = undoStack.length === 0;
  if (studioRedoBtn) studioRedoBtn.disabled = redoStack.length === 0;
}

export function commitStudioChange(): void {
  persistStudioDraft();
  refreshStudioLayers();
  renderFeatureList();
  renderInspector();
  renderVertexMarkers();
  updateStudioChangeCounts();
  updateStudioMeasure();
  app.scheduleServerPush();
}

function undoStudio(): void {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push({ label: prev.label, state: JSON.stringify(app.studioFeatures), count: app.studioFeatures.length });
  app.setStudioFeatures(JSON.parse(prev.state) as StudioFeature[]);
  app.setSelectedStudioId(null);
  selectedStudioIds = [];
  selectedVertex = null;
  updateStudioUndoButtons();
  commitStudioChange();
  renderStudioHistory();
  updateStudioSelInfo();
}

function redoStudio(): void {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push({ label: next.label, state: JSON.stringify(app.studioFeatures), count: app.studioFeatures.length });
  app.setStudioFeatures(JSON.parse(next.state) as StudioFeature[]);
  app.setSelectedStudioId(null);
  selectedStudioIds = [];
  selectedVertex = null;
  updateStudioUndoButtons();
  commitStudioChange();
  renderStudioHistory();
  updateStudioSelInfo();
}

studioUndoBtn?.addEventListener("click", undoStudio);

studioRedoBtn?.addEventListener("click", redoStudio);

const KIND_LABELS: Record<StudioKind, string> = { place: "Places", building: "Buildings", road: "Roads", path: "Footpaths" };

const studioKindOpacity: Record<StudioKind, number> = { place: 1, building: 1, road: 1, path: 1 };

function setStudioKindOpacity(kind: StudioKind, v: number): void {
  studioKindOpacity[kind] = v;
  const set = (id: string, prop: "circle-opacity" | "fill-opacity" | "line-opacity", val: number) => { if (app.map.getLayer(id)) app.map.setPaintProperty(id, prop, val); };
  if (kind === "place") set("studio-points", "circle-opacity", 0.9 * v);
  else if (kind === "building") set("studio-poly-fill", "fill-opacity", 0.35 * v);
  else if (kind === "road") set("studio-lines-road", "line-opacity", 0.95 * v);
  else set("studio-lines-path", "line-opacity", 0.95 * v);
}

function applyStudioCategoryFilters(): void {
  const hidden: string[] = [];
  if (!studioOverlayCats.transport) hidden.push("transport");
  if (!studioOverlayCats.parking) hidden.push("parking");
  if (!studioOverlayCats.boundaries) hidden.push("grounds", "residential_area");
  const build = (base: unknown): unknown => {
    const terms: unknown[] = [];
    if (base) terms.push(base);
    for (const c of hidden) terms.push(["!=", ["get", "category"], c]);
    if (terms.length === 0) return null;
    return terms.length === 1 ? terms[0] : ["all", ...terms];
  };
  const apply = (id: string, base: unknown) => { if (app.map.getLayer(id)) app.map.setFilter(id, build(base) as never); };
  apply("places-fill", null);
  apply("places-points", ["==", ["geometry-type"], "Point"]);
  apply("places-labels", null);
}

function capturePlacesFilters(): Map<string, unknown> {
  const m = new Map<string, unknown>();
  for (const id of ["places-fill", "places-points", "places-labels"]) {
    if (app.map.getLayer(id)) m.set(id, app.map.getFilter(id));
  }
  return m;
}

function restorePlacesFilters(saved: Map<string, unknown>): void {
  for (const [id, filter] of saved) {
    if (app.map.getLayer(id)) app.map.setFilter(id, filter as never);
  }
}

function renderStudioLayersPanel(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioLayers");
  if (!host) return;
  host.replaceChildren();
  for (const kind of Object.keys(KIND_LABELS) as StudioKind[]) {
    const row = document.createElement("label");
    row.className = "settings-row studio-layer-row";
    const label = document.createElement("span");
    label.textContent = `${KIND_LABELS[kind]} (${app.studioFeatures.filter((f) => f.kind === kind).length})`;
    const opacity = document.createElement("input");
    opacity.type = "range";
    opacity.min = "10";
    opacity.max = "100";
    opacity.value = String(Math.round(studioKindOpacity[kind] * 100));
    opacity.className = "studio-layer-opacity";
    opacity.setAttribute("aria-label", `${KIND_LABELS[kind]} opacity`);
    opacity.title = `${KIND_LABELS[kind]} opacity`;
    opacity.addEventListener("input", () => setStudioKindOpacity(kind, Number(opacity.value) / 100));
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = visibleKinds.has(kind);
    toggle.setAttribute("aria-label", `Show ${KIND_LABELS[kind]}`);
    toggle.addEventListener("change", () => {
      if (toggle.checked) visibleKinds.add(kind); else visibleKinds.delete(kind);
      refreshStudioLayers();
    });
    row.append(label, opacity, toggle);
    host.appendChild(row);
    const toolsRow = document.createElement("div");
    toolsRow.className = "studio-layer-tools";
    const lockBtn = app.mk("button", `button button--secondary button--small studio-layer-lock${studioLockedKinds.has(kind) ? " button--active" : ""}`, studioLockedKinds.has(kind) ? `Unlock ${KIND_LABELS[kind]}` : `Lock ${KIND_LABELS[kind]}`);
    lockBtn.type = "button";
    lockBtn.dataset.kind = kind;
    lockBtn.setAttribute("aria-pressed", String(studioLockedKinds.has(kind)));
    lockBtn.addEventListener("click", () => {
      if (studioLockedKinds.has(kind)) studioLockedKinds.delete(kind); else studioLockedKinds.add(kind);
      renderStudioLayersPanel();
      renderVertexMarkers();
      app.toast(studioLockedKinds.has(kind) ? `${KIND_LABELS[kind]} locked — its features can no longer be edited.` : `${KIND_LABELS[kind]} unlocked.`);
    });
    const isolateBtn = app.mk("button", "button button--secondary button--small studio-layer-isolate", "Isolate");
    isolateBtn.type = "button";
    isolateBtn.title = `Show only ${KIND_LABELS[kind]}`;
    isolateBtn.addEventListener("click", () => {
      visibleKinds.clear();
      visibleKinds.add(kind);
      refreshStudioLayers();
      renderStudioLayersPanel();
    });
    const selectAllBtn = app.mk("button", "button button--secondary button--small studio-layer-selectall", "Select all");
    selectAllBtn.type = "button";
    const kindIds = app.studioFeatures.filter((x) => x.kind === kind).map((x) => x.id);
    selectAllBtn.disabled = kindIds.length === 0;
    selectAllBtn.addEventListener("click", () => {
      selectedStudioIds = [...kindIds];
      app.setSelectedStudioId(kindIds[kindIds.length - 1] ?? null);
      selectedVertex = null;
      refreshStudioLayers();
      renderFeatureList();
      renderInspector();
      updateStudioSelInfo();
    });
    toolsRow.append(lockBtn, isolateBtn, selectAllBtn);
    host.appendChild(toolsRow);
  }
  const extra = (labelText: string, checked: boolean, onChange: (v: boolean) => void): void => {
    const row = document.createElement("label");
    row.className = "settings-row studio-layer-row";
    const label = document.createElement("span");
    label.textContent = labelText;
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = checked;
    toggle.setAttribute("aria-label", labelText);
    toggle.addEventListener("change", () => onChange(toggle.checked));
    row.append(label, toggle);
    host.appendChild(row);
  };
  extra("3D buildings", app.mapPreferences.buildings3d && !app.mapPreferences.reducedDetail, (v) => {
    app.mapPreferences.buildings3d = v;
    if (v) app.mapPreferences.reducedDetail = false;
    app.applyFootprintVisibility();
    app.saveMapPreferences();
    app.syncModeButtons();
  });
  extra("Terrain", app.mapPreferences.terrain, (v) => {
    app.mapPreferences.terrain = v;
    if (v) app.mapPreferences.buildings3d = true;
    app.setTerrain(v);
    app.applyFootprintVisibility();
    app.saveMapPreferences();
    app.syncModeButtons();
  });
  extra("Surveyed features", app.mapPreferences.surveyPins, (v) => {
    app.mapPreferences.surveyPins = v;
    app.setLayerGroupVisibility(["survey-points"], v);
    app.setLayerGroupVisibility(["survey-labels"], v && app.mapPreferences.placeLabels);
    app.saveMapPreferences();
  });
  extra("Place labels", app.mapPreferences.placeLabels, (v) => {
    app.mapPreferences.placeLabels = v;
    app.setLayerGroupVisibility(["places-labels"], v);
    app.setLayerGroupVisibility(["survey-labels"], v && app.mapPreferences.surveyPins);
    app.saveMapPreferences();
  });
  extra("Transport places", studioOverlayCats.transport, (v) => { studioOverlayCats.transport = v; applyStudioCategoryFilters(); });
  extra("Parking places", studioOverlayCats.parking, (v) => { studioOverlayCats.parking = v; applyStudioCategoryFilters(); });
  extra("Boundaries & grounds", studioOverlayCats.boundaries, (v) => { studioOverlayCats.boundaries = v; applyStudioCategoryFilters(); });
  extra("3D building models (authored)", buildingModelsVisible, (v) => { buildingModelsVisible = v; app.applyFootprintVisibility(); syncBuildingModels(true); });
  extra("Photorealistic 3D buildings", app.appSettings.photoreal3d, (v) => { app.updateSetting("photoreal3d", v); void app.applyPhotorealMode(); });
  extra("Surveyed paths (reference)", true, (v) => { app.setLayerGroupVisibility(["survey-paths-line"], v); });
  host.appendChild(app.mk("div", "studio__hint", "Road colours: primary red, secondary orange, campus amber, service grey; footpaths green, cycleways blue, covered walkways teal dashed, steps purple, bridges grey, tunnels dark. Lock protects a layer from editing; Isolate shows one kind; Select all selects the whole layer."));
}

/* --- Background imagery (iD-style selector, studio-scoped) -------------
 * Sources with attribution/tracing notes. Esri World Imagery follows
 * Esri's community tracing terms; OSM Standard is CC BY-SA. Bing imagery
 * is intentionally not offered: current Bing tile services require a
 * paid key and are not licensed for this use. Alignment offsets are not
 * supported by MapLibre raster layers, so the panel simply says so. */
const STUDIO_BG_INFO: Record<typeof studioBgState.source, string> = {
  vector: "OpenStreetMap vector basemap — © OpenStreetMap contributors / OpenFreeMap (ODbL). Tracing permitted.",
  "osm-standard": "OSM Standard raster — © OpenStreetMap contributors (CC BY-SA 2.0). Tracing permitted.",
  satellite: "Satellite imagery (Esri World Imagery or Stadia Alidade, whichever provider is active) - attribution is shown on the map. Tracing: follow the active provider's terms; do not extract or bulk-download imagery.",
};

let osmStandardLayerReady = false;

let studioBgInitialized = false;

function ensureOsmStandardLayer(): void {
  if (osmStandardLayerReady) return;
  osmStandardLayerReady = true;
  if (!app.map.getSource("osm-standard")) {
    app.map.addSource("osm-standard", { type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], tileSize: 256, attribution: "© OpenStreetMap contributors (CC BY-SA)" });
  }
  if (!app.map.getLayer("osm-standard")) {
    app.map.addLayer({ id: "osm-standard", type: "raster", source: "osm-standard", layout: { visibility: "none" } }, app.map.getStyle().layers?.find((l) => l.type === "symbol")?.id);
  }
}

function applyStudioBackground(source: typeof studioBgState.source, opacity = studioBgState.opacity): void {
  studioBgState.source = source;
  studioBgState.opacity = opacity;
  for (const radio of studioEl.querySelectorAll<HTMLInputElement>('input[name="studio-bg-src"]')) {
    radio.checked = radio.value === source;
  }
  const op = studioEl.querySelector<HTMLInputElement>("#studioBgOpacity");
  if (op) op.value = String(Math.round(opacity * 100));
  studioEl.dataset.background = source;
  studioEl.dataset.bgOpacity = String(opacity);
  if (source === "satellite") {
    const providerReady = app.satelliteProvider === "stadia" ? app.stadiaLayerReady : app.satelliteLayerReady;
    if (!providerReady) { app.toast("Satellite imagery is still loading."); return; }
    app.setBasemap(true);
    if (app.map.getLayer("osm-standard")) app.map.setLayoutProperty("osm-standard", "visibility", "none");
    const activeLayer = app.satelliteProvider === "stadia" ? "stadia-imagery" : "satellite-imagery";
    if (app.map.getLayer(activeLayer)) app.map.setPaintProperty(activeLayer, "raster-opacity", opacity);
  } else {
    app.setBasemap(false);
    ensureOsmStandardLayer();
    if (app.map.getLayer("osm-standard")) {
      app.map.setLayoutProperty("osm-standard", "visibility", source === "osm-standard" ? "visible" : "none");
      if (source === "osm-standard") app.map.setPaintProperty("osm-standard", "raster-opacity", opacity);
    }
  }
  const info = studioEl.querySelector<HTMLElement>("#studioBgInfo");
  if (info) info.textContent = `${STUDIO_BG_INFO[source]} Alignment offset is not supported by this map engine.`;
  syncStudioHeaderHeight();
}

for (const radio of studioEl.querySelectorAll<HTMLInputElement>('input[name="studio-bg-src"]')) {
  radio.addEventListener("change", () => {
    if (radio.checked) applyStudioBackground(radio.value as typeof studioBgState.source);
  });
}

studioEl.querySelector<HTMLInputElement>("#studioBgOpacity")?.addEventListener("input", (e) => {
  applyStudioBackground(studioBgState.source, Number((e.target as HTMLInputElement).value) / 100);
});

/* Shortcuts live in the rail's ? panel (and the ? key) — no header button. */
function renderFeatureList(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioFeatureList");
  if (!host) return;
  host.replaceChildren();
  renderStudioLayersPanel();
  const query = studioListQuery.trim().toLowerCase();
  const matches = (f: StudioFeature): boolean =>
    !query ||
    (f.properties.name || "").toLowerCase().includes(query) ||
    KIND_LABELS[f.kind].toLowerCase().includes(query) ||
    (f.properties.category ?? "").toLowerCase().includes(query) ||
    (f.properties.road_type ?? "").toLowerCase().includes(query) ||
    f.id.toLowerCase().includes(query);
  if (app.studioFeatures.length === 0) {
    host.appendChild(app.mk("div", "studio__hint", "No features yet — draw one with the tools above."));
    return;
  }
  let shown = 0;
  for (const kind of Object.keys(KIND_LABELS) as StudioKind[]) {
    const items = app.studioFeatures.filter((f) => f.kind === kind && matches(f));
    if (items.length === 0) continue;
    shown += items.length;
    host.appendChild(app.mk("div", "panel-section-title", `${KIND_LABELS[kind]} (${items.length})`));
    for (const f of items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `studio-feature-row${selectedStudioIds.includes(f.id) ? " studio-feature-row--active" : ""}`;
      const nm = document.createElement("span");
      nm.textContent = f.properties.name || "(unnamed)";
      const chip = document.createElement("span");
      chip.className = `survey-status survey-status--${f.properties.verification}`;
      chip.textContent = f.properties.verification;
      const chipsWrap = document.createElement("span");
      chipsWrap.className = "studio-feature-row__chips";
      const syncRec = getGeoSyncService()?.getRecord(f.id);
      const syncStatus = syncRec?.status ?? (publishedIdSet().has(f.id) ? "synchronized" : "draft");
      const syncChip = document.createElement("span");
      syncChip.className = `survey-status sync-status sync-status--${syncStatus}`;
      syncChip.textContent = ({ draft: "Draft", validating: "Validating", published: "Published", synchronizing: "Syncing…", synchronized: "Synced", failed: "Sync failed", "needs-review": "Needs review" } as Record<string, string>)[syncStatus] ?? syncStatus;
      syncChip.title = syncRec?.message ?? (syncStatus === "draft" ? "Not published yet — Publish registers this feature automatically" : "Registered from the published dataset");
      chipsWrap.append(chip, syncChip);
      b.append(nm, chipsWrap);
      b.addEventListener("click", (e) => {
        selectStudioFeature(f.id, true, { additive: e.shiftKey });
        /* Clear the slide-over panel so it doesn't cover the selected feature. */
        if (!e.shiftKey) setStudioPanel(null);
      });
      host.appendChild(b);
    }
  }
  if (shown === 0) host.appendChild(app.mk("div", "studio__hint", `No features match “${studioListQuery.trim()}”.`));
}

function updateStudioSelInfo(): void {
  const el = studioEl.querySelector<HTMLElement>("#studioSelInfo");
  if (!el) return;
  el.textContent = selectedStudioIds.length === 0
    ? "No selection"
    : selectedStudioIds.length === 1
      ? `Selected: ${app.studioFeatures.find((x) => x.id === app.selectedStudioId)?.properties.name || app.selectedStudioId}`
      : `${selectedStudioIds.length} features selected`;
  updateStudioMeasure();
}

function applyStudioSelection(id: string | null, fly: boolean, additive = false): void {
  if (!id) {
    selectedStudioIds = [];
    app.setSelectedStudioId(null);
  } else if (additive) {
    if (selectedStudioIds.includes(id)) {
      selectedStudioIds = selectedStudioIds.filter((x) => x !== id);
      app.setSelectedStudioId(selectedStudioIds[selectedStudioIds.length - 1] ?? null);
    } else {
      selectedStudioIds = [...selectedStudioIds, id];
      app.setSelectedStudioId(id);
    }
  } else {
    selectedStudioIds = [id];
    app.setSelectedStudioId(id);
  }
  if (app.selectedStudioId && !selectedStudioIds.includes(app.selectedStudioId)) selectedStudioIds = [app.selectedStudioId];
  if (!app.selectedStudioId) selectedStudioIds = [];
  selectedVertex = null;
  const f = app.studioFeatures.find((x) => x.id === app.selectedStudioId);
  if (f && fly) {
    const c = geometryCentroid(f.geometry);
    app.map.flyTo({ center: c, zoom: Math.max(app.map.getZoom(), 16), duration: 600 });
  }
  refreshStudioLayers();
  renderFeatureList();
  renderInspector();
  renderVertexMarkers();
  updateStudioSelInfo();
}

export function selectStudioFeature(id: string | null, fly = false, opts?: { additive?: boolean }): void {
  const additive = opts?.additive === true;
  let resultingPrimary: string | null;
  if (!id) resultingPrimary = null;
  else if (additive && selectedStudioIds.includes(id)) {
    resultingPrimary = id === app.selectedStudioId ? (selectedStudioIds.filter((x) => x !== id).pop() ?? null) : app.selectedStudioId;
  } else resultingPrimary = id;
  if (resultingPrimary !== app.selectedStudioId && studioInspectorDirty && !studioGuardBypass) {
    confirmStudioDiscard({
      title: "Unsaved feature edits",
      body: "The selected feature has unsaved inspector edits. Save them before switching, discard them, or cancel to keep editing.",
      saveLabel: "Save & switch",
      leaveLabel: "Discard & switch",
      onProceed: () => {
        studioGuardBypass = true;
        studioInspectorDirty = false;
        applyStudioSelection(id, fly, additive);
        studioGuardBypass = false;
      },
    });
    return;
  }
  applyStudioSelection(id, fly, additive);
}

function collectCoords(geom: { coordinates: unknown }): [number, number][] {
  const pts: [number, number][] = [];
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") pts.push([c[0] as number, c[1] as number]);
    else if (Array.isArray(c)) c.forEach(walk);
  };
  walk(geom.coordinates);
  return pts;
}

function snapPoint(pt: [number, number], excludeVertex?: [number, number]): [number, number] {
  if (!app.appSettings.studioSnap) return pt;
  const target = app.map.project(pt as unknown as maplibregl.LngLatLike);
  let bestVertex: [number, number] | null = null;
  let bestVertexPx = app.appSettings.studioSnapTolerancePx;
  let bestSeg: [number, number] | null = null;
  let bestSegPx = Math.max(4, app.appSettings.studioSnapTolerancePx - 4);
  const considerVertex = (c: [number, number]) => {
    if (excludeVertex && c[0] === excludeVertex[0] && c[1] === excludeVertex[1]) return;
    const px = app.map.project(c as unknown as maplibregl.LngLatLike);
    const d = Math.hypot(px.x - target.x, px.y - target.y);
    if (d < bestVertexPx) { bestVertexPx = d; bestVertex = c; }
  };
  const considerSegment = (a: [number, number], b: [number, number]) => {
    const pa = app.map.project(a as unknown as maplibregl.LngLatLike);
    const pb = app.map.project(b as unknown as maplibregl.LngLatLike);
    const dx = pb.x - pa.x, dy = pb.y - pa.y;
    const len2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((target.x - pa.x) * dx + (target.y - pa.y) * dy) / len2));
    const cx = pa.x + dx * t, cy = pa.y + dy * t;
    const d = Math.hypot(cx - target.x, cy - target.y);
    if (d < bestSegPx) {
      bestSegPx = d;
      bestSeg = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
  };
  const considerLine = (pts: [number, number][], closed: boolean) => {
    pts.forEach((p) => considerVertex(p));
    for (let i = 0; i + 1 < pts.length; i++) considerSegment(pts[i], pts[i + 1]);
    if (closed && pts.length > 2) considerSegment(pts[pts.length - 1], pts[0]);
  };
  for (const f of app.studioFeatures) {
    for (const ring of featureRings(f)) considerLine(ring.pts, f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon");
  }
  for (const pth of app.surveyPaths) considerLine(pth.points, false);
  return bestVertex ?? bestSeg ?? pt;
}

export function clearDraftVisuals(): void {
  for (const m of draftMarkers) m.remove();
  draftMarkers = [];
  const src = app.map.getSource("studio-draft") as maplibregl.GeoJSONSource | undefined;
  src?.setData({ type: "FeatureCollection", features: [] });
  const guide = app.map.getSource("studio-draft-guide") as maplibregl.GeoJSONSource | undefined;
  guide?.setData({ type: "FeatureCollection", features: [] });
  const hud = studioEl.querySelector<HTMLElement>("#studioDrawHud");
  if (hud) hud.hidden = true;
}

function snapTargetLabel(snapped: [number, number], raw: [number, number]): string | null {
  for (const f of app.studioFeatures) {
    for (const ring of featureRings(f)) {
      for (const v of ring.pts) {
        if (haversineM(snapped, v) < 0.5) {
          if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") return "building corner";
          const ends = [ring.pts[0], ring.pts[ring.pts.length - 1]];
          return ends.some((en) => haversineM(snapped, en) < 0.5) ? "line endpoint" : "vertex";
        }
      }
    }
    if (f.geometry.type === "Point" && haversineM(snapped, collectCoords(f.geometry)[0] ?? snapped) < 0.5) return "place point";
  }
  return haversineM(snapped, raw) > 0.01 ? "segment" : null;
}

function angleLockedPoint(last: [number, number], pointPx: { x: number; y: number }): [number, number] {
  const a = app.map.project(last as unknown as maplibregl.LngLatLike);
  const dx = pointPx.x - a.x, dy = pointPx.y - a.y;
  const len = Math.hypot(dx, dy);
  const snappedRad = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const ll = app.map.unproject([a.x + len * Math.cos(snappedRad), a.y + len * Math.sin(snappedRad)]);
  return [ll.lng, ll.lat];
}

function updateDraftHud(cursorPt?: [number, number], meta?: { angleLocked?: boolean; snapLabel?: string | null; px?: { x: number; y: number } }): void {
  const hud = studioEl.querySelector<HTMLElement>("#studioDrawHud");
  if (!hud) return;
  if (app.draftPoints.length === 0 && !meta?.snapLabel) { hud.hidden = true; return; }
  let total = 0;
  for (let i = 1; i < app.draftPoints.length; i++) total += haversineM(app.draftPoints[i - 1], app.draftPoints[i]);
  let lastSeg = total;
  if (cursorPt && app.draftPoints.length > 0) {
    lastSeg = haversineM(app.draftPoints[app.draftPoints.length - 1], cursorPt);
    total += lastSeg;
  }
  const parts = app.draftPoints.length > 0 ? [
    `segment ${formatStudioLength(lastSeg)}`,
    `total ${formatStudioLength(total)}`,
    `${app.draftPoints.length} vertex${app.draftPoints.length === 1 ? "" : "es"}`,
  ] : [];
  const isArea = app.studioTool === "building" || app.studioTool === "hole";
  if (isArea && cursorPt && app.draftPoints.length >= 2) {
    const a = app.map.project(app.draftPoints[0] as unknown as maplibregl.LngLatLike);
    const b = app.map.project(cursorPt as unknown as maplibregl.LngLatLike);
    if (Math.hypot(a.x - b.x, a.y - b.y) < 20) parts.push("click the first vertex to close");
  }
  if (meta?.snapLabel) parts.push(`Snap: ${meta.snapLabel}`);
  if (meta?.angleLocked) parts.push("angle locked 45°");
  hud.textContent = parts.join(" · ");
  hud.hidden = false;
  if (meta?.px) {
    hud.style.left = `${meta.px.x + 14}px`;
    hud.style.top = `${meta.px.y + 10}px`;
    hud.classList.toggle("studio-draw-hud--flip", meta.px.x > window.innerWidth - 280);
  }
}

function renderDraftVisuals(cursorPt?: [number, number], meta?: { angleLocked?: boolean; snapLabel?: string | null; px?: { x: number; y: number } }): void {
  ensureStudioLayers();
  for (const m of draftMarkers) m.remove();
  const isArea = app.studioTool === "building" || app.studioTool === "hole";
  draftMarkers = app.draftPoints.map((c, i) => {
    const el = document.createElement("div");
    el.className = `studio-vertex studio-vertex--draft${i === 0 ? " studio-vertex--first" : ""}${i === app.draftPoints.length - 1 && app.draftPoints.length > 1 ? " studio-vertex--last" : ""}${isArea && i === 0 && app.draftPoints.length >= 2 ? " studio-vertex--close" : ""}`;
    return new maplibregl.Marker({ element: el }).setLngLat(c).addTo(app.map);
  });
  const kind = app.studioTool;
  const features: unknown[] = [];
  if (app.draftPoints.length >= 2 && kind !== "building") {
    features.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: app.draftPoints } });
  }
  if ((kind === "building" || kind === "hole") && app.draftPoints.length >= 3) {
    features.push({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[...app.draftPoints, app.draftPoints[0]]] } });
  }
  for (const c of app.draftPoints) features.push({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: c } });
  (app.map.getSource("studio-draft") as maplibregl.GeoJSONSource).setData({ type: "FeatureCollection", features } as never);
  /* Live guide: dashed preview to the cursor + closing segment for areas. */
  const guide: unknown[] = [];
  if (cursorPt && app.draftPoints.length >= 1) {
    guide.push({ type: "Feature", properties: { role: "preview" }, geometry: { type: "LineString", coordinates: [...app.draftPoints, cursorPt] } });
  }
  if (isArea && app.draftPoints.length >= 2) {
    guide.push({ type: "Feature", properties: { role: "close" }, geometry: { type: "LineString", coordinates: [cursorPt ?? app.draftPoints[app.draftPoints.length - 1], app.draftPoints[0]] } });
  }
  (app.map.getSource("studio-draft-guide") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: guide } as never);
  updateDraftHud(cursorPt ?? app.draftPoints[app.draftPoints.length - 1], meta);
}

function newStudioId(kind: StudioKind): string {
  return `studio-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function finishDraft(): void {
  // Dedupe consecutive near-identical points (double-click fires clicks too)
  let pts: [number, number][] = [];
  for (const p of app.draftPoints) {
    const last = pts[pts.length - 1];
    if (!last || haversineM(last, p) >= 2) pts.push(p);
  }
  if (drawMode === "freehand" && (app.studioTool === "road" || app.studioTool === "path")) {
    const simplified = simplifyLine(pts, 1.2);
    if (simplified.length >= 2) pts = simplified;
  }
  app.setDraftPoints(pts);
  if (app.studioTool === "hole") {
    const target = app.studioFeatures.find((x) => x.id === holeTargetId);
    if (!target) { app.toast("Select a building first, then choose Add hole."); return; }
    if (pts.length < 3) { app.toast("A hole needs at least 3 points. Keep clicking, or press Esc to cancel."); return; }
    if (target.geometry.type !== "Polygon" && target.geometry.type !== "MultiPolygon") { app.toast("Holes apply to building polygons."); return; }
    pushUndoSnapshot("Add hole");
    const ring: [number, number][] = [...pts, pts[0]];
    if (target.geometry.type === "Polygon") {
      target.geometry = { type: "Polygon", coordinates: [...(target.geometry.coordinates as [number, number][][]), ring] };
    } else {
      const polys = JSON.parse(JSON.stringify(target.geometry.coordinates)) as [number, number][][][];
      polys[0].push(ring);
      target.geometry = { type: "MultiPolygon", coordinates: polys };
    }
    target.updated_at = new Date().toISOString();
    app.setDraftPoints([]); clearDraftVisuals();
    holeTargetId = null;
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(target.id);
    studioAudit("hole", target.id);
    return;
  }
  if (app.studioTool === "building") {
    if (pts.length < 3) { app.toast("A building needs at least 3 points. Keep clicking, or press Esc to cancel."); return; }
    pushUndoSnapshot("Create building");
    const f: StudioFeature = {
      id: newStudioId("building"), kind: "building",
      geometry: { type: "Polygon", coordinates: [[...pts, pts[0]]] },
      properties: { name: "", category: "academic_block", verification: "provisional" },
      source: "studio", updated_at: new Date().toISOString(),
    };
    applyPendingStudioPreset(f);
    app.studioFeatures.push(f);
    app.setDraftPoints([]); clearDraftVisuals();
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(f.id);
    studioAudit("create", `building ${f.id}`);
    return;
  }
  if (app.studioTool === "road" || app.studioTool === "path") {
    if (pts.length < 2) { app.toast("A line needs at least 2 points. Keep clicking, or press Esc to cancel."); return; }
    const kind = app.studioTool;
    if (continueTargetId) {
      const target = app.studioFeatures.find((x) => x.id === continueTargetId);
      continueTargetId = null;
      if (target && target.geometry.type === "LineString") {
        const coords = (target.geometry.coordinates as [number, number][]).slice();
        const fromStart = haversineM(pts[0], coords[0]) <= haversineM(pts[0], coords[coords.length - 1]);
        const merged = fromStart ? [...pts.slice(1).reverse(), ...coords] : [...coords, ...pts];
        const dedupedMerged: [number, number][] = [];
        for (const p of merged) {
          const lastPt = dedupedMerged[dedupedMerged.length - 1];
          if (!lastPt || haversineM(lastPt, p) >= 2) dedupedMerged.push(p);
        }
        coords.length = 0;
        coords.push(...dedupedMerged);
        if (coords.length < 3) { app.toast("Click at least one new point beyond the existing endpoint."); return; }
        pushUndoSnapshot(`Continue ${kind}`);
        target.geometry = { ...target.geometry, coordinates: coords };
        target.updated_at = new Date().toISOString();
        app.setDraftPoints([]); clearDraftVisuals();
        setStudioTool("select");
        commitStudioChange();
        selectStudioFeature(target.id);
        studioAudit("continue", `${kind} ${target.id}`);
        return;
      }
    }
    pushUndoSnapshot(`Create ${kind}`);
    const f: StudioFeature = {
      id: newStudioId(kind), kind,
      geometry: { type: "LineString", coordinates: pts },
      properties: { name: "", road_type: kind === "path" ? "footway" : "residential", pedestrian: "yes", vehicle: kind === "road" ? "yes" : "no", verification: "provisional" },
      source: "studio", updated_at: new Date().toISOString(),
    };
    applyPendingStudioPreset(f);
    app.studioFeatures.push(f);
    app.setDraftPoints([]); clearDraftVisuals();
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(f.id);
    studioAudit("create", `${kind} ${f.id}`);
  }
}

export function setStudioTool(tool: typeof app.studioTool): void {
  if (app.draftPoints.length > 0 && !studioGuardBypass) {
    confirmStudioDiscard({
      title: "Discard unfinished drawing?",
      body: `You have drawn ${app.draftPoints.length} point${app.draftPoints.length === 1 ? "" : "s"} that have not been saved as a feature yet. Switching tools discards this drawing.`,
      leaveLabel: "Discard drawing",
      onProceed: () => {
        studioGuardBypass = true;
        setStudioTool(tool);
        studioGuardBypass = false;
      },
    });
    return;
  }
  app.setStudioTool(tool);
  app.setDraftPoints([]);
  continueTargetId = null;
  if (tool !== "hole") holeTargetId = null;
  studioSplitPending = null;
  snapGuideMarker?.remove();
  snapGuideMarker = null;
  clearDraftVisuals();
  for (const btn of studioEl.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
    const active = btn.dataset.tool === tool
      || (btn.dataset.tool === "road" && tool === "path")
      || (btn.dataset.tool === "building" && tool === "hole");
    btn.classList.toggle("tool-btn--active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  renderStudioPresetPanel();
  const hints: Record<string, string> = {
    select: "Click a feature to select it. Use Edit vertices to drag its points.",
    place: "Click the map to drop a new place, then name it in the inspector.",
    building: "Click corners of the footprint. Double-click (or Enter) to finish, Esc to cancel.",
    road: "Click along the road centreline. Double-click to finish. Endpoints snap to nearby junctions.",
    path: "Click along the footpath. Double-click to finish. Endpoints snap to nearby junctions.",
    edit: "Drag vertices to reshape. Click a white midpoint to add a vertex; click a vertex then Delete to remove it.",
    delete: "Click a feature to delete it (confirmation asked).",
    hole: "Click points inside the building to draw a hole. Double-click (or Enter) to finish, Esc to cancel.",
  };
  if (studioToolHint) studioToolHint.textContent = (hints[tool] ?? "") + (drawMode === "freehand" && (tool === "road" || tool === "path" || tool === "building" || tool === "hole") ? " Freehand tracing is ON: hold, trace, release." : "");
  const freehandBtn = studioEl.querySelector<HTMLButtonElement>("#studioFreehandBtn");
  freehandBtn?.setAttribute("aria-pressed", String(drawMode === "freehand"));
  freehandBtn?.classList.toggle("tool-btn--active", drawMode === "freehand");
  app.map.getCanvas().style.cursor = tool === "select" ? "" : "crosshair";
  renderVertexMarkers();
}

for (const btn of studioEl.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
  btn.addEventListener("click", () => {
    const t = btn.dataset.tool as typeof app.studioTool;
    if (t !== "select" && denyIfViewer()) return;
    setStudioTool(t);
  });
}

/* --- Freehand tracing: hold and trace over the real path; geographic
 *  vertices are sampled adaptively (distance + direction change), then the
 *  traced draft is simplified lightly on release. Editable vertices are
 *  preserved — nothing is baked into an irreversible curve. --- */
studioEl.querySelector<HTMLButtonElement>("#studioFreehandBtn")?.addEventListener("click", () => {
  drawMode = drawMode === "freehand" ? "click" : "freehand";
  const btn = studioEl.querySelector<HTMLButtonElement>("#studioFreehandBtn");
  btn?.setAttribute("aria-pressed", String(drawMode === "freehand"));
  btn?.classList.toggle("tool-btn--active", drawMode === "freehand");
  app.toast(drawMode === "freehand" ? "Freehand tracing on — hold the mouse and trace the road/footpath." : "Click-to-place drawing.");
});
function freehandBearingDeg(a: [number, number], b: [number, number]): number {
  const dx = (b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180);
  return (Math.atan2(dx, b[1] - a[1]) * 180) / Math.PI;
}

/* --- Ring-aware vertex access (points, lines, polygons, multipolygons,
 *     including holes — every ring is editable, not just the outer one) --- */
interface StudioRing { path: number[]; pts: [number, number][]; full: [number, number][] }

function featureRings(f: StudioFeature): StudioRing[] {
  const coords = f.geometry.coordinates as never;
  if (f.geometry.type === "Point") {
    const pt = coords as [number, number];
    return [{ path: [], pts: [pt], full: [pt] }];
  }
  if (f.geometry.type === "LineString") {
    const pts = (coords as [number, number][]).slice();
    return [{ path: [], pts, full: pts }];
  }
  const dedupe = (ring: [number, number][]) => (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring.slice());
  if (f.geometry.type === "Polygon") {
    return (coords as [number, number][][]).map((ring, i) => ({ path: [i], pts: dedupe(ring), full: ring }));
  }
  if (f.geometry.type === "MultiPolygon") {
    const out: StudioRing[] = [];
    (coords as [number, number][][][]).forEach((poly, pi) => {
      poly.forEach((ring, ri) => out.push({ path: [pi, ri], pts: dedupe(ring), full: ring }));
    });
    return out;
  }
  return [];
}

function ringArrayAt(f: StudioFeature, path: number[]): [number, number][] | null {
  let cur: unknown = f.geometry.coordinates;
  for (const i of path) {
    if (!Array.isArray(cur)) return null;
    cur = cur[i];
  }
  return Array.isArray(cur) ? (cur as [number, number][]) : null;
}

function setVertexPoint(f: StudioFeature, ref: StudioVertexRef, pt: [number, number]): void {
  if (f.geometry.type === "Point") { f.geometry = { type: "Point", coordinates: pt }; return; }
  const ring = ringArrayAt(f, ref.ringPath);
  if (!ring) return;
  ring[ref.index] = pt;
  if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") ring[ring.length - 1] = ring[0];
}

function getVertexPoint(f: StudioFeature, ref: StudioVertexRef): [number, number] | null {
  if (f.geometry.type === "Point") return f.geometry.coordinates as [number, number];
  const ring = ringArrayAt(f, ref.ringPath);
  return ring?.[ref.index] ?? null;
}

/** Insert after deduped vertex `index` (0-based, wraps on rings). */
function insertVertexAt(f: StudioFeature, ringPath: number[], index: number, pt: [number, number]): boolean {
  const ring = ringArrayAt(f, ringPath);
  if (!ring) return false;
  ring.splice(index + 1, 0, pt);
  if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") ring[ring.length - 1] = ring[0];
  return true;
}

function deleteVertexAt(f: StudioFeature, ref: StudioVertexRef): boolean {
  if (f.geometry.type === "Point") return false; // deleting a point deletes the feature (handled by caller)
  const ring = ringArrayAt(f, ref.ringPath);
  if (!ring) return false;
  const isArea = f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
  if (isArea && ring.length <= 4) { app.toast("An area ring needs at least 3 corners — vertex kept."); return false; }
  if (!isArea && ring.length <= 2) { app.toast("A line needs at least 2 points — vertex kept."); return false; }
  ring.splice(ref.index, 1);
  if (isArea) ring[ring.length - 1] = ring[0];
  return true;
}

function sameRingPath(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Check if moving vertex at `index` in `ring.path` to `newPt` would make the
 *  ring self-intersecting. Excludes the two edges that share this vertex. */
function wouldBeInvalidAfterMove(f: StudioFeature, ringPath: number[], index: number, newPt: [number, number]): boolean {
  const ring = featureRings(f).find((r) => sameRingPath(r.path, ringPath));
  if (!ring || ring.pts.length < 4) return false;
  const isArea = f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
  const modified = ring.pts.map((p, i) => (i === index ? newPt : p));
  const n = modified.length;
  const segCount = isArea ? n : n - 1;
  const edge = (i: number): { a: [number, number]; b: [number, number]; ia: number; ib: number } => ({
    a: modified[i],
    b: modified[(i + 1) % n],
    ia: i,
    ib: (i + 1) % n,
  });
  for (let i = 0; i < segCount; i++) {
    const e1 = edge(i);
    // Skip edges that share the moved vertex (they move with it by construction)
    if (e1.ia === index || e1.ib === index) continue;
    for (let j = i + 1; j < segCount; j++) {
      const e2 = edge(j);
      if (e2.ia === index || e2.ib === index) continue;
      if (e1.ia === e2.ia || e1.ia === e2.ib || e1.ib === e2.ia || e1.ib === e2.ib) continue;
      if (segmentsProperlyIntersect(e1.a, e1.b, e2.a, e2.b)) return true;
    }
  }
  return false;
}

/** Attempt to auto-fix a self-intersecting ring after a vertex drag.
 *  Returns a corrected point, or null if fix is not possible.
 *  Strategy: try the snapped point, then a midpoint toward the original position,
 *  then the original position (gives up). */
function autoFixIntersection(f: StudioFeature, ringPath: number[], index: number, snappedPt: [number, number]): [number, number] | null {
  // Get the original vertex position from the feature's rings
  const ring = featureRings(f).find((r) => sameRingPath(r.path, ringPath));
  if (!ring) return null;
  const originalIdx = ring.path.indexOf(index);
  if (originalIdx === -1) return null;
  const originalPt = ring.pts[originalIdx];
  // Try 1: snapped point
  if (!wouldBeInvalidAfterMove(f, ring.path, index, snappedPt)) return snappedPt;
  // Try 2: midpoint between original and snapped (50% toward snapped)
  const midPt: [number, number] = [
    (originalPt[0] + snappedPt[0]) / 2,
    (originalPt[1] + snappedPt[1]) / 2,
  ];
  if (!wouldBeInvalidAfterMove(f, ring.path, index, midPt)) return midPt;
  // Try 3: quarter-way toward snapped (closer to original)
  const quarterPt: [number, number] = [
    (3 * originalPt[0] + snappedPt[0]) / 4,
    (3 * originalPt[1] + snappedPt[1]) / 4,
  ];
  if (!wouldBeInvalidAfterMove(f, ring.path, index, quarterPt)) return quarterPt;
  // Give up
  return null;
}

export { autoFixIntersection };

function deleteSelectedVertex(): void {
  const f = app.studioFeatures.find((x) => x.id === selectedVertex?.featureId);
  if (!f || !selectedVertex) return;
  if (denyIfViewer()) return;
  if (denyIfLocked(f)) return;
  if (f.geometry.type === "Point") { confirmDeleteStudioFeatures([f.id]); return; }
  pushUndoSnapshot("Delete vertex");
  if (deleteVertexAt(f, selectedVertex)) {
    selectedVertex = null;
    f.updated_at = new Date().toISOString();
    commitStudioChange();
    renderVertexMarkers();
  }
}

function renderVertexMarkers(): void {
  for (const m of app.vertexMarkers) m.remove();
  app.setVertexMarkers([]);
  if (!app.studioOpenFlag || (app.studioTool !== "edit" && app.studioTool !== "select")) return;
  const f = app.studioFeatures.find((x) => x.id === app.selectedStudioId);
  if (!f || app.studioRole === "viewer" || studioLockedKinds.has(f.kind)) return;
  for (const ring of featureRings(f)) {
    ring.pts.forEach((pt, idx) => {
      const isSel = selectedVertex?.featureId === f.id && sameRingPath(selectedVertex.ringPath, ring.path) && selectedVertex.index === idx;
      const el = document.createElement("div");
      el.className = `studio-vertex${isSel ? " studio-vertex--selected" : ""}`;
      el.title = `Vertex ${idx + 1} — drag to move, click to select, Delete key removes`;
      const marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(pt).addTo(app.map);
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        suppressStudioMapClickUntil = Date.now() + 500;
        selectedVertex = { featureId: f.id, ringPath: ring.path, index: idx };
        renderVertexMarkers();
        renderInspector();
      });
      let dragOrig: [number, number] | null = null;
      marker.on("dragstart", () => { pushUndoSnapshot("Move vertex"); vertexDragActive = true; suppressStudioMapClickUntil = Date.now() + 800; dragOrig = [...(ring.pts[idx] ?? [])] as [number, number]; });
      marker.on("drag", () => {
        const ll = marker.getLngLat();
        const snappedPt: [number, number] = snapPoint([ll.lng, ll.lat], dragOrig ?? undefined);
        // Attempt auto-fix: if the dragged position would make the ring self-intersecting,
        // try to resolve it before committing the new position.
        const fixedPt = autoFixIntersection(f, ring.path, idx, snappedPt);
        const finalPt = fixedPt ?? snappedPt;
        setVertexPoint(f, { featureId: f.id, ringPath: ring.path, index: idx }, finalPt);
        f.updated_at = new Date().toISOString();
        refreshStudioLayers();
      });
      marker.on("dragend", () => {
        vertexDragActive = false;
        const ll = marker.getLngLat();
        setVertexPoint(f, { featureId: f.id, ringPath: ring.path, index: idx }, snapPoint([ll.lng, ll.lat], dragOrig ?? undefined));
        selectedVertex = { featureId: f.id, ringPath: ring.path, index: idx };
        f.updated_at = new Date().toISOString();
        commitStudioChange();
        renderVertexMarkers();
      });
      app.vertexMarkers.push(marker);
    });
    if (ring.pts.length >= 2 && f.geometry.type !== "Point") {
      ring.pts.forEach((pt, i) => {
        const next = ring.pts[(i + 1) % ring.pts.length];
        const mid: [number, number] = [(pt[0] + next[0]) / 2, (pt[1] + next[1]) / 2];
        const el = document.createElement("div");
        el.className = "studio-vertex studio-vertex--mid";
        el.title = "Add vertex here";
        const marker = new maplibregl.Marker({ element: el }).setLngLat(mid).addTo(app.map);
        el.addEventListener("click", (ev) => {
          ev.stopPropagation();
          suppressStudioMapClickUntil = Date.now() + 500;
          if (denyIfViewer()) return;
          if (denyIfLocked(f)) return;
          pushUndoSnapshot("Add vertex");
          if (insertVertexAt(f, ring.path, i, mid)) {
            f.updated_at = new Date().toISOString();
            commitStudioChange();
            renderVertexMarkers();
          }
        });
        app.vertexMarkers.push(marker);
      });
    }
  }
  /* Whole-feature move handle: drag the ✥ marker at the feature's centre to
     translate the entire geometry (footprint/line/point) in one gesture —
     previously only individual vertices could be dragged and everything else
     needed numeric east/north offsets in the inspector. */
  const allPts = featureRings(f).flatMap((r) => r.pts);
  if (allPts.length > 0) {
    const centre: [number, number] = [
      allPts.reduce((a, p) => a + p[0], 0) / allPts.length,
      allPts.reduce((a, p) => a + p[1], 0) / allPts.length,
    ];
    const el = document.createElement("div");
    el.className = "studio-move-handle";
    el.title = "Drag to move the whole feature";
    el.setAttribute("aria-label", "Drag to move the whole feature");
    el.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2v20M2 12h20M12 2l-3 3m3-3 3 3M12 22l-3-3m3 3 3-3M2 12l3-3m-3 3 3 3M22 12l-3-3m3 3-3 3"/></svg>`;
    const marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(centre).addTo(app.map);
    let origGeom: StudioFeature["geometry"] | null = null;
    let startLL: [number, number] | null = null;
    marker.on("dragstart", () => {
      pushUndoSnapshot("Move feature");
      vertexDragActive = true;
      suppressStudioMapClickUntil = Date.now() + 800;
      origGeom = JSON.parse(JSON.stringify(f.geometry)) as StudioFeature["geometry"];
      const ll = marker.getLngLat();
      startLL = [ll.lng, ll.lat];
    });
    marker.on("drag", () => {
      if (!origGeom || !startLL) return;
      const ll = marker.getLngLat();
      const northM = (ll.lat - startLL[1]) * Math.PI / 180 * 6371000;
      const eastM = (ll.lng - startLL[0]) * Math.PI / 180 * 6371000 * Math.cos(startLL[1] * Math.PI / 180);
      f.geometry = mapGeometryCoords(origGeom, (pt) => translatePoints([pt], eastM, northM)[0] ?? pt);
      f.updated_at = new Date().toISOString();
      refreshStudioLayers();
    });
    marker.on("dragend", () => {
      vertexDragActive = false;
      f.updated_at = new Date().toISOString();
      commitStudioChange();
      renderVertexMarkers();
    });
    app.vertexMarkers.push(marker);
  }
}

/* --- Right-click context menu (iD-style contextual actions) ----------- */
let studioContextMenu: HTMLDivElement | null = null;

function closeStudioContextMenu(): void {
  studioContextMenu?.remove();
  studioContextMenu = null;
}

document.addEventListener("pointerdown", (e) => {
  if (studioContextMenu && !(e.target as Element).closest(".studio-context-menu")) closeStudioContextMenu();
});

function showStudioContextMenu(x: number, y: number, items: Array<{ label: string; disabled?: boolean; danger?: boolean; action: () => void }>): void {
  closeStudioContextMenu();
  const menu = document.createElement("div");
  menu.className = "studio-context-menu";
  menu.setAttribute("role", "menu");
  menu.style.left = `${Math.min(x, window.innerWidth - 220)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 260)}px`;
  for (const item of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `studio-context-menu__item${item.danger ? " studio-context-menu__item--danger" : ""}`;
    b.textContent = item.label;
    b.disabled = item.disabled === true;
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", () => { closeStudioContextMenu(); item.action(); });
    menu.appendChild(b);
  }
  studioEl.appendChild(menu);
  studioContextMenu = menu;
}

function confirmDeleteStudioFeatures(ids: string[]): void {
  if (ids.length === 0 || denyIfViewer()) return;
  const names = ids.map((id) => app.studioFeatures.find((x) => x.id === id)?.properties.name || id);
  app.showModal({
    title: ids.length > 1 ? `Delete ${ids.length} features` : "Delete feature",
    icon: "warn",
    body: `Delete "${names.slice(0, 3).join('", "')}"${names.length > 3 ? ` and ${names.length - 3} more` : ""}? You can undo with Ctrl+Z.`,
    actions: [{ label: ids.length > 1 ? "Delete all" : "Delete", kind: "danger", onClick: () => {
      pushUndoSnapshot(ids.length > 1 ? "Delete features" : "Delete feature");
      app.setStudioFeatures(app.studioFeatures.filter((x) => !ids.includes(x.id)));
      for (const id of ids) buildingModelStore.remove(id);
      selectedStudioIds = selectedStudioIds.filter((x) => !ids.includes(x));
      if (app.selectedStudioId && ids.includes(app.selectedStudioId)) app.setSelectedStudioId(selectedStudioIds[selectedStudioIds.length - 1] ?? null);
      if (selectedVertex && ids.includes(selectedVertex.featureId)) selectedVertex = null;
      commitStudioChange();
      renderVertexMarkers();
      updateStudioSelInfo();
      studioAudit("delete", ids.join(","));
    } }],
  });
}

function splitSelectedFeature(): void {
  const f = app.studioFeatures.find((x) => x.id === app.selectedStudioId);
  if (!f || denyIfViewer()) return;
  if (f.geometry.type === "LineString") {
    const coords = (f.geometry.coordinates as [number, number][]).slice();
    if (coords.length < 3) { app.toast("A line needs at least 3 points to split."); return; }
    let idx = selectedVertex?.featureId === f.id && selectedVertex.ringPath.length === 0 ? selectedVertex.index : Math.floor(coords.length / 2);
    idx = Math.max(1, Math.min(coords.length - 2, idx));
    pushUndoSnapshot("Split line");
    const nf: StudioFeature = {
      ...f, id: newStudioId(f.kind),
      geometry: { type: "LineString", coordinates: coords.slice(idx) },
      properties: { ...f.properties }, updated_at: new Date().toISOString(),
    };
    f.geometry = { ...f.geometry, coordinates: coords.slice(0, idx + 1) };
    f.updated_at = new Date().toISOString();
    app.studioFeatures.push(nf);
    selectedVertex = null;
    selectedStudioIds = [f.id, nf.id];
    app.setSelectedStudioId(f.id);
    commitStudioChange();
    renderVertexMarkers();
    updateStudioSelInfo();
    studioAudit("split", `${f.id} at vertex ${idx + 1}`);
    app.toast(`Split into two ${f.kind}s at vertex ${idx + 1}.`);
    return;
  }
  if (f.geometry.type === "Polygon") {
    setStudioTool("edit");
    studioSplitPending = { featureId: f.id, firstIndex: null };
    if (studioToolHint) studioToolHint.textContent = "Split area: click two points on the building boundary to cut along.";
    app.toast("Split area: click two boundary vertices.");
    return;
  }
  app.toast("Split works on lines and building polygons.");
}

function completeAreaSplitAt(pt: [number, number]): void {
  const pending = studioSplitPending;
  if (!pending) return;
  const f = app.studioFeatures.find((x) => x.id === pending.featureId);
  if (!f || f.geometry.type !== "Polygon") { studioSplitPending = null; return; }
  const ring = (f.geometry.coordinates as [number, number][][])[0];
  const pts = ring.slice(0, -1);
  let bestIdx = -1;
  let bestDist = Infinity;
  pts.forEach((p, i) => { const d = haversineM(p, pt); if (d < bestDist) { bestDist = d; bestIdx = i; } });
  if (bestDist > 30) { app.toast("Click closer to a boundary corner (within 30 m)."); return; }
  if (pending.firstIndex === null) {
    pending.firstIndex = bestIdx;
    if (studioToolHint) studioToolHint.textContent = "First corner marked — click the second boundary corner to cut.";
    return;
  }
  if (bestIdx === pending.firstIndex) { app.toast("Choose a different second corner."); return; }
  const a = Math.min(pending.firstIndex, bestIdx);
  const b = Math.max(pending.firstIndex, bestIdx);
  pushUndoSnapshot("Split area");
  const hadHoles = (f.geometry.coordinates as [number, number][][]).length > 1;
  const poly1: [number, number][] = [...pts.slice(a, b + 1), pts[a]];
  const poly2: [number, number][] = [...pts.slice(b), ...pts.slice(0, a + 1), pts[b]];
  const nf: StudioFeature = {
    ...f, id: newStudioId(f.kind),
    geometry: { type: "Polygon", coordinates: [poly2] },
    properties: { ...f.properties }, updated_at: new Date().toISOString(),
  };
  f.geometry = { type: "Polygon", coordinates: [poly1] };
  f.updated_at = new Date().toISOString();
  app.studioFeatures.push(nf);
  studioSplitPending = null;
  selectedStudioIds = [f.id, nf.id];
  app.setSelectedStudioId(f.id);
  selectedVertex = null;
  commitStudioChange();
  renderVertexMarkers();
  updateStudioSelInfo();
  studioAudit("split-area", `${f.id} corners ${a + 1}–${b + 1}`);
  app.toast(`Split into two areas.${hadHoles ? " (Holes were dropped by the split.)" : ""}`);
}

function mergeSelectedFeatures(): void {
  const sel = app.studioFeatures.filter((x) => selectedStudioIds.includes(x.id));
  if (sel.length < 2) { app.toast("Select at least two features first (Shift+click to add)."); return; }
  if (denyIfViewer()) return;
  const lines = sel.filter((x) => x.geometry.type === "LineString");
  const areas = sel.filter((x) => x.geometry.type === "Polygon");
  if (lines.length === sel.length) {
    const primary = sel[0];
    let merged = (primary.geometry.coordinates as [number, number][]).slice();
    const remaining = sel.slice(1).map((x) => (x.geometry.coordinates as [number, number][]).slice());
    let guard = 0;
    while (remaining.length > 0 && guard++ < 100) {
      let bestIdx = -1, bestDist = Infinity, bestMode = 0;
      remaining.forEach((seg, i) => {
        const ends: Array<[number, number]> = [merged[0], merged[merged.length - 1]];
        const cands: Array<[number, number, number]> = [
          [haversineM(seg[0], ends[1]), i, 0], // append seg
          [haversineM(seg[seg.length - 1], ends[1]), i, 1], // append reversed
          [haversineM(seg[seg.length - 1], ends[0]), i, 2], // prepend seg
          [haversineM(seg[0], ends[0]), i, 3], // prepend reversed
        ];
        for (const [d, ci, mode] of cands) if (d < bestDist) { bestDist = d; bestIdx = ci; bestMode = mode; }
      });
      if (bestIdx < 0 || bestDist > 25) { app.toast("Selected lines don't connect into one chain (gap over 25 m) — nothing was merged."); return; }
      const seg = remaining.splice(bestIdx, 1)[0];
      if (bestMode === 0) merged = [...merged, ...seg.slice(1)];
      else if (bestMode === 1) merged = [...merged, ...seg.slice().reverse().slice(1)];
      else if (bestMode === 2) merged = [...seg, ...merged.slice(1)];
      else merged = [...seg.slice().reverse(), ...merged.slice(1)];
    }
    pushUndoSnapshot("Merge lines");
    primary.geometry = { type: "LineString", coordinates: merged };
    primary.updated_at = new Date().toISOString();
    const removeIds = sel.slice(1).map((x) => x.id);
    app.setStudioFeatures(app.studioFeatures.filter((x) => !removeIds.includes(x.id)));
    selectedStudioIds = [primary.id];
    app.setSelectedStudioId(primary.id);
    selectedVertex = null;
    commitStudioChange();
    renderVertexMarkers();
    updateStudioSelInfo();
    studioAudit("merge", `${sel.length} lines → ${primary.id}`);
    app.toast(`Merged ${sel.length} lines into one.`);
    return;
  }
  if (areas.length === sel.length) {
    const primary = sel[0];
    const polys: [number, number][][] = [];
    for (const x of sel) polys.push(...(x.geometry.coordinates as [number, number][][]));
    pushUndoSnapshot("Merge areas");
    primary.geometry = { type: "MultiPolygon", coordinates: polys as never };
    primary.updated_at = new Date().toISOString();
    const removeIds = sel.slice(1).map((x) => x.id);
    app.setStudioFeatures(app.studioFeatures.filter((x) => !removeIds.includes(x.id)));
    selectedStudioIds = [primary.id];
    app.setSelectedStudioId(primary.id);
    selectedVertex = null;
    commitStudioChange();
    renderVertexMarkers();
    updateStudioSelInfo();
    studioAudit("merge-areas", `${sel.length} areas → multipolygon ${primary.id}`);
    app.toast(`Merged ${sel.length} areas into a multipolygon.`);
    return;
  }
  app.toast("Merge works with multiple lines, or multiple polygon areas.");
}

/* --- Geometry operations with preview (PART 2) ---------------------------
 * Every operation computes new geometry through the reusable geometry
 * engine, shows it as a magenta preview, and only writes it to the feature
 * on Apply (Enter or the preview bar). All applies push an undo snapshot,
 * so every operation is reversible with Ctrl+Z. --- */
function primaryStudioFeature(): StudioFeature | undefined {
  return app.studioFeatures.find((x) => x.id === app.selectedStudioId);
}

function lineCoordsOf(f: StudioFeature): GeoLngLat[] | null {
  return f.geometry.type === "LineString" ? (f.geometry.coordinates as GeoLngLat[]) : null;
}

function footprintPolygonsOf(f: StudioFeature): FootprintRings[] {
  if (f.geometry.type === "Polygon") return [f.geometry.coordinates as FootprintRings];
  if (f.geometry.type === "MultiPolygon") return f.geometry.coordinates as FootprintRings[];
  return [];
}

function mapGeometryCoords(geom: StudioFeature["geometry"], fn: (pt: GeoLngLat) => GeoLngLat): StudioFeature["geometry"] {
  const walk = (c: unknown): unknown => {
    if (Array.isArray(c) && c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") return fn([c[0] as number, c[1] as number]);
    if (Array.isArray(c)) return c.map(walk);
    return c;
  };
  return { type: geom.type, coordinates: walk(geom.coordinates) };
}

function showStudioPreview(p: StudioPreview): void {
  studioPreview = p;
  ensureStudioLayers();
  (app.map.getSource("studio-preview") as maplibregl.GeoJSONSource | undefined)?.setData({
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: { id: p.featureId }, geometry: p.geometry }],
  } as never);
  const bar = studioEl.querySelector<HTMLElement>("#studioPreviewBar");
  const text = studioEl.querySelector<HTMLElement>("#studioPreviewText");
  if (bar) bar.hidden = false;
  if (text) text.textContent = `${p.label}${p.detail ? ` — ${p.detail}` : ""} Press Enter or Apply to confirm, Esc to cancel.`;
}

export function cancelStudioPreview(): void {
  if (!studioPreview) return;
  studioPreview = null;
  (app.map.getSource("studio-preview") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: [] });
  const bar = studioEl.querySelector<HTMLElement>("#studioPreviewBar");
  if (bar) bar.hidden = true;
}

function applyStudioPreview(): void {
  const p = studioPreview;
  if (!p) return;
  const f = app.studioFeatures.find((x) => x.id === p.featureId);
  if (!f) { cancelStudioPreview(); return; }
  if (denyIfViewer() || denyIfLocked(f)) return;
  pushUndoSnapshot(p.label);
  f.geometry = structuredClone(p.geometry);
  if (p.kindAfter) f.kind = p.kindAfter;
  f.updated_at = new Date().toISOString();
  cancelStudioPreview();
  if (p.copyAsNew) {
    const nf: StudioFeature = {
      ...f,
      id: newStudioId(f.kind),
      geometry: structuredClone(p.geometry),
      properties: { ...f.properties, name: f.properties.name ? `${f.properties.name} (parallel)` : f.properties.name },
      updated_at: new Date().toISOString(),
    };
    app.studioFeatures.push(nf);
    selectedStudioIds = [f.id, nf.id];
    app.setSelectedStudioId(nf.id);
  }
  commitStudioChange();
  renderVertexMarkers();
  updateStudioSelInfo();
  studioAudit("geometry", `${p.label} ${f.id}`);
  app.toast(`${p.label} applied (Ctrl+Z to undo).`);
}

studioEl.querySelector<HTMLButtonElement>("#studioPreviewApply")?.addEventListener("click", applyStudioPreview);

studioEl.querySelector<HTMLButtonElement>("#studioPreviewCancel")?.addEventListener("click", cancelStudioPreview);

function previewGeometryFor(f: StudioFeature, label: string, geometry: StudioFeature["geometry"], detail?: string, extra?: Partial<StudioPreview>): void {
  if (denyIfViewer() || denyIfLocked(f)) return;
  showStudioPreview({ featureId: f.id, label, geometry, detail, ...extra });
}

function straightenSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a road or footpath first, then press S."); return; }
  const coords = lineCoordsOf(f);
  if (!coords) { app.toast("Straighten works on roads and footpaths."); return; }
  if (coords.length < 3) { app.toast("This line is already straight (2 points)."); return; }
  const r = straightenLine(coords);
  previewGeometryFor(f, "Straighten line", { type: "LineString", coordinates: r.points }, `max vertex move ${r.movedMaxM.toFixed(1)} m; endpoints preserved`);
}

function squareSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a building area first, then press Q."); return; }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 0) { app.toast("Square works on building areas and closed outlines."); return; }
  const squared: FootprintRings[] = [];
  let before = 0;
  let after = 0;
  for (const poly of polys) {
    const res = squareRing(poly[0] ?? []);
    if (!res.ok) { app.toast(`Square: ${res.reason ?? "not possible for this outline."}`); return; }
    before += res.meanAngleErrorBeforeDeg;
    after += res.meanAngleErrorAfterDeg;
    squared.push([res.ring, ...poly.slice(1)]);
  }
  const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: squared } : { type: "Polygon", coordinates: squared[0] };
  previewGeometryFor(f, "Square corners", geom, `mean corner error ${(before / polys.length).toFixed(1)}° → ${(after / polys.length).toFixed(1)}°`);
}

function circularizeSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select an area first, then press O."); return; }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 0) { app.toast("Circularize works on building areas and closed outlines."); return; }
  const done: FootprintRings[] = [];
  for (const poly of polys) {
    const res = circularizeRing(poly[0] ?? []);
    if (!res.ok) { app.toast(`Circularize: ${res.reason ?? "not possible for this outline."}`); return; }
    done.push([res.ring, ...poly.slice(1)]);
  }
  const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: done } : { type: "Polygon", coordinates: done[0] };
  previewGeometryFor(f, "Circularize area", geom, "vertices redistributed evenly on the fitted circle");
}

function reverseSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a road or footpath first, then press V."); return; }
  const coords = lineCoordsOf(f);
  if (coords) {
    previewGeometryFor(f, "Reverse direction", { type: "LineString", coordinates: reverseLine(coords) }, "start/end swapped; one-way tags (if any) should be reviewed");
    return;
  }
  const polys = footprintPolygonsOf(f);
  if (polys.length > 0) {
    const reversed = polys.map((poly) => poly.map((ring) => reverseLine(ring)));
    const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: reversed } : { type: "Polygon", coordinates: reversed[0] };
    previewGeometryFor(f, "Reverse ring direction", geom, "winding flipped on every ring");
    return;
  }
  app.toast("Reverse works on lines and areas.");
}

function rotateSelectedPreview(deg: number): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a feature first, then press R (or use the angle box)."); return; }
  if (f.geometry.type === "Point") { app.toast("Rotating a single point has no visible effect."); return; }
  const center = geometryCentroid(f.geometry);
  const geom = mapGeometryCoords(f.geometry, (pt) => rotatePoints([pt], center, deg)[0] ?? pt);
  previewGeometryFor(f, `Rotate ${deg}°`, geom, `about the feature centroid (${center[1].toFixed(5)}, ${center[0].toFixed(5)})`);
}

function reflectSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a feature first."); return; }
  if (f.geometry.type === "Point") { app.toast("Reflecting a single point has no visible effect."); return; }
  const center = geometryCentroid(f.geometry);
  const axisEnd: GeoLngLat = [center[0], center[1] + 0.01];
  const geom = mapGeometryCoords(f.geometry, (pt) => reflectPoints([pt], center, axisEnd)[0] ?? pt);
  previewGeometryFor(f, "Reflect", geom, "mirrored across the north–south axis through the centroid");
}

function translateSelectedPreview(eastM: number, northM: number): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a feature first."); return; }
  const geom = mapGeometryCoords(f.geometry, (pt) => translatePoints([pt], eastM, northM)[0] ?? pt);
  previewGeometryFor(f, "Move", geom, `${eastM} m east, ${northM} m north`);
}

function continueSelectedRoad(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a road or footpath first, then press A or Continue road."); return; }
  const coords = lineCoordsOf(f);
  if (!coords || coords.length < 2) { app.toast("Continue works on roads and footpaths."); return; }
  if (denyIfViewer() || denyIfLocked(f)) return;
  const atStart = selectedVertex?.featureId === f.id && selectedVertex.index === 0;
  setStudioTool(f.kind === "path" ? "path" : "road");
  continueTargetId = f.id;
  app.setDraftPoints([atStart ? coords[0] : coords[coords.length - 1]]);
  renderDraftVisuals();
  app.toast(`Continuing "${f.properties.name || f.id}" from its ${atStart ? "start" : "end"} — click to extend, double-click or Enter to finish.`);
}

function alignSelected(source: "edited" | "survey" | "osm"): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a road or footpath first."); return; }
  const coords = lineCoordsOf(f);
  if (!coords) { app.toast("Align to Visible Path works on roads and footpaths."); return; }
  let refs: GeoLngLat[][] = [];
  if (source === "survey") refs = app.surveyPaths.filter((p) => p.id !== f.id).map((p) => p.points);
  else if (source === "osm") refs = app.studioFeatures.filter((x) => x.id !== f.id && x.source === "OpenStreetMap" && x.geometry.type === "LineString").map((x) => x.geometry.coordinates as GeoLngLat[]);
  else refs = app.studioFeatures.filter((x) => x.id !== f.id && x.geometry.type === "LineString").map((x) => x.geometry.coordinates as GeoLngLat[]);
  const named = source === "survey" ? "surveyed paths" : source === "osm" ? "cached OSM roads" : "other edited roads/paths";
  if (refs.length === 0) { app.toast(`No reference geometry (${named}) available — load OSM roads or draw a reference path first.`); return; }
  const r = alignToReference(coords, refs);
  if (r.points.length < 2) { app.toast("Alignment failed — the original line is unchanged."); return; }
  const st = r.stats;
  const detail = `reference: ${named}; coverage ${(st.coverage * 100).toFixed(0)}%; mean offset ${st.baselineMeanOffsetM.toFixed(1)} m → ${st.snappedMeanOffsetM.toFixed(1)} m; ${st.vertices} vertices` + (r.uncertain ? ` — UNCERTAIN: ${r.reason ?? "the reference is unclear; apply only if the preview looks right"}` : "");
  previewGeometryFor(f, "Align to Visible Path", { type: "LineString", coordinates: r.points }, detail);
}

function simplifySelectedPreview(tolM: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { app.toast("Simplify works on roads and footpaths."); return; }
  const out = simplifyLine(coords, Math.max(0.2, tolM));
  previewGeometryFor(f, "Simplify line", { type: "LineString", coordinates: out }, `tolerance ${tolM.toFixed(1)} m: ${coords.length} → ${out.length} vertices`);
}

function smoothSelectedPreview(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { app.toast("Smooth works on roads and footpaths."); return; }
  const out = smoothLine(coords, 2);
  previewGeometryFor(f, "Smooth line", { type: "LineString", coordinates: out }, `${coords.length} → ${out.length} vertices (Chaikin, endpoints preserved)`);
}

function resampleSelectedPreview(spacingM: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { app.toast("Resample works on roads and footpaths."); return; }
  const out = resampleLine(coords, Math.max(1, spacingM));
  previewGeometryFor(f, "Resample line", { type: "LineString", coordinates: out }, `≈${spacingM.toFixed(0)} m spacing: ${coords.length} → ${out.length} vertices`);
}

function offsetSelectedPreview(distM: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { app.toast("Offset works on roads and footpaths."); return; }
  const out = offsetLine(coords, distM);
  previewGeometryFor(f, "Offset line", { type: "LineString", coordinates: out }, `${distM.toFixed(1)} m to the left of the direction of travel`);
}

function duplicateParallelSelected(distM: number): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a feature first."); return; }
  const coords = lineCoordsOf(f);
  const geom: StudioFeature["geometry"] = coords
    ? { type: "LineString", coordinates: offsetLine(coords, distM) }
    : mapGeometryCoords(f.geometry, (pt) => translatePoints([pt], distM, 0)[0] ?? pt);
  previewGeometryFor(f, "Duplicate parallel", geom, `${distM.toFixed(1)} m offset copy (Apply creates the new feature)`, { copyAsNew: true });
}

function extendSelectedPreview(metres: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { app.toast("Extend works on roads and footpaths."); return; }
  const atStart = selectedVertex?.featureId === f.id && selectedVertex.index === 0;
  const out = extendLine(coords, atStart ? "start" : "end", Math.max(1, metres));
  previewGeometryFor(f, "Extend line", { type: "LineString", coordinates: out }, `extended ${Math.max(1, metres).toFixed(0)} m from the ${atStart ? "start" : "end"}`);
}

function trimSelectedPreview(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { app.toast("Trim works on roads and footpaths."); return; }
  if (coords.length < 3) { app.toast("This line is too short to trim."); return; }
  const out = trimLine(coords, 0, 0.8);
  previewGeometryFor(f, "Trim end", { type: "LineString", coordinates: out }, "last 20% of the line length removed");
}

function mergeEndpointSelected(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { app.toast("Merge endpoint works on roads and footpaths."); return; }
  let best: { endIdx: number; point: GeoLngLat; d: number } | null = null;
  const ends: Array<[number, GeoLngLat]> = [[0, coords[0]], [coords.length - 1, coords[coords.length - 1]]];
  for (const other of app.studioFeatures) {
    if (other.id === f.id || other.geometry.type !== "LineString") continue;
    const oc = other.geometry.coordinates as GeoLngLat[];
    for (const ep of [oc[0], oc[oc.length - 1]]) {
      if (!ep) continue;
      for (const [endIdx, own] of ends) {
        const d = haversineM(own, ep);
        if (!best || d < best.d) best = { endIdx, point: ep, d };
      }
    }
  }
  if (!best || best.d > 25) { app.toast("No other road/path endpoint within 25 m to merge with."); return; }
  const out = coords.map((p, i) => (i === best!.endIdx ? best!.point : p));
  previewGeometryFor(f, "Merge endpoint", { type: "LineString", coordinates: out }, `shared node with the nearest endpoint (${best.d.toFixed(1)} m)`);
}

function disconnectSharedSelected(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords || coords.length < 2) { app.toast("Disconnect works on roads and footpaths."); return; }
  const sharedAt = (pt: GeoLngLat): boolean => app.studioFeatures.some((o) => o.id !== f.id && collectCoords(o.geometry).some((p) => haversineM(p, pt) <= 0.6));
  const tryEnd = (endIdx: number): GeoLngLat[] | null => {
    const ep = coords[endIdx];
    if (!sharedAt(ep)) return null;
    const neighbour = endIdx === 0 ? coords[1] : coords[coords.length - 2];
    const dx = (ep[0] - neighbour[0]) * Math.cos((ep[1] * Math.PI) / 180);
    const dy = ep[1] - neighbour[1];
    const len = Math.hypot(dx, dy) || 1;
    const moved = translatePoints([ep], (dx / len) * 2.5, (dy / len) * 2.5)[0] ?? ep;
    return coords.map((p, i) => (i === endIdx ? moved : p));
  };
  const out = tryEnd(0) ?? tryEnd(coords.length - 1);
  if (!out) { app.toast("Neither endpoint is shared with another feature — nothing to disconnect."); return; }
  previewGeometryFor(f, "Disconnect shared endpoint", { type: "LineString", coordinates: out }, "endpoint moved 2.5 m off the shared node");
}

function fixWindingSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a building area first."); return; }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 0) { app.toast("Winding fixes apply to areas."); return; }
  const fixed = polys.map((poly) => ensureWinding(poly));
  const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: fixed } : { type: "Polygon", coordinates: fixed[0] };
  previewGeometryFor(f, "Fix winding", geom, "outer rings counter-clockwise, holes clockwise");
}

function convertSelectedFeature(): void {
  const f = primaryStudioFeature();
  if (!f) { app.toast("Select a feature first."); return; }
  const coords = lineCoordsOf(f);
  if (coords) {
    if (coords.length < 3) { app.toast("A line needs at least 3 points to become an area."); return; }
    previewGeometryFor(f, "Convert line to area", { type: "Polygon", coordinates: [[...coords, coords[0]]] }, "closed along the straight chord back to the start", { kindAfter: "building" });
    return;
  }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 1 && f.geometry.type === "Polygon") {
    const outline = geoOpenRing(polys[0][0] ?? []);
    previewGeometryFor(f, "Convert area to line", { type: "LineString", coordinates: outline }, "outer outline only (holes are dropped)", { kindAfter: f.kind === "building" ? "path" : f.kind });
    return;
  }
  app.toast("Convert works on single lines and single polygons.");
}

function navigateVertex(move: number | "first" | "last"): boolean {
  const f = primaryStudioFeature();
  if (!f || f.geometry.type === "Point") return false;
  const rings = featureRings(f);
  if (rings.length === 0) return false;
  const current = selectedVertex?.featureId === f.id ? selectedVertex : null;
  const ring = current ? (rings.find((r) => sameRingPath(r.path, current.ringPath)) ?? rings[0]) : rings[0];
  if (!ring || ring.pts.length === 0) return false;
  const lastIdx = ring.pts.length - 1;
  const idx = move === "first" ? 0 : move === "last" ? lastIdx : Math.max(0, Math.min(lastIdx, (current?.index ?? 0) + move));
  selectedVertex = { featureId: f.id, ringPath: ring.path, index: idx };
  renderVertexMarkers();
  renderInspector();
  return true;
}

function buildGeometryOpsSection(host: HTMLElement, f: StudioFeature, ro: boolean): void {
  const sec = studioSection("geometry", "Geometry operations", false);
  const isLine = f.geometry.type === "LineString";
  const isArea = f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
  const isPoint = f.geometry.type === "Point";
  const grid = app.mk("div", "studio-ops-grid");
  const mkBtn = (label: string, title: string, fn: () => void, disabled = false): HTMLButtonElement => {
    const b = app.mk("button", "button button--secondary button--small studio-op-btn", label);
    b.type = "button";
    b.title = title;
    b.disabled = ro || disabled;
    b.addEventListener("click", fn);
    grid.appendChild(b);
    return b;
  };
  mkBtn("Straighten", "Project interior vertices onto the endpoint chord (S)", () => straightenSelected(), !isLine);
  mkBtn("Square", "Adjust building corners to right angles (Q)", () => squareSelected(), !isArea);
  mkBtn("Circularize", "Fit a circle through the outline vertices (O)", () => circularizeSelected(), !isArea);
  mkBtn("Reverse", "Reverse line direction or ring winding (V)", () => reverseSelected(), isPoint);
  mkBtn("Rotate +15°", "Rotate a copy by 15° around the centroid (R)", () => rotateSelectedPreview(15), isPoint);
  mkBtn("Reflect", "Mirror across the north–south axis through the centroid", () => reflectSelected(), isPoint);
  mkBtn("Continue road", "Keep drawing from an endpoint of this line (A)", () => continueSelectedRoad(), !isLine);
  mkBtn("Merge endpoint", "Snap the nearest endpoint onto a nearby road endpoint (shared node)", () => mergeEndpointSelected(), !isLine);
  mkBtn("Disconnect shared", "Move a shared endpoint 2.5 m off the shared node", () => disconnectSharedSelected(), !isLine);
  sec.body.appendChild(grid);
  const numIn = (label: string, def: string, cls: string): HTMLInputElement => {
    const input = app.mk("input", `form-field ${cls}`) as HTMLInputElement;
    input.type = "number";
    input.step = "any";
    input.value = def;
    input.disabled = ro;
    sec.body.appendChild(inspectorField(label, input));
    return input;
  };
  const rotateIn = numIn("Rotate by (°)", "45", "studio-op-rotate");
  const offsetIn = numIn("Offset / duplicate (m)", "3", "studio-op-offset");
  const simplifyIn = numIn("Simplify tolerance (m)", "2", "studio-op-simplify");
  const resampleIn = numIn("Resample spacing (m)", "10", "studio-op-resample");
  const extendIn = numIn("Extend by (m)", "10", "studio-op-extend");
  const moveEastIn = numIn("Move east (m)", "0", "studio-op-move-east");
  const moveNorthIn = numIn("Move north (m)", "0", "studio-op-move-north");
  const alignSel = app.mk("select", "form-field studio-op-align-ref") as HTMLSelectElement;
  for (const [value, label] of [["edited", "Other edited roads/paths"], ["survey", "Surveyed paths"], ["osm", "Cached OSM roads"]] as Array<[string, string]>) {
    const o = app.mk("option", "", label);
    o.value = value;
    alignSel.appendChild(o);
  }
  alignSel.disabled = ro;
  sec.body.appendChild(inspectorField("Alignment reference", alignSel));
  const grid2 = app.mk("div", "studio-ops-grid");
  const mkBtn2 = (label: string, title: string, fn: () => void, disabled = false): void => {
    const b = app.mk("button", "button button--secondary button--small studio-op-btn", label);
    b.type = "button";
    b.title = title;
    b.disabled = ro || disabled;
    b.addEventListener("click", fn);
    grid2.appendChild(b);
  };
  mkBtn2("Rotate by angle", "Rotate a preview by the angle above", () => rotateSelectedPreview(Number(rotateIn.value) || 0), isPoint);
  mkBtn2("Align to Visible Path", "Snap this line onto the chosen reference geometry (preview with coverage stats)", () => alignSelected(alignSel.value as "edited" | "survey" | "osm"), !isLine);
  mkBtn2("Offset line", "Shift the line sideways (left of travel)", () => offsetSelectedPreview(Number(offsetIn.value) || 0), !isLine);
  mkBtn2("Duplicate parallel", "Create a parallel copy offset by the amount above", () => duplicateParallelSelected(Number(offsetIn.value) || 0), isPoint);
  mkBtn2("Extend", "Extend from the end (or start, if vertex 1 is selected)", () => extendSelectedPreview(Number(extendIn.value) || 0), !isLine);
  mkBtn2("Trim end 20%", "Remove the last 20% of the line length", () => trimSelectedPreview(), !isLine);
  mkBtn2("Simplify", "Douglas–Peucker simplification at the tolerance above", () => simplifySelectedPreview(Number(simplifyIn.value) || 0), !isLine);
  mkBtn2("Smooth", "Chaikin corner-cutting smoothing (endpoints preserved)", () => smoothSelectedPreview(), !isLine);
  mkBtn2("Resample", "Redistribute vertices at the spacing above", () => resampleSelectedPreview(Number(resampleIn.value) || 0), !isLine);
  mkBtn2("Move by E/N", "Translate by the east/north amounts above", () => translateSelectedPreview(Number(moveEastIn.value) || 0, Number(moveNorthIn.value) || 0), isPoint);
  mkBtn2("Fix winding", "Outer rings counter-clockwise, holes clockwise", () => fixWindingSelected(), !isArea);
  mkBtn2("Convert type", "Line ↔ area conversion (previewed)", () => convertSelectedFeature(), isPoint);
  sec.body.appendChild(grid2);
  sec.body.appendChild(app.mk("div", "studio__hint", "Operations preview in magenta first — Enter/Apply confirms, Esc cancels. Everything is undoable (Ctrl+Z)."));
  host.appendChild(sec.wrap);
}


/* --- Authored 3D building models (PART 5/7/8) ---------------------------- */
export function polygonsOfPlaceGeometry(geom: Place["geometry"]): FootprintRings[] {
  if (geom.type === "Polygon") return [geom.coordinates as FootprintRings];
  if (geom.type === "MultiPolygon") return geom.coordinates as FootprintRings[];
  return [];
}

/** Derived models are pure functions of (id, dims, category, name, override);
 *  memoize so repeated syncs (pan/zoom/settings) don't re-clone templates and
 *  re-tint every building. Callers treat returned models as read-only
 *  (the editor path clones via modelForFeature). */
const derivedModelCache = new Map<string, BuildingModel>();
function derivedModelFor(id: string, name: string, levels: number | null | undefined, heightM: number | null | undefined, category?: string): BuildingModel {
  const cacheKey = [id, name, levels ?? "", heightM ?? "", category ?? "", app.getBuildingOverride?.(id)?.material ?? "", app.getBuildingOverride?.(id)?.name ?? ""].join("|");
  const cached = derivedModelCache.get(cacheKey);
  if (cached) return cached;
  const floors = typeof levels === "number" && levels > 0 ? levels : 3;
  const h = typeof heightM === "number" && heightM > 0 ? heightM : floors * 3.2;
  let model = createDefaultModel(id, name, { floors, heightM: h, floorHeightM: h / Math.max(1, floors) });
  // Category/name-driven template (materials, roof form, openings) — measured
  // height/floors are preserved by applyBuildingTemplate. Seat Out handled below.
  if (id !== "uil-main-seat-out") model = applyBuildingTemplate(model, name, category);
  // Seat Out is an open-air seating canopy, not a building: render it as one
  // low flat-roofed platform over its single square footprint (no walls of
  // windows/doors, no tall extrusion).
  if (id === "uil-main-seat-out") {
    model.heightM = 3.2;
    model.floors = 1;
    model.floorHeightM = 3.2;
    model.roof = { type: "flat", heightM: 0.3, overhangM: 0.3, ridgeDirectionDeg: 0, thicknessM: 0.25, curveSegments: 6 };
    model.windows.enabled = false;
    model.door.enabled = false;
    model.components = { balconies: false, rooftopUnits: false, railings: false };
  }
  // Category-appropriate derived appearance (still an estimate until the
  // building is modelled properly in the 3D editor).
  switch (category) {
    case "hostel":
      model.roof.type = "gable";
      model.roof.heightM = 3;
      model.materials.roof = { preset: "metal-roof", color: "#6b7280", roughness: 0.55, metalness: 0.35, opacity: 1, textureScale: 0.35 };
      model.materials.wall = { preset: "plaster", color: "#d9c9a8", roughness: 0.85, metalness: 0.01, opacity: 1, textureScale: 0.35 };
      break;
    case "library":
      model.materials.wall = { preset: "stone", color: "#b7ab95", roughness: 0.92, metalness: 0.01, opacity: 1, textureScale: 0.35 };
      model.materials.roof = { preset: "concrete", color: "#8f949a", roughness: 0.9, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      break;
    case "auditorium":
      model.roof.type = "curved";
      model.roof.heightM = 4;
      model.roof.curveSegments = 9;
      model.materials.roof = { preset: "metal-roof", color: "#8b929a", roughness: 0.45, metalness: 0.5, opacity: 1, textureScale: 0.35 };
      break;
    case "health":
    case "worship":
      model.roof.type = "hip";
      model.roof.heightM = 3;
      break;
    case "commercial":
    case "bank":
      model.materials.wall = { preset: "glass", color: "#9db8c6", roughness: 0.15, metalness: 0.3, opacity: 0.85, textureScale: 0.35 };
      model.materials.roof = { preset: "concrete", color: "#7d838a", roughness: 0.9, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      break;
    case "laboratory":
      model.materials.wall = { preset: "concrete", color: "#c4c0b8", roughness: 0.9, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      model.materials.roof = { preset: "concrete", color: "#85898f", roughness: 0.92, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      break;
    default:
      break;
  }
  // Seeded per-building tint variation (presentation only — no architectural
  // claim), plus any administrator-assigned material override.
  const hashShade = (hex: string, amount: number): string => {
    const num = Number.parseInt(hex.replace("#", ""), 16);
    if (!Number.isFinite(num)) return hex;
    const r = Math.max(0, Math.min(255, (num >> 16) + amount));
    const g = Math.max(0, Math.min(255, ((num >> 8) & 255) + amount));
    const b = Math.max(0, Math.min(255, (num & 255) + amount));
    return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
  };
  let hh = 2166136261;
  for (let i = 0; i < id.length; i++) { hh ^= id.charCodeAt(i); hh = Math.imul(hh, 16777619); }
  const amt = Math.round((((hh >>> 0) % 10000) / 10000 - 0.5) * 30);
  model.materials.wall = { ...model.materials.wall, color: hashShade(model.materials.wall.color, amt) };
  model.materials.roof = { ...model.materials.roof, color: hashShade(model.materials.roof.color, Math.round(amt * 0.7)) };
  const ovMat = app.getBuildingOverride?.(id)?.material;
  const matDef = ovMat ? app.BUILDING_MATERIALS?.[ovMat] : undefined;
  if (matDef) {
    const presetByMaterial: Record<string, string> = { concrete: "concrete", brick: "brick", glass: "glass", metal: "metal-roof", stone: "stone", plaster: "plaster", painted: "plaster" };
    model.materials.wall = { ...model.materials.wall, color: matDef.color, preset: (presetByMaterial[ovMat!] ?? "concrete") as typeof model.materials.wall.preset };
  }
  if (derivedModelCache.size > 4000) derivedModelCache.clear();
  derivedModelCache.set(cacheKey, model);
  return model;
}

function modelForFeature(f: StudioFeature): BuildingModel {
  return cloneBuildingModel(buildingModelStore.get(f.id) ?? derivedModelFor(f.id, f.properties.name || f.id, f.properties.levels, f.properties.height_m, f.properties.category));
}

/* Authoritative backend persistence for building models: local storage is
 * only a cache — saves push to /api/studio/building-models (debounced) and
 * the backend set is hydrated (newer wins) when the Studio chunk loads. */
let buildingModelBackendWired = false;
const buildingModelPushTimers = new Map<string, number>();
function ensureBuildingModelBackendSync(): void {
  if (buildingModelBackendWired) return;
  buildingModelBackendWired = true;
  buildingModelStore.setRemoteSync((featureId, model, versions) => {
    if (!app.STUDIO_API_URL || !app.serverToken) return; // unauthenticated pushes only 401; local cache keeps the model
    const prev = buildingModelPushTimers.get(featureId);
    if (prev) window.clearTimeout(prev);
    const timer = window.setTimeout(() => {
      buildingModelPushTimers.delete(featureId);
      void (async () => {
        try {
          if (model) await app.studioApiFetch(`/api/studio/building-models/${encodeURIComponent(featureId)}`, { method: "PUT", body: JSON.stringify({ model, versions }) });
          else await app.studioApiFetch(`/api/studio/building-models/${encodeURIComponent(featureId)}`, { method: "DELETE" });
        } catch { /* offline — local cache kept; the next save re-pushes */ }
      })();
    }, 250);
    buildingModelPushTimers.set(featureId, timer);
  });
  if (app.STUDIO_API_URL && app.serverToken) void hydrateBuildingModelsFromBackend();
}

/** Fetch the backend-authored building-model set (newer wins). Only called
 *  when signed in — the endpoint requires auth, so fetching while signed out
 *  just produced a 401 on every Studio load. Re-run after sign-in. */
async function hydrateBuildingModelsFromBackend(): Promise<void> {
  if (!app.STUDIO_API_URL || !app.serverToken) return;
  try {
    const r = await app.studioApiFetch("/api/studio/building-models");
    if (!r.ok) return;
    const data = await r.json().catch(() => null) as { models?: Array<{ featureId: string; model: BuildingModel; versions?: ModelVersionEntry[] }> } | null;
    const changed = buildingModelStore.hydrateRemote(data?.models ?? []);
    if (changed > 0) void syncBuildingModels(true);
  } catch { /* offline — local cache remains authoritative */ }
}

async function ensureBuildingLayer(): Promise<BuildingModelMapLayer> {
  if (!buildingLayerPromise) {
    buildingLayerPromise = (async () => {
      const { BuildingModelMapLayer: Ctor } = await import("./modules/building-models/map-layer");
      buildingLayer = new Ctor(BUILDING_LAYER_ID, app.CAMPUS_CENTER, (debug) => {
        (window as Window & { __UNILORIN_BUILDING_DEBUG__?: unknown }).__UNILORIN_BUILDING_DEBUG__ = debug;
      });
      buildingLayer.setQualityProfile(getProfile(), getEffectiveSettings());
      return buildingLayer;
    })();
  }
  const layer = await buildingLayerPromise;
  if (!app.map.getLayer(BUILDING_LAYER_ID)) {
    const beforeId = app.map.getStyle().layers?.find((l) => l.type === "symbol")?.id;
    app.map.addLayer(layer, beforeId);
  }
  (window as Window & { __UNILORIN_BUILDING_LAYER__?: BuildingModelMapLayer }).__UNILORIN_BUILDING_LAYER__ = layer;
  return layer;
}

const NON_BUILDING_PLACE_CATS = new Set(["grounds", "residential_area", "parking", "water", "recreation", "venue", "covered_walkway", "transport", "entrance", "other"]);

export let lastCoveredIds: string[] = [];
export function getCoveredBuildingIds(): string[] { return [...lastCoveredIds]; }
export async function syncBuildingModels(force = false): Promise<void> {
  if (vertexDragActive) return;
  // Photorealistic OFF: lightweight extrusions only — never load the
  // detailed Three.js layer just to clear it.
  if (!app.appSettings.photoreal3d && !buildingLayerPromise) { lastCoveredIds = []; return; }
  // First sync only: defer loading the Three.js model layer to idle time so
  // it never blocks Studio opening or first paint. Later syncs run immediately.
  if (!buildingLayerPromise && !buildingSyncIdleScheduled && !force) {
    buildingSyncIdleScheduled = true;
    const run = (): void => { buildingSyncIdleScheduled = false; void syncBuildingModels(force); };
    const idleWindow = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
    if (idleWindow.requestIdleCallback) idleWindow.requestIdleCallback(run, { timeout: 3000 });
    else window.setTimeout(run, 800);
    return;
  }
  let layer: BuildingModelMapLayer;
  try { layer = await ensureBuildingLayer(); } catch { return; }
  if (!app.appSettings.photoreal3d) {
    layer.setForceFullDetail(false);
    layer.setShadowsEnabled(false);
    lastCoveredIds = [];
    layer.sync([]);
    layer.forceRebuild();
    return;
  }
  layer.setForceFullDetail(true);
  layer.setQualityProfile(getProfile(), getEffectiveSettings());
  const byId = new Map<string, BuildingMapEntry>();
  for (const pl of app.places) {
    const polys = polygonsOfPlaceGeometry(pl.geometry);
    if (polys.length === 0) continue;
    const modelled = buildingModelStore.has(pl.properties.id);
    if (!modelled && pl.properties.id !== "uil-main-seat-out") {
      if (NON_BUILDING_PLACE_CATS.has(pl.properties.category ?? "")) continue;
      /* Every mapped building gets a derived procedural model regardless of
       * footprint size — no grey-extrusion leftovers. The render cap below
       * (modelled-first, then nearest) bounds GPU load. */
    }
    byId.set(pl.properties.id, {
      featureId: pl.properties.id,
      polygons: polys,
      model: buildingModelStore.get(pl.properties.id) ?? derivedModelFor(pl.properties.id, pl.properties.common_name, pl.properties.levels, pl.properties.height_est_m, pl.properties.category),
      // Seat Out's canopy is an authored exception — modelled-first so the
      // distance render cap below can never cut it.
      modelled: modelled || pl.properties.id === "uil-main-seat-out",
    });
  }
  for (const f of app.studioFeatures) {
    if (f.kind !== "building") continue;
    const polys = footprintPolygonsOf(f);
    if (polys.length === 0) continue;
    byId.set(f.id, { featureId: f.id, polygons: polys, model: modelForFeature(f), modelled: buildingModelStore.has(f.id) });
  }
  // Every remaining mapped footprint (Overture/context detections) also gets
  // a derived procedural representation when photorealistic mode is on,
  // prioritized by the same distance cap below — coverage is campus-wide,
  // detail is viewport-first.
  for (const data of [app.overtureBuildingsData, app.contextBuildingsData]) {
    for (const f of data?.features ?? []) {
      const p = f.properties as Record<string, unknown>;
      const fid = typeof p?.id === "string" ? p.id : "";
      if (!fid || byId.has(fid)) continue;
      const polys = polygonsOfPlaceGeometry((f as unknown as { geometry: Place["geometry"] }).geometry);
      if (polys.length === 0) continue;
      const area = typeof p.footprint_area_m2 === "number" ? p.footprint_area_m2 : geoPolygonAreaM2(polys[0] ?? []);
      const levels = typeof p.levels === "number" && p.levels > 0 ? p.levels : null;
      const heightM = levels ? levels * 3.2 : area >= 1200 ? 12 : area >= 500 ? 8 : area >= 150 ? 5.5 : 3.5;
      const detName = typeof p.name === "string" ? p.name : typeof p.common_name === "string" ? p.common_name : "";
      const detCat = typeof p.category === "string" && p.category ? p.category : "building";
      byId.set(fid, { featureId: fid, polygons: polys, model: derivedModelFor(fid, detName, levels, heightM, detCat), modelled: false });
    }
  }
  let entries = [...byId.values()];
  const MAX_RENDERED = app.resolveMapQuality() === "saver" ? 120 : app.resolveMapQuality() === "high" ? 600 : 220;
  if (entries.length > MAX_RENDERED) {
    const centre: GeoLngLat = [app.map.getCenter().lng, app.map.getCenter().lat];
    const distOf = (e: BuildingMapEntry): number => {
      const ring = e.polygons[0]?.[0];
      const first = ring?.[0];
      return first ? haversineM(first, centre) : Infinity;
    };
    entries.sort((a, b) => (Number(b.modelled) - Number(a.modelled)) || (distOf(a) - distOf(b)));
    entries = entries.slice(0, MAX_RENDERED);
  }
  /* The Three.js layer now renders every entry below from its real footprint —
   * flag those places has_model so the MapLibre places-3d extrusion (which
   * follows the same footprint) does not draw a second, overlapping solid
   * under/over it (the source of the stray square slabs). Places not in the
   * Three.js set (too large, non-building categories, beyond the render cap)
   * keep the extrusion. */
  const threeIds = new Set(entries.map((e) => e.featureId));
  layer.sync(entries);
  if (force) layer.forceRebuild();
  /* Fallback guarantee: only suppress the MapLibre extrusion when the
   * Three.js layer actually built meshes. If the mesh build produced no
   * groups (WebGL failure, empty rebuild), every building keeps its plain
   * 3D extrusion instead of vanishing — every building stays 3D. */
  const meshBuilt = (layer.debug?.groups ?? 0) > 0;
  let hasModelChanged = false;
  for (const pl of app.places) {
    const shouldHideExtrusion = meshBuilt && threeIds.has(pl.properties.id);
    if (pl.properties.has_model !== shouldHideExtrusion) { pl.properties.has_model = shouldHideExtrusion; hasModelChanged = true; }
  }
  if (hasModelChanged) refreshPlacesSource();
  lastCoveredIds = meshBuilt ? entries.map((e) => e.featureId) : [];
}

async function openBuildingEditor(): Promise<void> {
  const f = primaryStudioFeature();
  if (!f || f.kind !== "building" || footprintPolygonsOf(f).length === 0) {
    app.toast("Select a building footprint first, then open the 3D editor.");
    return;
  }
  if (denyIfViewer()) return;
  closeBuildingEditor();
  const workspace = studioEl.querySelector<HTMLElement>("#studioModelWorkspace");
  const host = studioEl.querySelector<HTMLElement>("#studioModelHost");
  if (!workspace || !host) return;
  workspace.hidden = false;
  let EditorCtor: typeof import("./modules/building-models/editor").BuildingModelEditor;
  try {
    ({ BuildingModelEditor: EditorCtor } = await import("./modules/building-models/editor"));
  } catch {
    workspace.hidden = true;
    app.toast("3D editor failed to load — check your connection and try again.");
    return;
  }
  if (workspace.hidden) return; // closed while the editor chunk was loading
  buildingEditor = new EditorCtor(host, {
    featureId: f.id,
    featureName: f.properties.name || f.id,
    footprint: footprintPolygonsOf(f)[0] ?? [],
    initialModel: modelForFeature(f),
    modelled: buildingModelStore.has(f.id),
    toast: app.toast,
    onClose: () => closeBuildingEditor(),
    onSave: (model) => {
      const saved = buildingModelStore.save(model);
      pushUndoSnapshot("Save 3D model");
      f.properties.height_m = saved.heightM;
      f.properties.levels = saved.floors;
      f.properties.height_method = saved.heightStatus;
      f.properties.height_source = saved.imported ? `Imported model (${saved.imported.name})` : "3D Building Modelling workspace";
      f.updated_at = new Date().toISOString();
      commitStudioChange();
      const pl = app.places.find((x) => x.properties.id === saved.featureId);
      if (pl) {
        pl.properties.height_est_m = saved.heightM;
        pl.properties.height_source = saved.heightStatus === "measured" ? "surveyed (3D model editor)" : "estimated (3D model editor)";
        pl.properties.levels = saved.floors;
        pl.properties.has_model = true;
        refreshPlacesSource();
      }
      syncBuildingModels(true);
      return saved;
    },
  });
  studioAudit("model-open", f.id);
}

export function closeBuildingEditor(): void {
  if (buildingEditor) {
    buildingEditor.dispose();
    buildingEditor = null;
  }
  const workspace = studioEl.querySelector<HTMLElement>("#studioModelWorkspace");
  if (workspace) workspace.hidden = true;
  syncBuildingModels(true);
}

/* No rail 3D button any more: the 3D editor opens from a selected building's
 * inspector (Edit vertices / 3D model actions at the top of the panel). */
function buildBuildingModelSection(host: HTMLElement, f: StudioFeature, ro: boolean): void {
  const sec = studioSection("model3d", "3D Building Model", false);
  const model = buildingModelStore.get(f.id);
  const status = model
    ? `Saved model v${model.version} — ${model.heightM.toFixed(1)} m, ${model.floors} floor(s), ${model.roof.type} roof, walls: ${model.materials.wall.preset}${model.imported ? `, imported ${model.imported.name}` : ""}.`
    : "No saved 3D model yet — the map shows an estimated extrusion from floors/height. Open the editor to model the roof, materials, windows, doors and details; saving stores a versioned model linked to this building.";
  sec.body.appendChild(app.mk("div", "studio__hint studio-model-status", status));
  const openBtn = app.mk("button", "button button--primary button--small button--block studio-model-open", "Open 3D editor");
  openBtn.type = "button";
  openBtn.disabled = ro;
  openBtn.addEventListener("click", openBuildingEditor);
  sec.body.appendChild(openBtn);
  if (!model) {
    const saveDefaultBtn = app.mk("button", "button button--secondary button--small button--block studio-model-save-default", "Save default model");
    saveDefaultBtn.type = "button";
    saveDefaultBtn.disabled = ro;
    saveDefaultBtn.addEventListener("click", () => {
      if (denyIfViewer() || denyIfLocked(f)) return;
      const saved = buildingModelStore.save(modelForFeature(f));
      pushUndoSnapshot("Save default 3D model");
      f.properties.height_m = saved.heightM;
      f.properties.levels = saved.floors;
      f.properties.height_method = saved.heightStatus;
      f.properties.height_source = "3D Building Modelling workspace (default)";
      f.updated_at = new Date().toISOString();
      commitStudioChange();
      syncBuildingModels(true);
      renderInspector();
      app.toast("Default 3D model saved — open the editor to refine it.");
    });
    sec.body.appendChild(saveDefaultBtn);
  } else {
    const removeBtn = app.mk("button", "button button--danger button--small button--block studio-model-remove", "Remove saved model");
    removeBtn.type = "button";
    removeBtn.disabled = ro;
    removeBtn.addEventListener("click", () => {
      if (denyIfViewer() || denyIfLocked(f)) return;
      buildingModelStore.remove(f.id);
      syncBuildingModels(true);
      renderInspector();
      app.toast("Saved 3D model removed (earlier versions remain in the editor history).");
    });
    sec.body.appendChild(removeBtn);
  }
  host.appendChild(sec.wrap);
}


// Referenced by in-progress Studio vertex/split/merge tooling until its toolbar wiring lands.
void getVertexPoint;
 void deleteSelectedVertex;
 void splitSelectedFeature;
 void mergeSelectedFeatures;
 void joinLines;

document.addEventListener("keydown", (e) => {
  if (!app.studioOpenFlag) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest("input, select, textarea")) return; // typing in the inspector wins
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); undoStudio(); return; }
  if (ctrl && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) { e.preventDefault(); redoStudio(); return; }
  if (ctrl && e.key.toLowerCase() === "s") { e.preventDefault(); persistStudioDraft(); publishStudio(); return; } // draft already autosaves; Ctrl+S = Save changes
  if (e.key === "Enter") {
    if (studioPreview) { e.preventDefault(); applyStudioPreview(); return; }
    if (app.studioTool === "building" || app.studioTool === "road" || app.studioTool === "path" || app.studioTool === "hole") { finishDraft(); return; }
    return;
  }
  if (e.key === "?") { e.preventDefault(); setStudioPanel("help"); return; }
  const key = e.key.toLowerCase();
  if (!ctrl && !e.altKey) {
    if (key === "," || key === "." || e.key === "Home" || e.key === "End") {
      const move = key === "," ? -1 : key === "." ? 1 : e.key === "Home" ? "first" : "last";
      if (navigateVertex(move)) { e.preventDefault(); return; }
    }
    if (key === "1") { if (!denyIfViewer()) setStudioTool("place"); return; }
    if (key === "2") { if (!denyIfViewer()) setStudioTool("road"); return; }
    if (key === "3") { if (!denyIfViewer()) setStudioTool("building"); return; }
    if (key === "s") { straightenSelected(); return; }
    if (key === "q") { squareSelected(); return; }
    if (key === "o") { circularizeSelected(); return; }
    if (key === "a") { continueSelectedRoad(); return; }
    if (key === "r") { rotateSelectedPreview(15); return; }
    if (key === "x") {
      const f = primaryStudioFeature();
      if (f && (f.geometry.type === "LineString" || f.geometry.type === "Polygon")) splitSelectedFeature();
      else if (!denyIfViewer()) setStudioTool("delete");
      return;
    }
    if (key === "v") {
      const f = primaryStudioFeature();
      if (f && f.geometry.type === "LineString") reverseSelected();
      else setStudioTool("select");
      return;
    }
    const toolKeys: Record<string, typeof app.studioTool> = { n: "place", g: "building", l: "road", f: "path", e: "edit" };
    if (toolKeys[key]) {
      const t = toolKeys[key];
      if (denyIfViewer()) return;
      setStudioTool(t);
      return;
    }
  }
  if (e.key === "Delete" || e.key === "Backspace") {
    if (selectedVertex) { e.preventDefault(); deleteSelectedVertex(); }
    else if (selectedStudioIds.length > 0) { e.preventDefault(); confirmDeleteStudioFeatures([...selectedStudioIds]); }
    return;
  }
  if (selectedVertex && e.key.startsWith("Arrow")) {
    const f = app.studioFeatures.find((x) => x.id === selectedVertex?.featureId);
    if (!f || app.studioRole === "viewer" || studioLockedKinds.has(f.kind)) return;
    const cur = getVertexPoint(f, selectedVertex);
    if (!cur) return;
    e.preventDefault();
    const stepM = e.shiftKey ? 10 : 1;
    const dLat = stepM / 110540;
    const dLng = stepM / (111320 * Math.max(0.2, Math.cos((cur[1] * Math.PI) / 180)));
    const np: [number, number] = [
      cur[0] + (e.key === "ArrowRight" ? dLng : e.key === "ArrowLeft" ? -dLng : 0),
      cur[1] + (e.key === "ArrowUp" ? dLat : e.key === "ArrowDown" ? -dLat : 0),
    ];
    const now = Date.now();
    if (now - lastNudgePushAt > 800) { pushUndoSnapshot("Move vertex"); lastNudgePushAt = now; }
    setVertexPoint(f, selectedVertex, np);
    f.updated_at = new Date().toISOString();
    persistStudioDraft();
    refreshStudioLayers();
    renderVertexMarkers();
  }
  // Escape is handled centrally by dismissTopmost(): preview → 3D workspace
  // → in-progress drawing → leave Studio (with a guard).
});
const PLACE_CATEGORY_OPTIONS = ["faculty", "department_building", "academic_block", "lecture_hall", "library", "laboratory", "administration", "hostel", "restaurant", "cafe", "commercial", "bank", "atm", "health", "sports", "worship", "auditorium", "venue", "parking", "gate", "transport", "entrance", "water", "security", "utility", "recreation", "facility", "other"];


/* --- Feature presets (iD-style): searchable, editor-confirmed; applying a
 *     preset sets kind-appropriate category/default tags. UNILORIN-specific
 *     categories live alongside OSM-compatible ones. --- */
type StudioPreset = { id: string; label: string; kind: StudioKind; geom: "point" | "line" | "area"; category: string; defaults: Record<string, unknown> };

const STUDIO_PRESETS: StudioPreset[] = [
  { id: "road", label: "Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "residential", pedestrian: "yes", vehicle: "yes" } },
  { id: "footpath", label: "Footpath", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "footway", pedestrian: "yes", vehicle: "no" } },
  { id: "building", label: "Building", kind: "building", geom: "area", category: "facility", defaults: {} },
  { id: "lecture_hall", label: "Lecture Hall", kind: "building", geom: "area", category: "lecture_hall", defaults: {} },
  { id: "faculty", label: "Faculty", kind: "building", geom: "area", category: "faculty", defaults: {} },
  { id: "department", label: "Department", kind: "building", geom: "area", category: "department_building", defaults: {} },
  { id: "library", label: "Library", kind: "building", geom: "area", category: "library", defaults: {} },
  { id: "hospital", label: "Hospital", kind: "building", geom: "area", category: "health", defaults: { healthcare: "hospital" } },
  { id: "hostel", label: "Hostel", kind: "building", geom: "area", category: "hostel", defaults: {} },
  { id: "parking", label: "Parking", kind: "place", geom: "area", category: "parking", defaults: { amenity: "parking" } },
  { id: "bus_stop", label: "Bus Stop", kind: "place", geom: "point", category: "transport", defaults: { highway: "bus_stop", public_transport: "platform" } },
  { id: "restaurant", label: "Restaurant", kind: "building", geom: "area", category: "restaurant", defaults: { amenity: "restaurant" } },
  { id: "shop", label: "Shop", kind: "building", geom: "area", category: "commercial", defaults: { shop: "yes" } },
  { id: "sports", label: "Sports Facility", kind: "building", geom: "area", category: "sports", defaults: { leisure: "sports_centre" } },
  { id: "entrance", label: "Entrance", kind: "place", geom: "point", category: "entrance", defaults: { entrance: "yes" } },
  { id: "gate", label: "Gate", kind: "place", geom: "point", category: "gate", defaults: { barrier: "gate" } },
  { id: "water", label: "Water Facility", kind: "place", geom: "point", category: "water", defaults: { amenity: "water_point" } },
  { id: "atm", label: "ATM", kind: "place", geom: "point", category: "atm", defaults: { amenity: "atm" } },
  { id: "place_of_worship", label: "Place of Worship", kind: "building", geom: "area", category: "worship", defaults: { building: "place_of_worship" } },
  { id: "primary_road", label: "Primary Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "primary", pedestrian: "yes", vehicle: "yes" } },
  { id: "secondary_road", label: "Secondary Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "secondary", pedestrian: "yes", vehicle: "yes" } },
  { id: "campus_road", label: "Campus Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "campus_road", pedestrian: "yes", vehicle: "yes" } },
  { id: "service_road", label: "Service Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "service", pedestrian: "yes", vehicle: "yes" } },
  { id: "covered_walkway", label: "Covered Walkway", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "corridor", covered: "yes", pedestrian: "yes", vehicle: "no" } },
  { id: "bicycle_path", label: "Bicycle Path", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "cycleway", bicycle: "yes", pedestrian: "yes", vehicle: "no" } },
  { id: "entrance_road", label: "Entrance Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "service", entrance: "yes", pedestrian: "yes", vehicle: "yes" } },
  { id: "parking_access", label: "Parking Access", kind: "road", geom: "line", category: "parking", defaults: { road_type: "service", vehicle: "yes", pedestrian: "yes" } },
  { id: "stairway", label: "Stairway", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "steps", pedestrian: "yes", vehicle: "no" } },
  { id: "bridge", label: "Bridge", kind: "road", geom: "line", category: "road", defaults: { road_type: "bridge", bridge: "yes", pedestrian: "yes", vehicle: "yes" } },
  { id: "tunnel", label: "Tunnel", kind: "road", geom: "line", category: "road", defaults: { road_type: "tunnel", tunnel: "yes", pedestrian: "yes", vehicle: "yes" } },
  { id: "classroom_block", label: "Classroom Block", kind: "building", geom: "area", category: "academic_block", defaults: {} },
  { id: "auditorium", label: "Auditorium", kind: "building", geom: "area", category: "auditorium", defaults: {} },
  { id: "laboratory_complex", label: "Laboratory Complex", kind: "building", geom: "area", category: "laboratory", defaults: {} },
  { id: "administrative", label: "Administrative Building", kind: "building", geom: "area", category: "administration", defaults: {} },
  { id: "cafeteria", label: "Cafeteria", kind: "building", geom: "area", category: "cafe", defaults: { amenity: "cafe" } },
  { id: "medical_facility", label: "Medical Facility", kind: "building", geom: "area", category: "health", defaults: { healthcare: "clinic" } },
  { id: "sports_hall", label: "Sports Hall", kind: "building", geom: "area", category: "sports", defaults: { leisure: "sports_centre" } },
];

const MANAGED_TAG_KEYS = new Set(["name", "category", "description", "photograph", "aliases", "levels", "height_m", "height_method", "height_source", "road_type", "surface", "width_m", "pedestrian", "vehicle", "oneway", "bicycle", "covered", "bridge", "tunnel", "lit", "wheelchair", "verification"]);

function applyPresetToFeature(f: StudioFeature, preset: StudioPreset): void {
  const geomClass = f.geometry.type === "LineString" ? "line" : f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon" ? "area" : "point";
  if (preset.geom === geomClass) f.kind = preset.kind;
  else if (geomClass === "line" && (preset.kind === "road" || preset.kind === "path")) f.kind = preset.kind;
  Object.assign(f.properties, preset.defaults);
  f.properties.category = preset.category;
}

/* --- Sidebar preset panel (iD-style): presets for the active tool, grouped
 * by category; picking one arms its tool + preset for the next feature drawn. */
let pendingStudioPreset: StudioPreset | null = null;

let studioPresetQuery = "";

function applyPendingStudioPreset(f: StudioFeature): void {
  const preset = pendingStudioPreset;
  pendingStudioPreset = null;
  if (!preset) return;
  const geom = f.geometry.type === "LineString" ? "line" : f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon" ? "area" : "point";
  if (preset.geom === geom || (geom === "line" && (preset.kind === "road" || preset.kind === "path"))) applyPresetToFeature(f, preset);
}

function renderStudioPresetPanel(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioPresetPanel");
  if (!host) return;
  host.replaceChildren();
  const geom: StudioPreset["geom"] | null = app.studioTool === "place" ? "point"
    : (app.studioTool === "road" || app.studioTool === "path") ? "line"
    : (app.studioTool === "building" || app.studioTool === "hole") ? "area" : null;
  const q = studioPresetQuery.trim().toLowerCase();
  const ro = app.studioRole === "viewer";
  const presets = STUDIO_PRESETS.filter((p) => (!geom || p.geom === geom) && (!q || p.label.toLowerCase().includes(q) || p.category.includes(q)));
  if (presets.length === 0) {
    host.appendChild(app.mk("div", "studio__hint", "No presets match — clear the search or pick Browse (➤) to see all."));
    return;
  }
  const groups = new Map<string, StudioPreset[]>();
  for (const p of presets) {
    const arr = groups.get(p.category) ?? [];
    arr.push(p);
    groups.set(p.category, arr);
  }
  for (const [cat, items] of groups) {
    host.appendChild(app.mk("div", "studio-presetpanel__grouptitle", app.categoryLabel(cat)));
    for (const p of items) {
      const b = app.mk("button", `studio-presetpanel__item${pendingStudioPreset?.id === p.id ? " studio-presetpanel__item--active" : ""}`);
      b.type = "button";
      b.disabled = ro;
      b.setAttribute("aria-pressed", String(pendingStudioPreset?.id === p.id));
      b.title = ro ? "Viewer role is read-only" : `Draw a ${p.label.toLowerCase()}`;
      b.append(
        app.mk("span", "studio-presetpanel__icon", p.geom === "point" ? "●" : p.geom === "line" ? "╱" : "▭"),
        app.mk("span", "", p.label),
      );
      b.addEventListener("click", () => {
        pendingStudioPreset = p;
        const toolName = p.geom === "point" ? "place" : p.geom === "line" ? p.kind : "building";
        setStudioTool(toolName as typeof app.studioTool);
        renderStudioPresetPanel();
      });
      host.appendChild(b);
    }
  }
}

function applyStudioPreset(f: StudioFeature, preset: StudioPreset): void {
  const doApply = (): void => {
    pushUndoSnapshot(`Apply preset ${preset.label}`);
    applyPresetToFeature(f, preset);
    f.updated_at = new Date().toISOString();
    commitStudioChange();
    studioAudit("preset", `${preset.label} → ${f.id}`);
    app.toast(`Preset “${preset.label}” applied.`);
  };
  if (studioInspectorDirty && !studioGuardBypass) {
    confirmStudioDiscard({
      title: "Unsaved feature edits",
      body: "This feature has unsaved inspector edits. Save them before applying a preset, discard them, or cancel.",
      saveLabel: "Save & apply preset",
      leaveLabel: "Discard & apply preset",
      onProceed: () => { clickInspectorSave(); doApply(); },
    });
    return;
  }
  doApply();
}

function buildPresetPicker(f: StudioFeature): HTMLElement {
  const wrap = app.mk("div", "studio-preset");
  const search = app.mk("input", "form-field studio-preset__search");
  search.type = "search";
  search.placeholder = "Search presets… (e.g. Library, Hospital, Bus Stop)";
  search.setAttribute("aria-label", "Search feature presets");
  const list = app.mk("div", "studio-preset__list");
  const renderList = (q: string): void => {
    list.replaceChildren();
    const query = q.trim().toLowerCase();
    const matches = STUDIO_PRESETS.filter((p) => !query || p.label.toLowerCase().includes(query) || p.category.includes(query)).slice(0, 8);
    if (matches.length === 0) {
      list.appendChild(app.mk("div", "studio__hint", "No presets match."));
      return;
    }
    for (const preset of matches) {
      const b = app.mk("button", "studio-preset__item", preset.label);
      b.type = "button";
      b.addEventListener("click", () => applyStudioPreset(f, preset));
      list.appendChild(b);
    }
  };
  search.addEventListener("input", () => renderList(search.value));
  renderList("");
  wrap.append(app.mk("div", "panel-section-title", "Preset"), search, list);
  return wrap;
}

function renderBulkInspector(host: HTMLElement): void {
  const sel = app.studioFeatures.filter((x) => selectedStudioIds.includes(x.id));
  const backBtn = app.mk("button", "button button--secondary button--small studio-inspector__back");
  backBtn.type = "button";
  backBtn.innerHTML = `${app.UI_ICONS.back}<span>Deselect all</span>`;
  backBtn.addEventListener("click", () => selectStudioFeature(null));
  host.appendChild(backBtn);
  host.appendChild(app.mk("div", "studio-inspector__title", `${sel.length} features selected`));
  host.appendChild(app.mk("div", "studio__hint", sel.slice(0, 8).map((x) => x.properties.name || x.id).join(", ") + (sel.length > 8 ? ` and ${sel.length - 8} more` : "")));
  const catSel = app.mk("select", "form-field") as HTMLSelectElement;
  for (const c of PLACE_CATEGORY_OPTIONS) {
    const o = app.mk("option", "", app.categoryLabel(c));
    o.value = c;
    catSel.appendChild(o);
  }
  const applyCat = app.mk("button", "button button--secondary button--small button--block", "Apply category to places/buildings");
  applyCat.type = "button";
  applyCat.addEventListener("click", () => applyCategoryToSelection(catSel.value));
  host.append(inspectorField("Category (bulk)", catSel), applyCat);
  const mergeBtn = app.mk("button", "button button--secondary button--small button--block", "Merge selected lines / areas");
  mergeBtn.type = "button";
  mergeBtn.addEventListener("click", () => mergeSelectedFeatures());
  const deleteBtn = app.mk("button", "button button--danger button--small button--block", `Delete ${sel.length} features`);
  deleteBtn.type = "button";
  deleteBtn.addEventListener("click", () => confirmDeleteStudioFeatures([...selectedStudioIds]));
  host.append(mergeBtn, deleteBtn);
  host.appendChild(app.mk("div", "studio__hint", "Shift+click features on the map or in the list to add/remove them. The last clicked feature is the primary (its properties show when one feature is selected)."));
}

function applyCategoryToSelection(category: string): void {
  if (denyIfViewer()) return;
  pushUndoSnapshot("Bulk category");
  let n = 0;
  for (const f of app.studioFeatures) {
    if (selectedStudioIds.includes(f.id) && (f.kind === "place" || f.kind === "building")) {
      f.properties.category = category;
      f.updated_at = new Date().toISOString();
      n++;
    }
  }
  commitStudioChange();
  app.toast(`Category “${app.categoryLabel(category)}” applied to ${n} feature(s).`);
}

function inspectorField(label: string, control: HTMLElement): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "studio-field";
  const lab = document.createElement("label");
  lab.textContent = label;
  wrap.append(lab, control);
  return wrap;
}

/* --- "Select feature type" browser (iD's preset chooser, screenshot 3):
 *  full sidebar overlay with search, grouped presets and info buttons. --- */
function closeTypeBrowser(): void {
  const tb = studioEl.querySelector<HTMLElement>("#studioTypeBrowser");
  if (tb) { tb.hidden = true; tb.replaceChildren(); }
}

/** iD-style collapsible section used by the inspector (Feature Type /
 *  Issues / Fields / Tags). The header toggles the body and carries a
 *  data-studio-section key so tests and keyboard flows can target it. */
function studioSection(key: string, title: string, open: boolean): { wrap: HTMLElement; body: HTMLElement; head: HTMLElement } {
  const wrap = app.mk("div", "studio-section");
  const head = app.mk("button", "studio-section__head");
  head.type = "button";
  head.dataset.studioSection = key;
  head.setAttribute("aria-expanded", String(open));
  const chev = app.mk("span", "studio-section__chev", open ? "▾" : "▸");
  head.append(chev, app.mk("span", "studio-section__label", title));
  const body = app.mk("div", "studio-section__body");
  body.hidden = !open;
  head.addEventListener("click", () => {
    const nowOpen = body.hidden;
    body.hidden = !nowOpen;
    head.setAttribute("aria-expanded", String(nowOpen));
    chev.textContent = nowOpen ? "▾" : "▸";
  });
  wrap.append(head, body);
  return { wrap, body, head };
}

function studioTypeLabel(f: StudioFeature): string {
  const preset = STUDIO_PRESETS.find((p) => p.category === f.properties.category && p.kind === f.kind);
  if (preset) return preset.label;
  if (f.kind === "road") return "Road";
  if (f.kind === "path") return "Footpath";
  return f.kind === "building" ? "Building" : "Place";
}

function renderInspector(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioInspector");
  if (!host) return;
  studioInspectorDirty = false; // the form is rebuilt from the saved feature
  host.replaceChildren();
  closeTypeBrowser();
  /* iD-style pane swap: nothing selected → preset/feature browser; selected → inspector. */
  const f = app.studioFeatures.find((x) => x.id === app.selectedStudioId);
  const browsePane = studioEl.querySelector<HTMLElement>("#studioBrowsePane");
  const inspectorPane = studioEl.querySelector<HTMLElement>("#studioInspectorPane");
  if (browsePane) browsePane.hidden = !!f;
  if (inspectorPane) inspectorPane.hidden = !f;
  if (f && inspectorPane) inspectorPane.scrollIntoView({ block: "start" });
  if (!f) {
    host.innerHTML = `<div class="studio__hint">Select a feature on the map or in the list to edit its properties. Shift+click to select several.</div>`;
    return;
  }
  if (selectedStudioIds.length > 1) {
    renderBulkInspector(host);
    return;
  }
  const ro = app.studioRole === "viewer";
  const inspectorBackBtn = app.mk("button", "button button--secondary button--small studio-inspector__back");
  inspectorBackBtn.type = "button";
  inspectorBackBtn.setAttribute("aria-label", "Back to feature list (deselect)");
  inspectorBackBtn.innerHTML = `${app.UI_ICONS.back}<span>Back to feature list</span>`;
  inspectorBackBtn.addEventListener("click", () => selectStudioFeature(null));
  host.appendChild(inspectorBackBtn);
  const title = app.mk("div", "studio-inspector__title", `${KIND_LABELS[f.kind].replace(/s$/, "")} · ${f.source}`);
  host.appendChild(title);
  /* Primary actions up front (iD-style): reshape geometry or open the 3D
   * editor. Delete stays with the feature actions below (with confirmation). */
  if (!ro && f.geometry.type !== "Point") {
    const actionsRow = app.mk("div", "studio-inspector__actions");
    const editGeomBtn = app.mk("button", `button button--small ${app.studioTool === "edit" ? "button--primary" : "button--secondary"}`, app.studioTool === "edit" ? "Editing vertices — click to finish" : "Edit vertices");
    editGeomBtn.type = "button";
    editGeomBtn.title = "Drag vertices to reshape; click a midpoint to add one (E)";
    editGeomBtn.addEventListener("click", () => setStudioTool(app.studioTool === "edit" ? "select" : "edit"));
    actionsRow.appendChild(editGeomBtn);
    if (f.kind === "building" && footprintPolygonsOf(f).length > 0) {
      const modelBtn = app.mk("button", "button button--secondary button--small", "3D model");
      modelBtn.type = "button";
      modelBtn.title = "Open the 3D building modelling workspace for this building";
      modelBtn.addEventListener("click", () => { void openBuildingEditor(); });
      actionsRow.appendChild(modelBtn);
    }
    host.appendChild(actionsRow);
  }
  /* --- Feature Type (iD: type summary + searchable preset chooser) --- */
  const typeSec = studioSection("type", "Feature Type", true);
  const typeSummary = app.mk("div", "studio-type-summary");
  typeSummary.append(
    app.mk("span", "studio-type-summary__icon", f.geometry.type === "Point" ? "●" : f.geometry.type === "LineString" ? "╱" : "▭"),
    app.mk("span", "studio-type-summary__label", studioTypeLabel(f)),
  );
  typeSec.body.appendChild(typeSummary);
  if (!ro) {
    typeSec.body.appendChild(buildPresetPicker(f));
  }
  host.appendChild(typeSec.wrap);
  /* --- Issues (live validation for THIS feature) --- */
  const issueMsgs = validateStudioFeatures().filter((m) => m.featureId === f.id || m.pairId === f.id);
  if (issueMsgs.length > 0) {
    const issueSec = studioSection("issues", `Issues (${issueMsgs.length})`, true);
    for (const m of issueMsgs) {
      const row = app.mk("div", "studio-issue-row");
      const main = app.mk("button", "validation-row__main studio-issue-row__main");
      main.type = "button";
      main.textContent = `${m.level === "error" ? "✕" : "⚠"} ${m.text}`;
      main.addEventListener("click", () => {
        if (m.fix === "select-pair" && m.featureId && m.pairId) {
          applyStudioSelection(m.featureId, true);
          applyStudioSelection(m.pairId, false, true);
        } else if (m.featureId) {
          selectStudioFeature(m.featureId, true);
        }
      });
      row.appendChild(main);
      if (m.fix && !ro) {
        const fixBtn = app.mk("button", "button button--secondary button--small validation-row__fix", m.fixLabel ?? "Fix");
        fixBtn.type = "button";
        fixBtn.addEventListener("click", () => runValidationFix(m));
        row.appendChild(fixBtn);
      }
      issueSec.body.appendChild(row);
    }
    host.appendChild(issueSec.wrap);
  }
  /* --- Fields (kind-specific property form) --- */
  const fieldsSec = studioSection("fields", "Fields", true);
  const nameInput = app.mk("input", "form-field");
  nameInput.value = f.properties.name;
  nameInput.placeholder = "Name";
  nameInput.disabled = ro;
  fieldsSec.body.appendChild(inspectorField("Name", nameInput));
  if (f.kind === "place" || f.kind === "building") {
    const catSel = app.mk("select", "form-field") as HTMLSelectElement;
    for (const c of PLACE_CATEGORY_OPTIONS) {
      const o = app.mk("option", "", app.categoryLabel(c));
      o.value = c;
      catSel.appendChild(o);
    }
    catSel.value = PLACE_CATEGORY_OPTIONS.includes(f.properties.category ?? "") ? (f.properties.category as string) : "other";
    catSel.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Category", catSel));
    // Automatic category detection: suggest from the name; the editor
    // confirms (Apply) or keeps/changes the category explicitly above.
    const categorySuggestionEl = app.mk("div", "studio__hint studio-category-suggestion");
    const updateCategorySuggestion = (): void => {
      const svc = getGeoSyncService();
      categorySuggestionEl.replaceChildren();
      if (!svc || ro) return;
      const suggestion = svc.suggestCategoryFor({ id: f.id, kind: f.kind, geometry: f.geometry, properties: { name: nameInput.value, category: catSel.value } });
      if (!suggestion) return;
      const applyBtn = app.mk("button", "button button--secondary button--small", "Apply");
      applyBtn.type = "button";
      applyBtn.addEventListener("click", () => {
        catSel.value = suggestion;
        studioInspectorDirty = true;
        categorySuggestionEl.replaceChildren();
      });
      categorySuggestionEl.append(app.mk("span", "", `Suggested category: ${app.categoryLabel(suggestion)}`), applyBtn);
    };
    nameInput.addEventListener("input", updateCategorySuggestion);
    catSel.addEventListener("change", updateCategorySuggestion);
    fieldsSec.body.appendChild(categorySuggestionEl);
    updateCategorySuggestion();
    const aliasInput = app.mk("input", "form-field");
    aliasInput.value = (f.properties.aliases ?? []).join(", ");
    aliasInput.placeholder = "Other names (comma separated)";
    aliasInput.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Alternative names", aliasInput));
    const descInput = app.mk("textarea", "form-field studio-textarea");
    descInput.value = f.properties.description ?? "";
    descInput.placeholder = "Description";
    descInput.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Description", descInput));
    const photoIn = app.mk("input", "form-field");
    photoIn.value = f.properties.photograph ?? "";
    photoIn.placeholder = "https://… or /photos/…";
    photoIn.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Photograph URL", photoIn));
    var levelsIn: HTMLInputElement | null = null;
    var heightIn: HTMLInputElement | null = null;
    if (f.kind === "building") {
      levelsIn = app.mk("input", "form-field");
      levelsIn.type = "number"; levelsIn.min = "0"; levelsIn.max = "60";
      levelsIn.value = f.properties.levels === null || f.properties.levels === undefined ? "" : String(f.properties.levels);
      levelsIn.disabled = ro;
      fieldsSec.body.appendChild(inspectorField("Floors (levels)", levelsIn));
      heightIn = app.mk("input", "form-field");
      heightIn.type = "number"; heightIn.min = "0"; heightIn.max = "300"; heightIn.step = "0.5";
      heightIn.value = f.properties.height_m === null || f.properties.height_m === undefined ? "" : String(f.properties.height_m);
      heightIn.disabled = ro;
      fieldsSec.body.appendChild(inspectorField("Height (m, est. if blank from floors)", heightIn));
      fieldsSec.body.appendChild(app.mk("div", "studio__hint", `Footprint area ≈ ${Math.round(geoPolygonAreaM2(footprintPolygonsOf(f)[0] ?? []))} m² — edit the 3D model below.`));
    }
    var catSelEl: HTMLSelectElement | null = catSel;
    var aliasEl: HTMLInputElement | null = aliasInput;
    var descEl: HTMLTextAreaElement | null = descInput;
    var photoEl: HTMLInputElement | null = photoIn;
    var levelsEl: HTMLInputElement | null = f.kind === "building" ? levelsIn : null;
    var heightEl: HTMLInputElement | null = f.kind === "building" ? heightIn : null;
  }
  if (f.kind === "road" || f.kind === "path") {
    const typeSel = app.mk("select", "form-field") as HTMLSelectElement;
    const typeOptions = f.kind === "path"
      ? ["footway", "path", "pedestrian", "steps", "corridor", "crossing", "cycleway", "covered_walkway"]
      : ["residential", "service", "unclassified", "tertiary", "secondary", "primary", "trunk", "motorway", "campus_road", "pedestrian", "footway", "cycleway"];
    for (const t of typeOptions) {
      const o = app.mk("option", "", t);
      o.value = t;
      typeSel.appendChild(o);
    }
    typeSel.value = typeOptions.includes(f.properties.road_type ?? "") ? (f.properties.road_type as string) : typeOptions[0];
    typeSel.disabled = ro;
    fieldsSec.body.appendChild(inspectorField(f.kind === "path" ? "Path type" : "Road type", typeSel));
    const surfSel = app.mk("select", "form-field") as HTMLSelectElement;
    for (const t of ["", "asphalt", "concrete", "paved", "unpaved", "dirt", "gravel", "grass"]) {
      const o = app.mk("option", "", t || "(unknown)");
      o.value = t;
      surfSel.appendChild(o);
    }
    surfSel.value = f.properties.surface ?? "";
    surfSel.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Surface", surfSel));
    const widthIn = app.mk("input", "form-field");
    widthIn.type = "number"; widthIn.min = "0"; widthIn.step = "0.5";
    widthIn.value = f.properties.width_m === null || f.properties.width_m === undefined ? "" : String(f.properties.width_m);
    widthIn.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Width (m, if known)", widthIn));
    const mkYesNo = (label: string, current: string | undefined): HTMLSelectElement => {
      const sel = app.mk("select", "form-field") as HTMLSelectElement;
      for (const v of ["", "yes", "no"]) {
        const o = app.mk("option", "", v === "" ? "(default)" : v);
        o.value = v;
        sel.appendChild(o);
      }
      sel.value = current ?? "";
      sel.disabled = ro;
      fieldsSec.body.appendChild(inspectorField(label, sel));
      return sel;
    };
    var typeEl: HTMLSelectElement | null = typeSel;
    var surfEl: HTMLSelectElement | null = surfSel;
    var widthEl: HTMLInputElement | null = widthIn;
    var pedEl = mkYesNo("Pedestrian access", f.properties.pedestrian);
    var vehEl = mkYesNo("Vehicle access", f.properties.vehicle);
    var onewayEl = mkYesNo("One-way (vehicles)", f.properties.oneway);
    var bicycleEl = mkYesNo("Bicycle access", f.properties.bicycle as string | undefined);
    var coveredEl = mkYesNo("Covered", f.properties.covered as string | undefined);
    const descRoad = app.mk("textarea", "form-field studio-textarea");
    descRoad.value = f.properties.description ?? "";
    descRoad.placeholder = "Notes";
    descRoad.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Notes", descRoad));
    var descRoadEl: HTMLTextAreaElement | null = descRoad;
  }
  const verSel = app.mk("select", "form-field") as HTMLSelectElement;
  for (const v of ["provisional", "submitted", "verified", "rejected"] as SurveyStatus[]) {
    const o = app.mk("option", "", v);
    o.value = v;
    verSel.appendChild(o);
  }
  verSel.value = f.properties.verification;
  verSel.disabled = ro;
  fieldsSec.body.appendChild(inspectorField("Verification status", verSel));
  host.appendChild(fieldsSec.wrap);
  const meta = app.mk("div", "studio__hint", `ID ${f.id}${f.osmWayId ? ` · OSM way ${f.osmWayId}` : ""} · updated ${f.updated_at.slice(0, 16).replace("T", " ")}`);
  // Selected vertex + geometry operations (split / hole / delete)
  if (selectedVertex?.featureId === f.id) {
    const vpt = getVertexPoint(f, selectedVertex);
    const vbox = app.mk("div", "studio-vertex-box");
    vbox.appendChild(app.mk("div", "panel-section-title", `Vertex ${selectedVertex.index + 1} selected`));
    if (vpt) {
      const vring = featureRings(f).find((r) => sameRingPath(r.path, selectedVertex!.ringPath));
      const vIdx = selectedVertex!.index;
      const vCount = vring?.pts.length ?? 0;
      const prevPt = vring && vCount > 0 ? vring.pts[(vIdx - 1 + vCount) % vCount] : undefined;
      const nextPt = vring && vCount > 0 ? vring.pts[(vIdx + 1) % vCount] : undefined;
      const segText = vring && vCount > 1 ? ` · segments ${prevPt ? haversineM(prevPt, vpt).toFixed(1) : "—"} m / ${nextPt ? haversineM(vpt, nextPt).toFixed(1) : "—"} m` : "";
      let connected = 0;
      for (const other of app.studioFeatures) {
        if (other.id === f.id) continue;
        if (collectCoords(other.geometry).some((p) => haversineM(p, vpt) <= 0.6)) connected++;
      }
      vbox.appendChild(app.mk("div", "studio__hint", `${vpt[1].toFixed(6)}, ${vpt[0].toFixed(6)}${segText} · ${connected} connected feature(s) · drag its marker, or nudge with arrow keys (Shift = 10 m)`));
    }
    const delVertexBtn = app.mk("button", "button button--secondary button--small", "Delete vertex");
    delVertexBtn.type = "button";
    delVertexBtn.disabled = ro;
    delVertexBtn.addEventListener("click", () => deleteSelectedVertex());
    vbox.appendChild(delVertexBtn);
    host.appendChild(vbox);
  }
  const opsRow = app.mk("div", "studio-ops");
  const splitBtn = app.mk("button", "button button--secondary button--small", f.geometry.type === "Polygon" ? "Split area…" : "Split line");
  splitBtn.type = "button";
  splitBtn.disabled = ro || !(f.geometry.type === "LineString" || f.geometry.type === "Polygon");
  splitBtn.title = f.geometry.type === "Polygon" ? "Cut the area along two boundary corners" : f.geometry.type === "LineString" ? "Split at the selected vertex (or the middle vertex)" : "Only lines and areas can be split";
  splitBtn.addEventListener("click", () => splitSelectedFeature());
  opsRow.appendChild(splitBtn);
  if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") {
    const holeBtn = app.mk("button", "button button--secondary button--small", "Add hole");
    holeBtn.type = "button";
    holeBtn.disabled = ro;
    holeBtn.title = "Draw a hole inside this area (double-click to finish)";
    holeBtn.addEventListener("click", () => {
      if (denyIfViewer()) return;
      holeTargetId = f.id;
      app.setDraftPoints([]);
      setStudioTool("hole");
    });
    opsRow.appendChild(holeBtn);
  }
  const deleteBtn = app.mk("button", "button button--danger button--small", "Delete feature");
  deleteBtn.type = "button";
  deleteBtn.disabled = ro;
  deleteBtn.addEventListener("click", () => confirmDeleteStudioFeatures([f.id]));
  opsRow.appendChild(deleteBtn);
  host.appendChild(opsRow);
  buildGeometryOpsSection(host, f, ro);
  if (f.kind === "building") buildBuildingModelSection(host, f, ro);
  // Raw tags (advanced): every non-managed property is an editable tag,
  // OSM-compatible or UNILORIN-specific. Applied by Save feature above.
  const tagCount = Object.entries(f.properties).filter(([k, v]) => !MANAGED_TAG_KEYS.has(k) && v !== undefined && v !== null).length;
  const tagsSec = studioSection("tags", `Tags (${tagCount})`, false);
  const tagsWrap = app.mk("div", "studio-tags");
  const makeTagRow = (key: string, value: string): HTMLDivElement => {
    const row = app.mk("div", "studio-tag-row");
    const keyIn = app.mk("input", "form-field studio-tag-key");
    keyIn.value = key;
    keyIn.placeholder = "key";
    keyIn.disabled = ro;
    keyIn.setAttribute("aria-label", "Tag key");
    const valIn = app.mk("input", "form-field studio-tag-value");
    valIn.value = value;
    valIn.placeholder = "value";
    valIn.disabled = ro;
    valIn.setAttribute("aria-label", `Tag value for ${key}`);
    const delBtn = app.mk("button", "button button--secondary button--small studio-tag-remove", "×");
    delBtn.type = "button";
    delBtn.disabled = ro;
    delBtn.setAttribute("aria-label", `Remove tag ${key}`);
    delBtn.addEventListener("click", () => { row.remove(); studioInspectorDirty = true; });
    row.append(keyIn, valIn, delBtn);
    return row;
  };
  for (const [k, v] of Object.entries(f.properties).sort(([a], [b]) => a.localeCompare(b))) {
    if (MANAGED_TAG_KEYS.has(k) || v === undefined || v === null) continue;
    tagsWrap.appendChild(makeTagRow(k, Array.isArray(v) ? v.join(", ") : String(v)));
  }
  tagsSec.body.appendChild(tagsWrap);
  if (!ro) {
    const addRow = app.mk("div", "studio-tag-addrow");
    const newKey = app.mk("input", "form-field studio-tag-new-key");
    newKey.placeholder = "new key (e.g. opening_hours)";
    newKey.setAttribute("aria-label", "New tag key");
    const newVal = app.mk("input", "form-field studio-tag-new-value");
    newVal.placeholder = "value";
    newVal.setAttribute("aria-label", "New tag value");
    const addBtn = app.mk("button", "button button--secondary button--small", "Add tag");
    addBtn.type = "button";
    addBtn.addEventListener("click", () => {
      const k = newKey.value.trim();
      if (!k) { app.toast("Type a tag key first."); return; }
      tagsWrap.appendChild(makeTagRow(k, newVal.value));
      newKey.value = "";
      newVal.value = "";
      studioInspectorDirty = true;
      newKey.focus();
    });
    addRow.append(newKey, newVal, addBtn);
    tagsSec.body.appendChild(addRow);
    tagsSec.body.appendChild(app.mk("div", "studio__hint", "Tags are saved with Save feature below — e.g. opening_hours, phone, website, wheelchair, entrance."));
  }
  host.appendChild(tagsSec.wrap);
  if (!ro) {
    const saveBtn = app.mk("button", "button button--primary button--small button--block", "Save feature");
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => {
      pushUndoSnapshot("Save feature");
      f.properties.name = nameInput.value.trim();
      if (f.kind === "place" || f.kind === "building") {
        f.properties.category = catSelEl?.value;
        f.properties.aliases = (aliasEl?.value ?? "").split(",").map((a) => a.trim()).filter(Boolean);
        f.properties.description = descEl?.value.trim() || undefined;
        f.properties.photograph = photoEl?.value.trim() || undefined;
        if (f.kind === "building") {
          const lv = levelsEl?.value.trim();
          f.properties.levels = lv ? Number(lv) : null;
          const ht = heightEl?.value.trim();
          f.properties.height_m = ht ? Number(ht) : (f.properties.levels ? Number(f.properties.levels) * 3 : null);
        }
      } else {
        f.properties.road_type = typeEl?.value;
        f.properties.surface = surfEl?.value || undefined;
        const w = widthEl?.value.trim();
        f.properties.width_m = w ? Number(w) : null;
        f.properties.pedestrian = pedEl?.value || undefined;
        f.properties.vehicle = vehEl?.value || undefined;
        f.properties.oneway = onewayEl?.value || undefined;
        f.properties.bicycle = bicycleEl?.value || undefined;
        f.properties.covered = coveredEl?.value || undefined;
        f.properties.description = descRoadEl?.value.trim() || undefined;
      }
      for (const k of Object.keys(f.properties)) if (!MANAGED_TAG_KEYS.has(k)) delete f.properties[k];
      host.querySelectorAll(".studio-tag-row").forEach((row) => {
        const k = row.querySelector<HTMLInputElement>(".studio-tag-key")?.value.trim();
        const v = row.querySelector<HTMLInputElement>(".studio-tag-value")?.value ?? "";
        if (k) f.properties[k] = v;
      });
      let verification = verSel.value as SurveyStatus;
      if (verification === "verified" && app.studioRole === "editor") {
        verification = "submitted";
        app.toast("Editors can submit for verification — a Reviewer/Admin must verify.");
      }
      f.properties.verification = verification;
      f.updated_at = new Date().toISOString();
      commitStudioChange();
      if (app.studioTool === "select") renderVertexMarkers();
      studioAudit("edit", `${f.kind} ${f.id}`);
      app.toast(`Saved "${f.properties.name || f.id}" (draft). Publish to sync the main app.`);
    });
    host.appendChild(saveBtn);
  }
  host.appendChild(meta);
}

type StudioValidationFix = "close-ring" | "dedupe-points" | "snap-endpoint" | "apply-category" | "remove-feature" | "select-pair" | "split-junction" | "open-model-editor";

type StudioValidationMsg = {
  level: "error" | "warning";
  text: string;
  featureId?: string;
  pairId?: string;
  fix?: StudioValidationFix;
  fixLabel?: string;
  fixPoint?: [number, number];
  fixEnd?: number; // 0 = first point, 1 = last point (lines)
};

function collectVertices(f: StudioFeature): [number, number][] {
  return collectCoords(f.geometry);
}

function segmentsProperlyIntersect(a: [number, number], b: [number, number], c: [number, number], d: [number, number]): boolean {
  const orient = (p: [number, number], q: [number, number], r: [number, number]) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}

function ringSelfIntersects(pts: [number, number][], closed: boolean): boolean {
  const n = pts.length;
  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    for (let j = i + 2; j < segCount; j++) {
      if (closed && i === 0 && j === segCount - 1) continue; // shares the closing vertex
      if (segmentsProperlyIntersect(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) return true;
    }
  }
  return false;
}

function dedupeRingInPlace(full: [number, number][], isArea: boolean): void {
  if (full.length < 2) return;
  const kept: [number, number][] = [full[0]];
  const body = isArea ? full.slice(0, -1) : full;
  for (let i = 1; i < body.length; i++) {
    if (haversineM(body[i], kept[kept.length - 1]) >= 1) kept.push(body[i]);
  }
  if (isArea) kept.push(kept[0]);
  full.splice(0, full.length, ...kept);
}

function runValidationFix(m: StudioValidationMsg): void {
  const f = app.studioFeatures.find((x) => x.id === m.featureId);
  if (!f || !m.fix) return;
  if (denyIfViewer()) return;
  pushUndoSnapshot(`Validation fix: ${m.fixLabel ?? m.fix}`);
  if (m.fix === "close-ring" && f.geometry.type === "Polygon") {
    const rings = f.geometry.coordinates as [number, number][][];
    const ring = rings[0];
    if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) ring.push([...ring[0]]);
  } else if (m.fix === "dedupe-points") {
    for (const ring of featureRings(f)) dedupeRingInPlace(ring.full, f.geometry.type !== "LineString" && f.geometry.type !== "Point");
  } else if (m.fix === "snap-endpoint" && f.geometry.type === "LineString" && m.fixPoint) {
    const coords = (f.geometry.coordinates as [number, number][]).slice();
    if (m.fixEnd === 0) coords[0] = m.fixPoint; else coords[coords.length - 1] = m.fixPoint;
    f.geometry = { ...f.geometry, coordinates: coords };
  } else if (m.fix === "apply-category") {
    const suggestion = getGeoSyncService()?.suggestCategoryFor(f);
    if (suggestion) f.properties.category = suggestion;
  } else if (m.fix === "remove-feature") {
    buildingModelStore.remove(f.id);
    app.setStudioFeatures(app.studioFeatures.filter((x) => x.id !== f.id));
    selectedStudioIds = selectedStudioIds.filter((x) => x !== f.id);
    if (app.selectedStudioId === f.id) app.setSelectedStudioId(selectedStudioIds[selectedStudioIds.length - 1] ?? null);
    commitStudioChange();
    renderValidation(validateStudioFeatures());
    app.toast("Segment removed (Undo available).");
    return;
  } else if (m.fix === "split-junction" && m.pairId && m.fixPoint) {
    const other = app.studioFeatures.find((x) => x.id === m.pairId);
    const junction = m.fixPoint;
    const insertJunction = (feat: StudioFeature): void => {
      if (feat.geometry.type !== "LineString") return;
      const coords = (feat.geometry.coordinates as GeoLngLat[]).slice();
      const close = closestPointOnPolyline(junction, coords);
      if (!close) return;
      coords.splice(close.segmentIndex + 1, 0, close.point);
      feat.geometry = { ...feat.geometry, coordinates: coords };
      feat.updated_at = new Date().toISOString();
    };
    insertJunction(f);
    if (other) insertJunction(other);
  } else if (m.fix === "open-model-editor") {
    selectStudioFeature(f.id, true);
    openBuildingEditor();
    return;
  } else if (m.fix === "select-pair") {
    if (m.featureId) applyStudioSelection(m.featureId, true);
    if (m.pairId) applyStudioSelection(m.pairId, false, true);
    return;
  }
  f.updated_at = new Date().toISOString();
  commitStudioChange();
  renderValidation(validateStudioFeatures());
  app.toast("Fix applied (Undo available).");
}

function validateStudioFeatures(): StudioValidationMsg[] {
  const msgs: StudioValidationMsg[] = [];
  const lineFeatures = app.studioFeatures.filter((f) => f.kind === "road" || f.kind === "path");
  for (const f of app.studioFeatures) {
    const pts = collectCoords(f.geometry);
    if (pts.length === 0) { msgs.push({ level: "error", text: `"${f.properties.name || f.id}": empty/invalid geometry`, featureId: f.id }); continue; }
    if (pts.some(([lng, lat]) => lng < -180 || lng > 180 || lat < -90 || lat > 90)) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": coordinate out of range`, featureId: f.id });
    if ((f.kind === "place" || f.kind === "building") && !(f.properties.name ?? "").trim()) msgs.push({ level: "error", text: `${f.kind} ${f.id}: name is required before publishing`, featureId: f.id });
    if (f.geometry.type === "Polygon") {
      const ring = ((f.geometry.coordinates as [number, number][][])[0] ?? []);
      if (ring.length < 4) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": polygon needs at least 3 corners`, featureId: f.id });
      else if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": polygon ring is not closed`, featureId: f.id });
    }
    if (f.geometry.type === "LineString") {
      const coords = f.geometry.coordinates as [number, number][];
      if (coords.length < 2) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": line needs at least 2 points`, featureId: f.id });
      if (f.kind === "road" && f.properties.vehicle === "no" && f.properties.pedestrian === "no") msgs.push({ level: "error", text: `"${f.properties.name || f.id}": both pedestrian and vehicle access are 'no' — not routable`, featureId: f.id });
    }
  }
  // Duplicate names near each other (shared duplicate-detection service)
  const named: DuplicateCandidate[] = app.studioFeatures
    .filter((f) => (f.kind === "place" || f.kind === "building") && (f.properties.name ?? "").trim())
    .map((f) => { const c = geometryCentroid(f.geometry); return { id: f.id, name: f.properties.name, lng: c[0], lat: c[1] }; });
  for (const pair of findSameNamePairs(named, 50)) {
    msgs.push({ level: "warning", text: `Possible duplicate: "${pair.name}" appears twice within 50 m`, featureId: pair.aId });
  }
  // Connectivity for roads/paths: endpoints must meet another segment or a place
  const endpointsOf = (f: StudioFeature): [number, number][] => {
    const pts = collectCoords(f.geometry);
    if (pts.length === 0) return [];
    return f.geometry.type === "Polygon" ? [] : [pts[0], pts[pts.length - 1]];
  };
  const othersVerts: { pt: [number, number]; id: string }[] = [];
  for (const f of lineFeatures) for (const p of collectVertices(f)) othersVerts.push({ pt: p, id: f.id });
  for (const f of app.studioFeatures) if (f.kind === "place") { const c = collectCoords(f.geometry); if (c[0]) othersVerts.push({ pt: c[0], id: f.id }); }
  const disconnectedIds = new Set<string>();
  for (const f of lineFeatures) {
    const eps = endpointsOf(f);
    eps.forEach((ep, endIdx) => {
      let nearest: { pt: [number, number]; d: number } | null = null;
      for (const o of othersVerts) {
        if (o.id === f.id) continue;
        const d = haversineM(o.pt, ep);
        if (!nearest || d < nearest.d) nearest = { pt: o.pt, d };
      }
      if (!nearest || nearest.d > 25) {
        disconnectedIds.add(f.id);
        const msg: StudioValidationMsg = { level: "warning", text: `"${f.properties.name || f.id}": endpoint not connected to any other edited road/path or place within 25 m — routing will not reach it until connected (load OSM roads for network context)`, featureId: f.id };
        if (nearest && nearest.d <= 60) {
          msg.fix = "snap-endpoint";
          msg.fixLabel = "Snap endpoint";
          msg.fixPoint = nearest.pt;
          msg.fixEnd = endIdx === 0 ? 0 : 1;
        }
        msgs.push(msg);
      }
    });
  }
  /* --- Extended checks: overlaps, self-intersection, short/duplicated
   *     geometry, generic categories, broken navigation connectivity --- */
  const svcForValidation = getGeoSyncService();
  for (const f of app.studioFeatures) {
    const label = f.properties.name || f.id;
    for (const ring of featureRings(f)) {
      let hasDupPair = false;
      for (let i = 0; i + 1 < ring.pts.length; i++) {
        if (haversineM(ring.pts[i], ring.pts[i + 1]) < 1) { hasDupPair = true; break; }
      }
      if (hasDupPair) {
        msgs.push({ level: "warning", text: `"${label}": duplicate consecutive points (< 1 m apart)`, featureId: f.id, fix: "dedupe-points", fixLabel: "Remove duplicates" });
        break;
      }
    }
    const isArea = f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
    if ((isArea || f.geometry.type === "LineString") && ringSelfIntersects(featureRings(f)[0]?.pts ?? [], isArea)) {
      msgs.push({ level: isArea ? "error" : "warning", text: `"${label}": geometry self-intersects — redraw the crossing part`, featureId: f.id });
    }
    if (f.geometry.type === "LineString") {
      const coords = f.geometry.coordinates as [number, number][];
      if (app.pathLengthM(coords) < 10) {
        msgs.push({ level: "warning", text: `"${label}": suspiciously short segment (< 10 m)`, featureId: f.id, fix: "remove-feature", fixLabel: "Remove segment" });
      }
    }
    if ((f.kind === "place" || f.kind === "building") && svcForValidation) {
      const suggestion = svcForValidation.suggestCategoryFor(f);
      if (suggestion) {
        msgs.push({ level: "warning", text: `"${label}": generic category — suggested: ${app.categoryLabel(suggestion)}`, featureId: f.id, fix: "apply-category", fixLabel: "Apply category" });
      }
    }
    if (f.geometry.type === "Polygon") {
      const rings = f.geometry.coordinates as [number, number][][];
      const ring = rings[0] ?? [];
      if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
        const existing = msgs.find((m) => m.featureId === f.id && m.text.includes("not closed"));
        if (existing) { existing.fix = "close-ring"; existing.fixLabel = "Close ring"; }
      }
    }
  }
  // Overlapping buildings (bounding-box overlap of footprints)
  const buildingBboxes: Array<{ f: StudioFeature; minLng: number; maxLng: number; minLat: number; maxLat: number }> = [];
  for (const f of app.studioFeatures) {
    if (f.kind !== "building" || (f.geometry.type !== "Polygon" && f.geometry.type !== "MultiPolygon")) continue;
    const pts = collectCoords(f.geometry);
    if (pts.length === 0) continue;
    const lngs = pts.map((p) => p[0]), lats = pts.map((p) => p[1]);
    buildingBboxes.push({ f, minLng: Math.min(...lngs), maxLng: Math.max(...lngs), minLat: Math.min(...lats), maxLat: Math.max(...lats) });
  }
  for (let i = 0; i < buildingBboxes.length; i++) {
    for (let j = i + 1; j < buildingBboxes.length; j++) {
      const a = buildingBboxes[i], b = buildingBboxes[j];
      const ox = Math.min(a.maxLng, b.maxLng) - Math.max(a.minLng, b.minLng);
      const oy = Math.min(a.maxLat, b.maxLat) - Math.max(a.minLat, b.minLat);
      if (ox <= 0 || oy <= 0) continue;
      const overlapArea = ox * oy;
      const smaller = Math.min((a.maxLng - a.minLng) * (a.maxLat - a.minLat), (b.maxLng - b.minLng) * (b.maxLat - b.minLat));
      if (smaller > 0 && overlapArea / smaller > 0.1) {
        msgs.push({
          level: "warning",
          text: `Buildings "${a.f.properties.name || a.f.id}" and "${b.f.properties.name || b.f.id}" overlap`,
          featureId: a.f.id, pairId: b.f.id, fix: "select-pair", fixLabel: "Select both",
        });
      }
    }
  }
  // Broken navigation connectivity per the routing graph registry
  if (svcForValidation) {
    for (const f of lineFeatures) {
      const rec = svcForValidation.getRecord(f.id);
      if (rec?.status === "needs-review" && !disconnectedIds.has(f.id)) {
        msgs.push({ level: "warning", text: `"${f.properties.name || f.id}": broken navigation connectivity — ${rec.message ?? "excluded from the routing graph"}`, featureId: f.id });
      }
    }
  }
  /* --- Extended checks: engine validity, holes, complexity, missing
   *     dimensions, model problems, duplicate roads, unjoined crossings --- */
  const hasMsg = (fid: string, frag: string): boolean => msgs.some((m) => m.featureId === fid && m.text.includes(frag));
  for (const f of app.studioFeatures) {
    const label = f.properties.name || f.id;
    const polys = footprintPolygonsOf(f);
    for (const poly of polys) {
      const outer = poly[0] ?? [];
      for (const problem of geoPolygonValidity(outer).problems) {
        if (problem.includes("crosses itself") && hasMsg(f.id, "self-intersects")) continue;
        if (problem.includes("not closed") && hasMsg(f.id, "not closed")) continue;
        if (problem.includes("Duplicate consecutive") && hasMsg(f.id, "duplicate consecutive")) continue;
        if (hasMsg(f.id, problem.slice(0, 18))) continue;
        msgs.push({ level: "error", text: `"${label}": ${problem}`, featureId: f.id });
      }
      for (const hole of poly.slice(1)) {
        if (hole.length >= 3 && !geoPointInRing(hole[0], outer)) {
          msgs.push({ level: "error", text: `"${label}": a hole lies outside the building outline`, featureId: f.id });
        }
      }
      if (outer.length > 250) msgs.push({ level: "warning", text: `"${label}": outline has excessive complexity (${outer.length} points) — simplify it`, featureId: f.id });
    }
    if (f.geometry.type === "LineString") {
      const coords = f.geometry.coordinates as GeoLngLat[];
      if (coords.length > 500) msgs.push({ level: "warning", text: `"${label}": line has excessive complexity (${coords.length} points) — simplify or resample it`, featureId: f.id });
    }
    if (f.kind === "building" && polys.length > 0) {
      const model = buildingModelStore.get(f.id);
      if (!model && (f.properties.levels === null || f.properties.levels === undefined) && (f.properties.height_m === null || f.properties.height_m === undefined)) {
        msgs.push({ level: "warning", text: `"${label}": no height/floors recorded and no 3D model — set dimensions in the inspector or open the 3D editor`, featureId: f.id, fix: "open-model-editor", fixLabel: "Open 3D editor" });
      }
      if (model) {
        for (const problem of validateBuildingModel(model)) {
          msgs.push({ level: "warning", text: `"${label}" 3D model: ${problem}`, featureId: f.id });
        }
      }
    }
  }
  // Duplicate roads (same endpoints, either orientation)
  for (let i = 0; i < lineFeatures.length; i++) {
    for (let j = i + 1; j < lineFeatures.length; j++) {
      const a = lineFeatures[i];
      const b = lineFeatures[j];
      const ca = a.geometry.coordinates as GeoLngLat[];
      const cb = b.geometry.coordinates as GeoLngLat[];
      if (ca.length < 2 || cb.length < 2) continue;
      const sameEnds = haversineM(ca[0], cb[0]) <= 3 && haversineM(ca[ca.length - 1], cb[cb.length - 1]) <= 3;
      const flippedEnds = haversineM(ca[0], cb[cb.length - 1]) <= 3 && haversineM(ca[ca.length - 1], cb[0]) <= 3;
      if (!sameEnds && !flippedEnds) continue;
      msgs.push({ level: "warning", text: `Possible duplicate road: "${a.properties.name || a.id}" and "${b.properties.name || b.id}" share endpoints`, featureId: a.id, pairId: b.id, fix: "select-pair", fixLabel: "Select both" });
    }
  }
  // Crossings without a shared junction node
  const lineBbox = (f: StudioFeature): { minLng: number; minLat: number; maxLng: number; maxLat: number } => {
    const pts = f.geometry.coordinates as GeoLngLat[];
    return {
      minLng: Math.min(...pts.map((p) => p[0])), maxLng: Math.max(...pts.map((p) => p[0])),
      minLat: Math.min(...pts.map((p) => p[1])), maxLat: Math.max(...pts.map((p) => p[1])),
    };
  };
  const bboxes = new Map(lineFeatures.map((f) => [f.id, lineBbox(f)]));
  for (let i = 0; i < lineFeatures.length; i++) {
    for (let j = i + 1; j < lineFeatures.length; j++) {
      const a = lineFeatures[i];
      const b = lineFeatures[j];
      const ba = bboxes.get(a.id)!;
      const bb = bboxes.get(b.id)!;
      if (ba.maxLng < bb.minLng || bb.maxLng < ba.minLng || ba.maxLat < bb.minLat || bb.maxLat < ba.minLat) continue;
      const ca = a.geometry.coordinates as GeoLngLat[];
      const cb = b.geometry.coordinates as GeoLngLat[];
      let hit: GeoLngLat | null = null;
      outer: for (let si = 1; si < ca.length && !hit; si++) {
        for (let sj = 1; sj < cb.length; sj++) {
          hit = geoSegmentIntersection(ca[si - 1], ca[si], cb[sj - 1], cb[sj]);
          if (hit) break outer;
        }
      }
      if (!hit) continue;
      msgs.push({ level: "warning", text: `"${a.properties.name || a.id}" crosses "${b.properties.name || b.id}" without a junction node`, featureId: a.id, pairId: b.id, fix: "split-junction", fixLabel: "Split both at junction", fixPoint: hit });
    }
  }
  return msgs;
}

function renderValidation(msgs?: StudioValidationMsg[]): void {
  const host = studioEl.querySelector<HTMLElement>("#studioValidation");
  if (!host) return;
  const list = msgs ?? cachedStudioValidation ?? validateStudioFeatures();
  cachedStudioValidation = list;
  syncStudioIssueBadge(list);
  const errs = list.filter((m) => m.level === "error").length;
  const checkedAt = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const summary = studioEl.querySelector<HTMLElement>("#studioValidationSummary");
  if (summary) {
    summary.textContent = list.length === 0
      ? `Checked ${app.studioFeatures.length} features at ${checkedAt} — no issues. Connectivity is checked against other edited roads/paths (load OSM roads for network context).`
      : `${list.length} issue${list.length === 1 ? "" : "s"} (${errs} error${errs === 1 ? "" : "s"}, ${list.length - errs} warning${list.length - errs === 1 ? "" : "s"}) · ${app.studioFeatures.length} features checked at ${checkedAt}. Errors first; click an issue to fly to its feature.`;
  }
  /* Errors first so what blocks publishing is never buried under warnings. */
  const sorted = [...list].sort((a, b) => (a.level === "error" ? 0 : 1) - (b.level === "error" ? 0 : 1));
  host.replaceChildren();
  if (sorted.length === 0) {
    host.innerHTML = `<div class="studio__hint studio__ok">No issues found. Geometry, attributes and connectivity look publishable. Checked at ${checkedAt}.</div>`;
    return;
  }
  for (const m of sorted) {
    const row = document.createElement("div");
    row.className = `validation-row validation-row--${m.level}`;
    const main = document.createElement("button");
    main.type = "button";
    main.className = "validation-row__main";
    main.textContent = `${m.level === "error" ? "✕" : "⚠"} ${m.text}`;
    main.addEventListener("click", () => {
      if (m.fix === "select-pair" && m.featureId && m.pairId) {
        applyStudioSelection(m.featureId, true);
        applyStudioSelection(m.pairId, false, true);
      } else if (m.featureId) {
        selectStudioFeature(m.featureId, true);
      }
    });
    row.appendChild(main);
    if (m.fix) {
      const fixBtn = document.createElement("button");
      fixBtn.type = "button";
      fixBtn.className = "button button--secondary button--small validation-row__fix";
      fixBtn.textContent = m.fixLabel ?? "Fix";
      fixBtn.addEventListener("click", () => runValidationFix(m));
      row.appendChild(fixBtn);
    }
    host.appendChild(row);
  }
}

function runStudioValidationChecks(): StudioValidationMsg[] {
  const msgs = validateStudioFeatures();
  renderValidation(msgs);
  updateStudioChangeCounts(msgs);
  return msgs;
}

/* Validation has no separate header button any more: it runs automatically
 * when the ⚠ rail panel opens, after every edit (badge/panel stay in sync),
 * inside Save changes, and on demand via this panel button. */
studioEl.querySelector<HTMLButtonElement>("#studioValidationRerunBtn")?.addEventListener("click", () => {
  const msgs = runStudioValidationChecks();
  const errs = msgs.filter((m) => m.level === "error").length;
  app.toast(msgs.length === 0 ? "Validation passed — no issues." : errs ? `${errs} validation error(s), ${msgs.length - errs} warning(s) — see the list.` : `Validation: ${msgs.length} warning(s) — see the list.`);
});
function studioFeatureToPlace(f: StudioFeature): Place {
  const c = geometryCentroid(f.geometry);
  const p = f.properties;
  const existingPlace = app.places.find((x) => x.properties.id === f.id);
  return {
    type: "Feature",
    properties: {
      id: f.id,
      common_name: p.name || f.id,
      osm_name: p.name || "",
      aliases: p.aliases ?? [],
      category: p.category ?? (f.kind === "building" ? "facility" : "other"),
      levels: f.kind === "building" ? (p.levels ?? null) : null,
      status: p.verification.toUpperCase(),
      needs_review: p.verification === "provisional",
      review_note: p.description ?? null,
      description: p.description ?? null,
      photograph: p.photograph ?? existingPlace?.properties.photograph ?? null,
      photos: Array.isArray(p.photos) ? (p.photos as string[]) : existingPlace?.properties.photos,
      searchable: p.verification !== "rejected",
      centroid_lng: c[0],
      centroid_lat: c[1],
      height_est_m: f.kind === "building" ? (getGeoSyncService()?.effectiveHeight(f).heightM ?? (typeof p.height_m === "number" ? p.height_m : null)) : null,
      height_source: f.kind === "building" ? (getGeoSyncService()?.effectiveHeight(f).source ?? undefined) : undefined,
      has_model: f.kind === "building" ? buildingModelStore.has(f.id) : false,
      sources: ["Map Studio"],
      updated_at: f.updated_at,
    },
    geometry: f.geometry as Place["geometry"],
  };
}

/* --- authoritative-store upserts (shared by legacy merge + geo-sync adapters) --- */
function upsertPlaceFromStudio(f: StudioFeature): void {
  const pl = studioFeatureToPlace(f);
  const idx = app.places.findIndex((x) => x.properties.id === f.id);
  if (idx >= 0) app.places[idx] = pl; else app.places.push(pl);
}

function upsertSurveyPathFromStudio(f: StudioFeature): boolean {
  const coords = (f.geometry.coordinates as [number, number][] | undefined) ?? [];
  if (coords.length < 2) return false;
  const existing = app.surveyPaths.find((x) => x.id === f.id);
  const rec: SurveyPath = {
    id: f.id,
    name: f.properties.name || f.id,
    notes: f.properties.description ?? "",
    status: f.properties.verification,
    points: coords,
    collected_at: existing?.collected_at ?? f.updated_at,
    updated_at: f.updated_at,
  };
  if (existing) app.surveyPaths[app.surveyPaths.indexOf(existing)] = rec; else app.surveyPaths.push(rec);
  return true;
}

function removePlaceById(id: string): boolean {
  const idx = app.places.findIndex((x) => x.properties.id === id);
  if (idx < 0) return false;
  app.places.splice(idx, 1);
  return true;
}

function removeSurveyPathById(id: string): boolean {
  const idx = app.surveyPaths.findIndex((x) => x.id === id);
  if (idx < 0) return false;
  app.surveyPaths.splice(idx, 1);
  return true;
}

export function refreshPlacesSource(): void {
  const src = app.map.getSource("places") as maplibregl.GeoJSONSource | undefined;
  /* Device-local pin removals (BuildingOverride.hidden) drop the place from
     the map layers on this device only; the record stays in app.places so
     search/directions still find it and the pin can be restored. */
  const visible = app.places.filter((p) => !app.getBuildingOverride?.(p.properties.id)?.hidden);
  src?.setData({ type: "FeatureCollection", features: visible } as maplibregl.GeoJSONSourceSpecification["data"]);
}

function refreshSearchSurfaces(): void {
  app.buildChipCategories();
  app.renderChips();
  app.refreshPlaceDatalists();
  app.renderQuickAccess();
  if (app.input.value.trim()) app.filterSearch(app.input.value);
}

function refreshPathsSurfaces(): void {
  app.saveSurveyPaths();
  app.refreshSurveyPathLayer();
}

function anchorPointsFromPlaces(): [number, number][] {
  return [...app.places, ...app.surveyAsPlaces()].map((p) => [p.properties.centroid_lng, p.properties.centroid_lat] as [number, number]);
}

export function mergeStudioIntoMain(features: StudioFeature[]): { placesChanged: number; pathsChanged: number } {
  let placesChanged = 0;
  let pathsChanged = 0;
  for (const f of features) {
    if (f.kind === "place" || f.kind === "building") {
      upsertPlaceFromStudio(f);
      placesChanged++;
    } else if (upsertSurveyPathFromStudio(f)) {
      pathsChanged++;
    }
  }
  if (placesChanged > 0) {
    refreshPlacesSource();
    refreshSearchSurfaces();
    // Regenerate derived/authored 3D models for merged footprints/heights
    // so backend publishes (other sessions) update the 3D view immediately,
    // not only after the next Studio interaction.
    void syncBuildingModels(true);
  }
  if (pathsChanged > 0) refreshPathsSurfaces();
  // Automatic registration: rebuilt from the authoritative published set on
  // every load/merge, so routing-graph membership and sync statuses survive
  // restarts with no manual registration anywhere.
  try { registerFeaturesWithGeoSync(features); } catch { /* geo-sync module is optional */ }
  app.updateCounts();
  app.applyPlaceDetailsEnrichment();
  document.dispatchEvent(new CustomEvent("unilorin:studio-published", { detail: { placesChanged, pathsChanged } }));
  return { placesChanged, pathsChanged };
}

/* ========================================================================
   GEO-SYNC INTEGRATION — automatic registration & synchronization.
   The geo-sync module (auto-discovered, see modules/geo-sync) owns the
   taxonomy, routing graph and sync registry; this block registers the
   host system adapters and runs the publish pipeline:
   edit → draft autosave → validate → publish → authoritative snapshot →
   per-feature jobs (map layers, search index, 3D, routing graph, backend)
   with per-feature status, retry and a synchronization log. No feature
   ever needs manual registration in main.ts or anywhere else.
   ======================================================================== */
const GEO_SYNC_KEY = "unilorin-geo-sync-v1";

let geoSyncAdaptersRegistered = false;

let publishedSnapshotCache: StudioFeature[] | null = null;

function getGeoSyncService(): GeographicSyncRegistry | undefined {
  const reg = (window as Window & { __UNILORIN_MODULES__?: { services: { get<T>(name: string): T | undefined } } }).__UNILORIN_MODULES__;
  return reg?.services.get<GeographicSyncRegistry>("geographic-sync");
}

export function loadPublishedSnapshot(): StudioFeature[] {
  if (publishedSnapshotCache) return publishedSnapshotCache;
  try {
    const raw = localStorage.getItem(STUDIO_PUBLISHED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    publishedSnapshotCache = Array.isArray(parsed)
      ? (parsed as StudioFeature[]).filter((f) => f && typeof f.id === "string" && typeof f.kind === "string" && !!f.geometry)
      : [];
  } catch { publishedSnapshotCache = []; }
  return publishedSnapshotCache;
}

function storePublishedSnapshot(features: StudioFeature[]): void {
  publishedSnapshotCache = features;
  try { localStorage.setItem(STUDIO_PUBLISHED_KEY, JSON.stringify(features)); } catch { /* storage full — in-memory snapshot still authoritative this session */ }
}

function publishedIdSet(): Set<string> {
  return new Set(loadPublishedSnapshot().map((f) => f.id));
}

function persistGeoSync(svc?: GeographicSyncRegistry): void {
  const s = svc ?? getGeoSyncService();
  if (!s) return;
  try { localStorage.setItem(GEO_SYNC_KEY, JSON.stringify(s.snapshot())); } catch { /* optional */ }
}

function studioFeatureToServer(f: StudioFeature): unknown {
  return { id: f.id, kind: f.kind, geometry: f.geometry, properties: f.properties, source: f.source, osmWayId: f.osmWayId };
}

function ensureGeoSyncSystems(): GeographicSyncRegistry | undefined {
  const svc = getGeoSyncService();
  if (!svc) return undefined;
  if (geoSyncAdaptersRegistered) return svc;
  geoSyncAdaptersRegistered = true;
  try {
    const raw = localStorage.getItem(GEO_SYNC_KEY);
    if (raw) svc.restore(JSON.parse(raw) as Parameters<GeographicSyncRegistry["restore"]>[0]);
  
} catch { /* fresh sync state */ }
  const adapters: GeoSystemAdapter[] = [
    {
      id: "authoritative-store",
      label: "Authoritative dataset",
      appliesTo: () => true,
      sync: async (f) => ({
        ok: loadPublishedSnapshot().some((x) => x.id === f.id),
        message: "In the authoritative published snapshot (stable ID, upsert-only)",
      }),
      remove: async () => ({ ok: true, message: "Removed from the authoritative snapshot" }),
    },
    {
      id: "map-layers",
      label: "Map layers",
      appliesTo: () => true,
      sync: async (f) => {
        const sf = f as StudioFeature;
        if (sf.kind === "place" || sf.kind === "building") {
          upsertPlaceFromStudio(sf);
          refreshPlacesSource();
          return { ok: true, message: "On the main map (places layer)" };
        }
        if (!upsertSurveyPathFromStudio(sf)) return { ok: false, message: "Line needs at least 2 points" };
        refreshPathsSurfaces();
        return { ok: true, message: "On the main map (paths layer)" };
      },
      remove: async (f) => {
        if (f.kind === "place" || f.kind === "building") { removePlaceById(f.id); refreshPlacesSource(); }
        else { removeSurveyPathById(f.id); refreshPathsSurfaces(); }
        return { ok: true, message: "Removed from map layers" };
      },
    },
    {
      id: "search-index",
      label: "Search index",
      appliesTo: (_f, c) => c.searchable,
      sync: async (f) => {
        const pl = app.places.find((x) => x.properties.id === f.id);
        if (!pl) throw new Error("Feature is missing from the places dataset that feeds search");
        if (!pl.properties.common_name || !Number.isFinite(pl.properties.centroid_lng) || !Number.isFinite(pl.properties.centroid_lat)) {
          throw new Error("Feature lacks the name/location needed for search indexing");
        }
        refreshSearchSurfaces();
        return { ok: true, message: "Findable via global search (name, aliases, category, location)" };
      },
      remove: async () => { refreshSearchSurfaces(); return { ok: true, message: "Removed from the search index" }; },
    },
    {
      id: "buildings-3d",
      label: "3D rendering",
      appliesTo: (f) => f.kind === "building",
      sync: async (f) => {
        const pl = app.places.find((x) => x.properties.id === f.id);
        if (!pl) return { ok: true, skipped: true, message: "No place record yet — will extrude from the places layer" };
        const eff = svc.effectiveHeight(f);
        pl.properties.height_est_m = eff.heightM;
        pl.properties.height_source = eff.source;
        refreshPlacesSource();
        return { ok: true, message: `3D extrusion height ${eff.heightM} m (${eff.source})` };
      },
      remove: async () => ({ ok: true, skipped: true, message: "3D follows the places layer" }),
    },
    {
      id: "routing-graph",
      label: "Routing graph",
      appliesTo: (f) => f.kind === "road" || f.kind === "path",
      sync: async (f, ctx) => {
        const seg = svc.segmentFromFeature(f);
        if (!seg) return { ok: false, message: "Segment geometry is not a valid line" };
        svc.routingGraph.upsertSegment(seg);
        const rep = svc.routingGraph.reportFor(f.id);
        if (rep.routableFoot || rep.routableCar) {
          ctx.registry.markRouterRebuildNeeded();
          return { ok: true, message: `Routable in the validated graph (component of ${rep.componentSize} segment(s)); OSRM rebuild pack needed for live routing` };
        }
        return { ok: true, needsReview: true, message: "Excluded from the routing graph — disconnected (needs an endpoint within 20 m of another segment or 25 m of a place)" };
      },
      remove: async (f, ctx) => {
        const rep = svc.routingGraph.reportFor(f.id);
        svc.routingGraph.removeSegment(f.id);
        if (rep.routableFoot || rep.routableCar) ctx.registry.markRouterRebuildNeeded();
        return { ok: true, message: "Removed from the routing graph" };
      },
    },
    {
      id: "backend",
      label: "Backend API",
      appliesTo: () => true,
      sync: async (f) => {
        if (!app.STUDIO_API_URL) return { ok: true, skipped: true, message: "Backend not configured (local mode)" };
        if (!app.serverUser) return { ok: true, skipped: true, message: "Sign-in required for backend sync" };
        const res = await app.studioApiFetch("/api/studio/features/bulk", { method: "POST", body: JSON.stringify({ features: [studioFeatureToServer(f as StudioFeature)] }) });
        if (!res.ok) throw new Error(`Backend sync failed (HTTP ${res.status})`);
        return { ok: true, message: "Synced to the backend database" };
      },
      remove: async (f) => {
        if (!app.STUDIO_API_URL) return { ok: true, skipped: true, message: "Backend not configured (local mode)" };
        if (!app.serverUser) return { ok: true, skipped: true, message: "Sign-in required for backend sync" };
        const res = await app.studioApiFetch(`/api/studio/features/${encodeURIComponent(f.id)}`, { method: "DELETE" });
        if (!res.ok && res.status !== 404) throw new Error(`Backend delete failed (HTTP ${res.status})`);
        return { ok: true, message: "Deleted from the backend database" };
      },
    },
  ];
  for (const adapter of adapters) {
    try { svc.registerSystem(adapter); } catch (err) { console.warn("geo-sync adapter registration failed:", err); }
  }
  svc.subscribe(() => { persistGeoSync(svc); renderStudioSyncPanel(); });
  renderStudioSyncPanel();
  return svc;
}

function registerFeaturesWithGeoSync(features: StudioFeature[]): void {
  const svc = ensureGeoSyncSystems();
  if (!svc) return;
  svc.routingGraph.setAnchors([
    ...anchorPointsFromPlaces(),
    ...features.filter((f) => f.kind === "place" || f.kind === "building").map((f) => geometryCentroid(f.geometry)),
  ]);
  for (const f of features) {
    const seg = svc.segmentFromFeature(f);
    if (seg) svc.routingGraph.upsertSegment(seg);
  }
  for (const f of features) {
    const isLine = f.kind === "road" || f.kind === "path";
    const rep = isLine ? svc.routingGraph.reportFor(f.id) : null;
    svc.registerExisting(f, { needsReview: isLine && !!rep && !rep.routableFoot && !rep.routableCar });
  }
  persistGeoSync(svc);
}

function geoAnchorsForPublish(): [number, number][] {
  return [
    ...anchorPointsFromPlaces(),
    ...app.studioFeatures.filter((f) => f.kind === "place" || f.kind === "building").map((f) => geometryCentroid(f.geometry)),
  ];
}

async function runStudioPublishPipeline(): Promise<void> {
  const svc = ensureGeoSyncSystems();
  if (!svc) {
    // Module unavailable: legacy merge keeps the app fully functional.
    storePublishedSnapshot(app.studioFeatures);
    const res = mergeStudioIntoMain(app.studioFeatures);
    app.toast(`Published locally. ${res.placesChanged} place(s)/building(s) and ${res.pathsChanged} road(s)/path(s) synced (geo-sync module unavailable).`);
    return;
  }
  const msgs = validateStudioFeatures();
  const schemaErrors = new Map<string, string[]>();
  for (const f of app.studioFeatures) {
    const r = svc.validateSchema(f);
    if (r.errors.length > 0) schemaErrors.set(f.id, r.errors);
  }
  const errors = msgs.filter((m) => m.level === "error");
  if (errors.length > 0 || schemaErrors.size > 0) {
    for (const [fid, errs] of schemaErrors) {
      const f = app.studioFeatures.find((x) => x.id === fid);
      if (f) svc.markStatus(f, "failed", `Validation: ${errs.join("; ")}`);
    }
    for (const m of errors) {
      if (m.featureId && !schemaErrors.has(m.featureId)) {
        const f = app.studioFeatures.find((x) => x.id === m.featureId);
        if (f) svc.markStatus(f, "failed", `Validation: ${m.text}`);
      }
    }
    persistGeoSync(svc);
    renderStudioSyncPanel();
    renderFeatureList();
    renderValidation(msgs);
    setStudioPanel("validation");
    app.toast(`${errors.length + schemaErrors.size} validation problem(s) — nothing was published. Fix them in the Validation panel and try Save changes again.`);
    return;
  }
  pushStudioVersion("Before publish");
  const prev = loadPublishedSnapshot();
  const prevById = new Map(prev.map((f) => [f.id, f]));
  const curById = new Map(app.studioFeatures.map((f) => [f.id, f]));
  const removed = prev.filter((f) => !curById.has(f.id));
  const changed = app.studioFeatures.filter((f) => {
    const p = prevById.get(f.id);
    return !p || svc.contentHash(p) !== svc.contentHash(f);
  });
  // Authoritative snapshot first — upsert-by-stable-ID, so re-publishing or
  // retrying can never duplicate a record.
  storePublishedSnapshot(app.studioFeatures);
  svc.beginValidation(app.studioFeatures);
  svc.routingGraph.setAnchors(geoAnchorsForPublish());
  for (const f of removed) await svc.removeFeature(f);
  let synced = 0;
  let needsReview = 0;
  let failed = 0;
  for (const f of changed) {
    const rec = await svc.syncFeature(f);
    if (rec.status === "synchronized") synced++;
    else if (rec.status === "needs-review") needsReview++;
    else failed++;
  }
  refreshPlacesSource();
  refreshSearchSurfaces();
  refreshPathsSurfaces();
  const saveMeta = pendingSaveMeta;
  pendingSaveMeta = { comment: "", source: "" };
  pushStudioVersion(saveMeta.comment ? `Published: ${saveMeta.comment}` : "Published");
  studioAudit("publish", `${synced} synchronized, ${needsReview} needs review, ${failed} failed, ${removed.length} removed, ${app.studioFeatures.length - changed.length} unchanged${saveMeta.comment ? ` · comment: ${saveMeta.comment}` : ""}${saveMeta.source ? ` · source: ${saveMeta.source}` : ""}`);
  document.dispatchEvent(new CustomEvent("unilorin:studio-published", {
    detail: { placesChanged: changed.filter((f) => f.kind === "place" || f.kind === "building").length, pathsChanged: changed.filter((f) => f.kind === "road" || f.kind === "path").length },
  }));
  if (app.API_URL && app.serverUser && changed.some((f) => svc.getRecord(f.id)?.systems.some((s) => s.system === "backend" && s.ok && !s.skipped))) {
    const pub = await app.studioApiFetch("/api/studio/publish", { method: "POST", body: JSON.stringify({ label: "Published from Studio" }) }).catch(() => null);
    if (!pub?.ok) svc.addLog("warn", "Backend publish snapshot failed — per-feature backend sync already ran; retry from the Synchronization panel.");
  }
  persistGeoSync(svc);
  renderStudioVersions();
  renderStudioSyncPanel();
  renderFeatureList();
  setStudioPanel("sync");
  updateStudioChangeCounts();
  const rebuildNote = svc.routerRebuildNeeded ? " Router rebuild pack needed before live OSRM routing uses new roads/paths." : "";
  app.toast(`Publish complete: ${synced} synchronized${needsReview ? `, ${needsReview} needs review` : ""}${failed ? `, ${failed} FAILED (see Synchronization panel)` : ""}${removed.length ? `, ${removed.length} removed` : ""}.${rebuildNote}`);
}

async function retryFailedStudioSyncs(): Promise<void> {
  const svc = ensureGeoSyncSystems();
  if (!svc) return;
  const targets = app.studioFeatures.filter((f) => {
    const r = svc.getRecord(f.id);
    return r && (r.status === "failed" || r.status === "needs-review");
  });
  if (targets.length === 0) { app.toast("Nothing is marked failed or needs-review."); return; }
  svc.routingGraph.setAnchors(geoAnchorsForPublish());
  let ok = 0;
  let still = 0;
  for (const f of targets) {
    const rec = await svc.retryFeature(f);
    if (rec.status === "synchronized") ok++;
    else still++;
  }
  refreshPlacesSource();
  refreshSearchSurfaces();
  refreshPathsSurfaces();
  persistGeoSync(svc);
  renderStudioSyncPanel();
  renderFeatureList();
  app.toast(`Retry complete: ${ok} synchronized, ${still} still need attention (see the Synchronization panel).`);
}

function renderStudioSyncPanel(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioSync");
  if (!host) return;
  const svc = getGeoSyncService();
  const summaryEl = host.querySelector<HTMLElement>("#studioSyncSummary");
  const logEl = host.querySelector<HTMLElement>("#studioSyncLog");
  const retryBtn = host.querySelector<HTMLButtonElement>("#studioSyncRetryBtn");
  const packBtn = host.querySelector<HTMLButtonElement>("#studioSyncPackBtn");
  if (!svc) {
    if (summaryEl) summaryEl.textContent = "Geo-sync module unavailable — publishing uses the legacy local merge.";
    return;
  }
  const sum = svc.summary();
  const syncBadge = host.querySelector<HTMLElement>("#studioSyncBadge") ?? studioEl.querySelector<HTMLElement>("#studioSyncBadge");
  const syncBtn = studioEl.querySelector<HTMLButtonElement>('.studio-rail__btn[data-panel="sync"]');
  const syncProblems = sum.failedIds.length + sum.needsReviewIds.length;
  if (syncBadge) { syncBadge.hidden = syncProblems === 0; syncBadge.textContent = String(syncProblems); }
  if (syncBtn) {
    const label = syncProblems === 0 ? "Synchronization status: all synced — open panel" : `Synchronization: ${sum.failedIds.length} failed, ${sum.needsReviewIds.length} needs review — open panel`;
    syncBtn.title = label;
    syncBtn.setAttribute("aria-label", label);
  }
  if (summaryEl) {
    summaryEl.textContent = `${loadPublishedSnapshot().length} published · ${sum.byStatus.synchronized} synchronized · ${sum.byStatus["needs-review"]} needs review · ${sum.byStatus.failed} failed · routing graph: ${sum.routing.routableFoot} routable foot segment(s) of ${sum.routing.segments} registered${sum.routerRebuildNeeded ? " · OSRM rebuild needed" : ""}`;
  }
  if (retryBtn) retryBtn.disabled = sum.failedIds.length === 0 && sum.needsReviewIds.length === 0;
  if (packBtn) packBtn.hidden = !sum.routerRebuildNeeded;
  if (logEl) {
    logEl.replaceChildren();
    for (const entry of svc.log.slice(-8).reverse()) {
      logEl.appendChild(app.mk("div", `studio-sync__row studio-sync__row--${entry.level}`, entry.text));
    }
  }
}

studioEl.querySelector<HTMLButtonElement>("#studioSyncRetryBtn")?.addEventListener("click", () => { void retryFailedStudioSyncs(); });

studioEl.querySelector<HTMLButtonElement>("#studioSyncPackBtn")?.addEventListener("click", async () => {
  await exportRouterRebuildPack();
  const svc = getGeoSyncService();
  svc?.clearRouterRebuildNeeded();
  persistGeoSync(svc);
  renderStudioSyncPanel();
});



/* The one save path, iD-style: edit (draft autosaves itself) → Save changes
 * (one compact dialog: change counts, optional comment/source, validation
 * problems only if fixable) → saved to UNILORIN Maps. No separate Validate
 * step, no Save-vs-Publish choice, no stacked modals. Backend validation in
 * the pipeline still runs; the dialog only surfaces what needs fixing. */
let pendingSaveMeta: { comment: string; source: string } = { comment: "", source: "" };

function publishStudio(): void {
  if (app.studioRole === "viewer") { app.toast("Viewer role cannot save. Switch to Editor/Reviewer/Administrator."); return; }
  const msgs = runStudioValidationChecks();
  const errors = msgs.filter((m) => m.level === "error");
  const warnings = msgs.filter((m) => m.level === "warning");
  const diff = computeChangesetDiff();
  const changeCount = diff.addedNames.length + diff.updatedNames.length + diff.removedNames.length;
  if (!app.appSettings.studioPublishConfirm) {
    if (errors.length > 0) { setStudioPanel("validation"); app.toast(`${errors.length} error(s) — fix them first; nothing was saved.`); return; }
    void runStudioPublishPipeline();
    return;
  }
  const fmtNames = (names: string[]): string => (names.length ? `: ${names.slice(0, 4).join(", ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}` : "");
  const body = document.createElement("div");
  body.className = "save-dialog";
  const summary = document.createElement("div");
  summary.appendChild(app.mk("div", "save-dialog__summary", changeCount === 0
    ? "No unpublished changes — your draft already matches the live map."
    : `${diff.addedNames.length} added · ${diff.updatedNames.length} modified · ${diff.removedNames.length} deleted`));
  summary.appendChild(app.mk("div", "save-dialog__detail", `Changes vs the published dataset: +${diff.addedNames.length} new${fmtNames(diff.addedNames)}, ~${diff.updatedNames.length} updated${fmtNames(diff.updatedNames)}, −${diff.removedNames.length} removed${fmtNames(diff.removedNames)}.`));
  body.appendChild(summary);
  if (errors.length > 0) {
    const errBox = app.mk("div", "save-dialog__errors");
    errBox.appendChild(app.mk("div", "save-dialog__errors-title", `${errors.length} error(s) must be fixed before saving:`));
    for (const m of errors.slice(0, 5)) errBox.appendChild(app.mk("div", "save-dialog__error", `• ${m.text}`));
    if (errors.length > 5) errBox.appendChild(app.mk("div", "save-dialog__error", `• …and ${errors.length - 5} more in the Validation panel`));
    body.appendChild(errBox);
  } else if (warnings.length > 0) {
    body.appendChild(app.mk("div", "save-dialog__warnings", `✓ No errors · ${warnings.length} warning(s) — disconnected segments save to the map but stay out of routing until connected (⚠ in the status bar lists them).`));
  }
  const commentIn = app.mk("input", "form-field") as HTMLInputElement;
  commentIn.type = "text";
  commentIn.placeholder = "What did you change? (optional — stored with this version)";
  commentIn.setAttribute("aria-label", "Save comment");
  const sourceIn = app.mk("input", "form-field") as HTMLInputElement;
  sourceIn.type = "text";
  sourceIn.placeholder = "e.g. Campus survey, physical visit (optional)";
  sourceIn.setAttribute("aria-label", "Save source");
  body.append(
    inspectorField("Comment", commentIn),
    inspectorField("Source", sourceIn),
    app.mk("div", "studio__hint", "Saving updates the live map, search and routing for the changed features only. A rollback snapshot is saved first (History panel). Your draft is autosaved either way."),
  );
  if (errors.length > 0) {
    app.showModal({
      title: "Save changes",
      icon: "warn",
      body: "",
      bodyEl: body,
      actions: [{ label: "Fix errors", kind: "primary", onClick: () => setStudioPanel("validation") }],
    });
    return;
  }
  if (changeCount === 0) {
    app.showModal({
      title: "Save changes",
      body: "",
      bodyEl: body,
      actions: [{ label: "Done", kind: "primary" }],
    });
    return;
  }
  app.showModal({
    title: "Save changes",
    body: "",
    bodyEl: body,
    actions: [{ label: "Save changes", kind: "primary", onClick: () => {
      pendingSaveMeta = { comment: commentIn.value.trim(), source: sourceIn.value.trim() };
      void runStudioPublishPipeline();
    } }],
  });
}

studioPublishBtn?.addEventListener("click", publishStudio);

export function downloadTextFile(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportStudioGeoJSON(): void {
  const fc = {
    type: "FeatureCollection",
    name: "unilorin_studio",
    features: app.studioFeatures.map((f) => ({
      type: "Feature",
      id: f.id,
      properties: { ...f.properties, kind: f.kind, source: f.source, osm_way_id: f.osmWayId ?? null, updated_at: f.updated_at },
      geometry: f.geometry,
    })),
  };
  downloadTextFile(`unilorin_studio_${new Date().toISOString().slice(0, 10)}.geojson`, JSON.stringify(fc, null, 1), "application/geo+json");
  studioAudit("export", `${app.studioFeatures.length} features`);
  app.toast(`Exported ${app.studioFeatures.length} features as GeoJSON.`);
}

studioEl.querySelector<HTMLButtonElement>("#studioExportBtn")?.addEventListener("click", exportStudioGeoJSON);

const studioImportInput = studioEl.querySelector<HTMLInputElement>("#studioImportInput");

studioEl.querySelector<HTMLButtonElement>("#studioImportBtn")?.addEventListener("click", () => studioImportInput?.click());

studioImportInput?.addEventListener("change", async () => {
  const file = studioImportInput.files?.[0];
  studioImportInput.value = "";
  if (!file || denyIfViewer()) return;
  try {
    const data: unknown = JSON.parse(await file.text());
    const feats = (data as { features?: unknown[] }).features;
    if (!Array.isArray(feats)) throw new Error("Expected a GeoJSON FeatureCollection.");
    pushUndoSnapshot("Import GeoJSON");
    let added = 0;
    let skipped = 0;
    for (const raw of feats) {
      if (typeof raw !== "object" || raw === null) { skipped++; continue; }
      const fe = raw as { id?: unknown; properties?: Record<string, unknown>; geometry?: { type?: string; coordinates?: unknown } };
      if (!fe.geometry?.type || fe.geometry.coordinates === undefined) { skipped++; continue; }
      const props = fe.properties ?? {};
      const kindRaw = typeof props.kind === "string" ? props.kind : "";
      const kind: StudioKind = kindRaw === "road" || kindRaw === "path" || kindRaw === "building" || kindRaw === "place"
        ? kindRaw
        : fe.geometry.type === "Polygon" || fe.geometry.type === "MultiPolygon" ? "building"
        : fe.geometry.type === "LineString" ? "path" : "place";
      const fid = typeof fe.id === "string" && fe.id ? fe.id : typeof props.id === "string" && props.id ? props.id : newStudioId(kind);
      if (app.studioFeatures.some((x) => x.id === fid)) { skipped++; continue; }
      app.studioFeatures.push({
        id: fid,
        kind,
        geometry: fe.geometry as StudioFeature["geometry"],
        properties: {
          name: typeof props.name === "string" ? props.name : typeof props.common_name === "string" ? props.common_name : "",
          category: typeof props.category === "string" ? props.category : undefined,
          description: typeof props.description === "string" ? props.description : typeof props.notes === "string" ? props.notes : undefined,
          photograph: typeof props.photograph === "string" ? props.photograph : undefined,
          verification: app.validSurveyStatus(props.verification ?? props.verification_status ?? props.status),
        },
        source: "import",
        updated_at: new Date().toISOString(),
      });
      added++;
    }
    commitStudioChange();
    studioAudit("import", `${added} added, ${skipped} skipped`);
    app.toast(`Imported ${added} features; skipped ${skipped} duplicates/invalid.`);
  } catch (err) {
    app.toast(err instanceof Error ? `Import failed: ${err.message}` : "Import failed: could not read that file.");
  }
});
async function loadOsmRoadsIntoStudio(): Promise<void> {
  if (denyIfViewer()) return;
  app.toast("Fetching OSM roads for the campus bbox…");
  try {
    const res = await fetch(`${app.OSM_API_URL}/api/0.6/map?bbox=${app.OSM_BBOX}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = new DOMParser().parseFromString(await res.text(), "text/xml");
    if (doc.querySelector("parsererror")) throw new Error("Unreadable OSM data.");
    const nodeCoords = new Map<string, [number, number]>();
    for (const node of Array.from(doc.getElementsByTagName("node"))) {
      const lat = Number(node.getAttribute("lat")), lon = Number(node.getAttribute("lon"));
      if (Number.isFinite(lat) && Number.isFinite(lon) && node.getAttribute("id")) nodeCoords.set(node.getAttribute("id")!, [lon, lat]);
    }
    pushUndoSnapshot("Load OSM roads");
    let added = 0;
    for (const way of Array.from(doc.getElementsByTagName("way"))) {
      const tags: Record<string, string> = {};
      for (const tag of Array.from(way.getElementsByTagName("tag"))) {
        const k = tag.getAttribute("k"), v = tag.getAttribute("v");
        if (k && v !== null) tags[k] = v;
      }
      if (!tags.highway) continue;
      const refs = Array.from(way.getElementsByTagName("nd")).map((nd) => nd.getAttribute("ref") ?? "").filter(Boolean);
      const pts = refs.map((r) => nodeCoords.get(r)).filter((c): c is [number, number] => Boolean(c));
      if (pts.length < 2) continue;
      const osmId = Number(way.getAttribute("id"));
      if (app.studioFeatures.some((f) => f.osmWayId === osmId)) continue;
      const isPath = ["footway", "path", "pedestrian", "steps", "corridor", "crossing", "cycleway"].includes(tags.highway);
      app.studioFeatures.push({
        id: `osm-way-${osmId}`,
        kind: isPath ? "path" : "road",
        geometry: { type: "LineString", coordinates: pts },
        properties: {
          name: tags.name ?? "",
          road_type: tags.highway,
          surface: tags.surface,
          oneway: tags.oneway,
          pedestrian: tags.foot,
          vehicle: tags.motor_vehicle,
          verification: "submitted",
        },
        source: "OpenStreetMap",
        osmWayId: osmId,
        updated_at: way.getAttribute("timestamp") ?? new Date().toISOString(),
      });
      added++;
    }
    commitStudioChange();
    studioAudit("import-osm-roads", `${added} ways`);
    app.toast(`Loaded ${added} OSM roads/paths for editing.`);
  } catch {
    app.toast("Could not load OSM roads. Check your connection and try again.");
  }
}

studioEl.querySelector<HTMLButtonElement>("#studioLoadOsmRoadsBtn")?.addEventListener("click", () => void loadOsmRoadsIntoStudio());

async function exportRouterRebuildPack(): Promise<void> {
  app.toast("Preparing router rebuild pack from the latest OSM extract…");
  try {
    const res = await fetch(`${app.OSM_API_URL}/api/0.6/map?bbox=${app.OSM_BBOX}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = new DOMParser().parseFromString(await res.text(), "text/xml");
    if (doc.querySelector("parsererror")) throw new Error("Unreadable OSM data.");
    const root = doc.getElementsByTagName("osm")[0];
    if (!root) throw new Error("No OSM data returned.");
    interface OsmNodeInfo { id: string; pt: [number, number]; el: Element }
    const existingNodes: OsmNodeInfo[] = [];
    for (const node of Array.from(doc.getElementsByTagName("node"))) {
      const lat = Number(node.getAttribute("lat")), lon = Number(node.getAttribute("lon"));
      const id = node.getAttribute("id") ?? "";
      if (Number.isFinite(lat) && Number.isFinite(lon) && id) existingNodes.push({ id, pt: [lon, lat], el: node });
    }
    const firstWay = doc.getElementsByTagName("way")[0] ?? null;
    let nextId = -100001;
    const nodeIdFor = (pt: [number, number]): string => {
      let best: OsmNodeInfo | null = null;
      let bestD = 15;
      for (const n of existingNodes) {
        const d = haversineM(pt, n.pt);
        if (d < bestD) { bestD = d; best = n; }
      }
      if (best) return best.id;
      const id = String(nextId--);
      const el = doc.createElement("node");
      el.setAttribute("id", id);
      el.setAttribute("lat", pt[1].toFixed(7));
      el.setAttribute("lon", pt[0].toFixed(7));
      if (firstWay?.parentNode === root) root.insertBefore(el, firstWay); else root.appendChild(el);
      existingNodes.push({ id, pt, el });
      return id;
    };
    const roadFeatures = loadPublishedSnapshot().filter((f) => f.kind === "road" || f.kind === "path");
    for (const f of roadFeatures) {
      const coords = (f.geometry.coordinates as [number, number][] | undefined) ?? [];
      if (coords.length < 2) continue;
      if (f.osmWayId) {
        for (const way of Array.from(doc.getElementsByTagName("way"))) {
          if (Number(way.getAttribute("id")) === f.osmWayId) way.parentNode?.removeChild(way);
        }
      }
      const way = doc.createElement("way");
      way.setAttribute("id", String(nextId--));
      const tag = (k: string, v: string | undefined) => {
        if (!v) return;
        const t = doc.createElement("tag");
        t.setAttribute("k", k);
        t.setAttribute("v", v);
        way.appendChild(t);
      };
      tag("name", f.properties.name || undefined);
      const highway = f.kind === "path"
        ? (["footway", "path", "pedestrian", "steps", "corridor", "crossing"].includes(f.properties.road_type ?? "") ? f.properties.road_type : "footway")
        : (f.properties.road_type || "residential");
      tag("highway", highway);
      tag("surface", f.properties.surface);
      tag("oneway", f.properties.oneway);
      tag("foot", f.properties.pedestrian ?? (f.kind === "path" ? "yes" : undefined));
      tag("motor_vehicle", f.properties.vehicle ?? (f.kind === "road" ? "yes" : "no"));
      for (const pt of coords) {
        const nd = doc.createElement("nd");
        nd.setAttribute("ref", nodeIdFor(pt));
        way.appendChild(nd);
      }
      root.appendChild(way);
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(doc)}`;
    downloadTextFile("ilorin-studio.osm", xml, "application/xml");
    const script = [
      "# UNILORIN Maps — rebuild local OSRM routers from ilorin-studio.osm",
      "# Place this script and ilorin-studio.osm in the same folder, then run it in PowerShell.",
      "$ErrorActionPreference = 'Stop'",
      "$src = Join-Path $PSScriptRoot 'ilorin-studio.osm'",
      "$data = Join-Path $env:USERPROFILE 'osrm-data'",
      "Copy-Item -Force $src (Join-Path $data 'foot\\ilorin.osm')",
      "Copy-Item -Force $src (Join-Path $data 'car\\ilorin.osm')",
      "docker rm -f osrm-foot osrm-car 2>$null | Out-Null",
      "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-extract -p /opt/foot.lua /data/ilorin.osm",
      "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm",
      "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm",
      "docker run -d --restart unless-stopped --name osrm-foot -p 5001:5000 -v \"${data}/foot:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm",
      "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-extract -p /opt/car.lua /data/ilorin.osm",
      "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm",
      "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm",
      "docker run -d --restart unless-stopped --name osrm-car -p 5000:5000 -v \"${data}/car:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm",
      "Write-Host 'Routers rebuilt. Test: curl.exe \"http://localhost:5001/route/v1/foot/4.6718,8.4799;4.672456,8.483268?overview=false\"'",
      "",
    ].join("\n");
    downloadTextFile("rebuild-router.ps1", script, "text/plain");
    studioAudit("router-pack", `${roadFeatures.length} roads/paths exported`);
    app.toast("Downloaded ilorin-studio.osm + rebuild-router.ps1. Run the script in PowerShell to rebuild your local routers with the published network.");
  } catch {
    app.toast("Could not build the router pack. Check your connection and try again.");
  }
}

studioEl.querySelector<HTMLButtonElement>("#studioRouterBtn")?.addEventListener("click", async () => {
  await exportRouterRebuildPack();
  const svc = getGeoSyncService();
  svc?.clearRouterRebuildNeeded();
  persistGeoSync(svc);
  renderStudioSyncPanel();
});

function renderStudioVersions(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioVersions");
  if (!host) return;
  host.replaceChildren();
  const versions = loadStudioVersions();
  if (versions.length === 0) {
    host.innerHTML = `<div class="studio__hint">No published versions yet. Publishing snapshots the full dataset here for rollback.</div>`;
    return;
  }
  const isAdmin = app.studioRole === "administrator";
  for (const v of versions) {
    const row = app.mk("div", "studio-version-row");
    const label = app.mk("div", "studio-version__main");
    label.append(
      app.mk("div", "", `${v.label} · ${v.features.length} features`),
      app.mk("div", "saved-place__category", `${v.at.slice(0, 16).replace("T", " ")} · by ${v.author}`)
    );
    const rb = app.mk("button", "button button--secondary button--small", "Roll back");
    rb.type = "button";
    rb.disabled = !isAdmin;
    rb.title = isAdmin ? "Restore this version into the draft (publish again to sync the app)" : "Rollback requires the Administrator role";
    rb.addEventListener("click", () => {
      app.showModal({
        title: "Roll back draft?",
        icon: "warn",
        body: `Restore the draft to "${v.label}" (${v.at.slice(0, 16).replace("T", " ")} · ${v.features.length} features)? Unsaved draft changes will be replaced. Publish afterwards to sync the main app.`,
        actions: [{ label: "Roll back", onClick: () => {
          pushUndoSnapshot("Roll back draft");
          app.setStudioFeatures(JSON.parse(JSON.stringify(v.features)) as StudioFeature[]);
          app.setSelectedStudioId(null);
          commitStudioChange();
          studioAudit("rollback", v.id);
          app.toast("Draft rolled back. Publish to sync the main app.");
        } }],
      });
    });
    row.append(label, rb);
    host.appendChild(row);
  }
}

function renderStudioAudit(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioAudit");
  if (!host) return;
  host.replaceChildren();
  let list: StudioAudit[] = [];
  try {
    const raw = localStorage.getItem(STUDIO_AUDIT_KEY);
    list = raw ? (JSON.parse(raw) as StudioAudit[]) : [];
  } catch { list = []; }
  if (list.length === 0) {
    host.innerHTML = `<div class="studio__hint">No recorded actions yet.</div>`;
    return;
  }
  for (const a of list.slice(0, 10)) {
    host.appendChild(app.mk("div", "studio-audit-row", `${a.at.slice(0, 16).replace("T", " ")} · ${a.actor} · ${a.action} ${a.detail}`));
  }
}

export function studioNeedsGuard(): boolean {
  return app.studioOpenFlag && (studioInspectorDirty || app.draftPoints.length > 0);
}

function clickInspectorSave(): void {
  studioInspectorHost?.querySelector<HTMLButtonElement>(".button--primary")?.click();
}

function confirmStudioDiscard(opts: { title: string; body: string; saveLabel?: string; leaveLabel: string; onProceed: () => void }): void {
  const actions: ModalAction[] = [];
  if (studioInspectorDirty && opts.saveLabel) {
    actions.push({ label: opts.saveLabel, kind: "primary", onClick: () => { clickInspectorSave(); opts.onProceed(); } });
  }
  actions.push({ label: opts.leaveLabel, kind: "danger", onClick: opts.onProceed });
  app.showModal({ title: opts.title, icon: "warn", body: opts.body, actions });
}

export function confirmStudioLeave(onLeave: () => void): void {
  const parts: string[] = [];
  if (studioInspectorDirty) parts.push("unsaved inspector edits");
  if (app.draftPoints.length > 0) parts.push(`an unfinished drawing (${app.draftPoints.length} point${app.draftPoints.length === 1 ? "" : "s"})`);
  confirmStudioDiscard({
    title: "Unsaved Studio changes",
    body: `You have ${parts.join(" and ")}. Save the feature first, discard the unfinished work, or cancel to keep editing. Leaving Studio always keeps your autosaved feature draft.`,
    saveLabel: "Save feature & leave",
    leaveLabel: app.draftPoints.length > 0 ? "Discard drawing & leave" : "Leave without saving edits",
    onProceed: onLeave,
  });
}

export function requestExitStudio(): void {
  const leave = (): void => {
    exitStudio();
    if (!app.applyingHistory && app.currentScreen.type === "view" && app.currentScreen.view === "studio") app.historyBackOrFallback();
    else if (!app.applyingHistory) app.showView("home");
  };
  if (studioNeedsGuard()) confirmStudioLeave(leave);
  else leave();
}

studioEl.querySelector<HTMLButtonElement>("#studioExitBtn")?.addEventListener("click", () => requestExitStudio());

export function enterStudio(): void {
  loadStudioDraft();
  ensureBuildingModelBackendSync();
  ensureStudioLayers();
  syncBuildingModels(true);
  app.setStudioOpenFlag(true);
  document.body.classList.add("studio-open");
  studioEl.hidden = false;
  prevStudioSatellite = app.isSatellite;
  prevPlacesFilters = capturePlacesFilters();
  applyStudioCategoryFilters();
  if (!studioBgInitialized) {
    studioBgInitialized = true;
    studioBgState.source = app.isSatellite ? "satellite" : "vector";
  }
  applyStudioBackground(studioBgState.source, studioBgState.opacity);
  app.map.doubleClickZoom.disable();
  applyStudioRole();
  setStudioTool((["select", "place", "building", "road", "path", "edit", "delete", "hole"] as const).includes(app.appSettings.studioDefaultTool as never) ? (app.appSettings.studioDefaultTool as typeof app.studioTool) : "select");
  refreshStudioLayers();
  renderFeatureList();
  renderInspector();
  renderStudioVersions();
  renderStudioAudit();
  renderStudioHistory();
  updateStudioSelInfo();
  studioEl.classList.remove("studio--side-hidden");
  studioSidebarToggle?.setAttribute("aria-expanded", "true");
  setStudioPanel(null); // start clean, like iD: no panel open, map is the focus
  updateStudioScalebar();
  updateStudioChangeCounts();
  updateStudioMeasure();
  const zoomEl = studioEl.querySelector<HTMLElement>("#studioZoom");
  if (zoomEl) zoomEl.textContent = `Zoom ${app.map.getZoom().toFixed(1)}`;
  renderStudioAuth();
  if (app.API_URL && app.serverToken) {
    // Validate the saved session: if the account/token is gone, clear it so
    // the sign-in form comes back instead of being stuck in a dead session.
    void app.studioApiFetch("/api/auth/me").then((r) => {
      if (!r.ok) {
        app.setServerToken(null);
        app.setServerUser(null);
        try { localStorage.removeItem(app.STUDIO_TOKEN_KEY); localStorage.removeItem(app.STUDIO_USER_KEY); } catch { /* optional */ }
        if (studioRoleSelect) studioRoleSelect.disabled = false;
        app.resetAccessState();
        renderStudioAuth();
      }
    }).catch(() => undefined);
  }
  requestAnimationFrame(() => syncStudioHeaderHeight());
  window.setTimeout(syncStudioHeaderHeight, 400);
  void app.pullStudioFromServer();
  if (studioDraftStatus && !localStorage.getItem(STUDIO_DRAFT_KEY)) persistStudioDraft();
  app.toast("Map Studio: pick a tool on the left, click the map to draw. Publish syncs the main app.");
}

export function exitStudio(): void {
  app.setStudioOpenFlag(false);
  document.body.classList.remove("studio-open");
  studioEl.hidden = true;
  closeBuildingEditor();
  cancelStudioPreview();
  freehandCapturing = false;
  closeStudioContextMenu();
  snapGuideMarker?.remove();
  snapGuideMarker = null;
  selectedStudioIds = [];
  app.setSelectedStudioId(null);
  selectedVertex = null;
  studioSplitPending = null;
  continueTargetId = null;
  holeTargetId = null;
  if (prevPlacesFilters) restorePlacesFilters(prevPlacesFilters);
  prevPlacesFilters = null;
  if (prevStudioSatellite !== null && prevStudioSatellite !== app.isSatellite) app.setBasemap(prevStudioSatellite);
  prevStudioSatellite = null;
  app.setDraftPoints([]);
  clearDraftVisuals();
  for (const m of app.vertexMarkers) m.remove();
  app.setVertexMarkers([]);
  app.map.doubleClickZoom.enable();
  app.map.getCanvas().style.cursor = "";
  persistStudioDraft();
}

export function mergePublishedStudioOnLoad(): void {
  try {
    const raw = localStorage.getItem(STUDIO_PUBLISHED_KEY);
    if (!raw) return;
    const feats = JSON.parse(raw) as unknown;
    if (Array.isArray(feats) && feats.length > 0) mergeStudioIntoMain(feats as StudioFeature[]);
  } catch { /* published snapshot is optional */ }
}

export function initStudio(ctx: ReturnType<typeof import("./application").buildStudioCtx>): void {
  app = ctx;
  ensureGraphicsWiring();
window.addEventListener("resize", () => { if (app.studioOpenFlag) syncStudioHeaderHeight(); });;
app.map.on("move", updateStudioScalebar);;
app.map.on("zoom", updateStudioScalebar);;
app.map.on("mousemove", () => { if (app.studioOpenFlag && app.draftPoints.length > 0) updateStudioMeasure(); });;
studioRoleSelect?.addEventListener("change", () => {
  const targetRole = (studioRoleSelect.value as StudioRole) || "editor";
  if (studioInspectorDirty && !studioGuardBypass && targetRole !== app.studioRole) {
    const previousRole = app.studioRole;
    studioRoleSelect.value = previousRole;
    confirmStudioDiscard({
      title: "Unsaved feature edits",
      body: "The selected feature has unsaved inspector edits. Save them before changing role, discard them, or cancel to keep editing.",
      saveLabel: "Save & change role",
      leaveLabel: "Discard & change role",
      onProceed: () => {
        studioGuardBypass = true;
        studioInspectorDirty = false;
        app.setStudioRole(targetRole);
        applyStudioRole();
        app.toast(`Studio role: ${app.studioRole}`);
        renderInspector();
        studioGuardBypass = false;
      },
    });
    return;
  }
  app.setStudioRole(targetRole);
  applyStudioRole();
  app.toast(`Studio role: ${app.studioRole}`);
  renderInspector();
});;
app.map.on("mousedown", (e) => {
  if (!app.studioOpenFlag || drawMode !== "freehand" || freehandCapturing) return;
  if (!(app.studioTool === "road" || app.studioTool === "path" || app.studioTool === "building" || app.studioTool === "hole")) return;
  if (denyIfViewer()) return;
  const snapped = snapPoint([e.lngLat.lng, e.lngLat.lat]);
  if ((app.studioTool === "road" || app.studioTool === "path") && app.draftPoints.length === 0 && !continueTargetId) {
    const endHit = app.studioFeatures.find((f2) => f2.geometry.type === "LineString"
      && (f2.geometry.coordinates as [number, number][]).some((p, i, arr) => (i === 0 || i === arr.length - 1) && haversineM(p, snapped) <= 2));
    if (endHit) {
      continueTargetId = endHit.id;
      app.setDraftPoints([snapped]);
      freehandCapturing = true;
      app.map.dragPan.disable();
      renderDraftVisuals();
      return;
    }
  }
  freehandCapturing = true;
  app.map.dragPan.disable();
  app.setDraftPoints([snapped]);
  renderDraftVisuals();
});;
app.map.on("mousemove", (e) => {
  if (!freehandCapturing || drawMode !== "freehand") return;
  const snapped = snapPoint([e.lngLat.lng, e.lngLat.lat]);
  const last = app.draftPoints[app.draftPoints.length - 1];
  if (!last) { app.draftPoints.push(snapped); renderDraftVisuals(); return; }
  const dist = haversineM(last, snapped);
  let shouldAdd = dist >= 4;
  if (!shouldAdd && dist >= 2 && app.draftPoints.length >= 2) {
    const prev = app.draftPoints[app.draftPoints.length - 2];
    let bend = Math.abs(freehandBearingDeg(prev, last) - freehandBearingDeg(last, snapped)) % 360;
    if (bend > 180) bend = 360 - bend;
    shouldAdd = bend >= 25;
  }
  if (shouldAdd) {
    app.draftPoints.push(snapped);
    renderDraftVisuals();
  }
});;
app.map.on("mouseup", () => {
  if (!freehandCapturing) return;
  freehandCapturing = false;
  app.map.dragPan.enable();
  suppressStudioMapClickUntil = Date.now() + 800;
  if ((app.studioTool === "road" || app.studioTool === "path") && app.draftPoints.length >= 2) {
    finishDraft();
  } else if (app.studioTool === "building" || app.studioTool === "hole") {
    renderDraftVisuals();
    app.toast("Freehand outline captured — press Enter or double-click to finish.");
  }
});;
app.map.on("contextmenu", (e) => {
  if (!app.studioOpenFlag) return;
  e.originalEvent.preventDefault();
  closeStudioContextMenu();
  const mouse = e.originalEvent as MouseEvent;
  const pt: [number, number] = [e.lngLat.lng, e.lngLat.lat];
  const ro = app.studioRole === "viewer";
  // Vertex hit on the primary feature?
  const primary = app.studioFeatures.find((x) => x.id === app.selectedStudioId);
  let vertexHit: StudioVertexRef | null = null;
  if (primary) {
    const targetPx = app.map.project(pt as unknown as maplibregl.LngLatLike);
    for (const ring of featureRings(primary)) {
      ring.pts.forEach((p, idx) => {
        const px = app.map.project(p as unknown as maplibregl.LngLatLike);
        if (Math.hypot(px.x - targetPx.x, px.y - targetPx.y) < 14) vertexHit = { featureId: primary.id, ringPath: ring.path, index: idx };
      });
    }
  }
  ensureStudioLayers();
  const hits = app.map.queryRenderedFeatures(e.point, { layers: STUDIO_HIT_LAYERS.filter((id) => Boolean(app.map.getLayer(id))) });
  const fid = hits[0]?.properties?.id ? String(hits[0].properties.id) : null;
  if (vertexHit) {
    const vh = vertexHit;
    showStudioContextMenu(mouse.clientX, mouse.clientY, [
      { label: "Select vertex", action: () => { selectedVertex = vh; renderVertexMarkers(); renderInspector(); } },
      { label: "Delete vertex", disabled: ro, danger: true, action: () => { selectedVertex = vh; deleteSelectedVertex(); } },
    ]);
    return;
  }
  if (fid) {
    const feat = app.studioFeatures.find((x) => x.id === fid);
    const canSplit = !!feat && (feat.geometry.type === "LineString" || feat.geometry.type === "Polygon");
    showStudioContextMenu(mouse.clientX, mouse.clientY, [
      { label: "Select", action: () => selectStudioFeature(fid, false, { additive: mouse.shiftKey }) },
      { label: "Edit vertices", disabled: ro, action: () => { applyStudioSelection(fid, false); setStudioTool("edit"); } },
      { label: feat?.geometry.type === "Polygon" ? "Split area…" : "Split line", disabled: ro || !canSplit, action: () => { applyStudioSelection(fid, false); splitSelectedFeature(); } },
      { label: "Delete", disabled: ro, danger: true, action: () => confirmDeleteStudioFeatures([fid]) },
    ]);
    return;
  }
  showStudioContextMenu(mouse.clientX, mouse.clientY, [
    {
      label: "Add place here", disabled: ro, action: () => {
        if (denyIfViewer()) return;
        pushUndoSnapshot("Create place");
        const nf: StudioFeature = {
          id: newStudioId("place"), kind: "place",
          geometry: { type: "Point", coordinates: snapPoint(pt) },
          properties: { name: "", category: "other", verification: "provisional" },
          source: "studio", updated_at: new Date().toISOString(),
        };
        app.studioFeatures.push(nf);
        commitStudioChange();
        selectStudioFeature(nf.id);
        studioAudit("create", `place ${nf.id}`);
      },
    },
    {
      label: "Start footpath here", disabled: ro, action: () => {
        if (denyIfViewer()) return;
        setStudioTool("path");
        app.setDraftPoints([snapPoint(pt)]);
        renderDraftVisuals();
      },
    },
    { label: "Deselect all", disabled: selectedStudioIds.length === 0, action: () => selectStudioFeature(null) },
  ]);
});;
app.map.on("click", (e) => {
  if (!app.studioOpenFlag) return;
  if (Date.now() < suppressStudioMapClickUntil) return;
  const pt: [number, number] = [e.lngLat.lng, e.lngLat.lat];
  if (freehandCapturing) return;
  if (drawMode === "freehand" && (app.studioTool === "road" || app.studioTool === "path")) return;
  if (studioSplitPending) { completeAreaSplitAt(pt); return; }
  if (app.studioTool === "hole") {
    if (denyIfViewer()) return;
    const snapped = snapPoint(pt);
    const last = app.draftPoints[app.draftPoints.length - 1];
    if (app.draftPoints.length >= 3 && app.draftPoints[0]) {
      const a = app.map.project(app.draftPoints[0] as unknown as maplibregl.LngLatLike);
      const b = app.map.project(snapped as unknown as maplibregl.LngLatLike);
      if (Math.hypot(a.x - b.x, a.y - b.y) < 14) { finishDraft(); return; }
    }
    if (last && haversineM(last, snapped) < 2) return;
    app.draftPoints.push(snapped);
    renderDraftVisuals();
    return;
  }
  if (app.studioTool === "place") {
    if (denyIfViewer()) return;
    pushUndoSnapshot("Create place");
    const f: StudioFeature = {
      id: newStudioId("place"), kind: "place",
      geometry: { type: "Point", coordinates: snapPoint(pt) },
      properties: { name: "", category: "other", verification: "provisional" },
      source: "studio", updated_at: new Date().toISOString(),
    };
    applyPendingStudioPreset(f);
    app.studioFeatures.push(f);
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(f.id);
    studioAudit("create", `place ${f.id}`);
    return;
  }
  if (app.studioTool === "building" || app.studioTool === "road" || app.studioTool === "path") {
    if (denyIfViewer()) return;
    const snapped = snapPoint(pt);
    if ((app.studioTool === "road" || app.studioTool === "path") && app.draftPoints.length === 0 && !continueTargetId) {
      const endHit = app.studioFeatures.find((f2) => f2.geometry.type === "LineString"
        && (f2.geometry.coordinates as [number, number][]).some((p, i, arr) => (i === 0 || i === arr.length - 1) && haversineM(p, snapped) <= 2));
      if (endHit) {
        continueTargetId = endHit.id;
        app.setDraftPoints([snapped]);
        renderDraftVisuals();
        app.toast("Continuing the existing line — click to extend, double-click to finish.");
        return;
      }
    }
    const last = app.draftPoints[app.draftPoints.length - 1];
    /* Click the first vertex to close an area; click the last vertex to finish a line. */
    const nearPx = (target: [number, number]): boolean => {
      const a = app.map.project(target as unknown as maplibregl.LngLatLike);
      const b = app.map.project(snapped as unknown as maplibregl.LngLatLike);
      return Math.hypot(a.x - b.x, a.y - b.y) < 14;
    };
    if ((app.studioTool === "road" || app.studioTool === "path") && app.draftPoints.length >= 2 && last && nearPx(last)) { finishDraft(); return; }
    if (app.studioTool === "building" && app.draftPoints.length >= 3 && app.draftPoints[0] && nearPx(app.draftPoints[0])) { finishDraft(); return; }
    if (last && haversineM(last, snapped) < 2) return;
    app.draftPoints.push(snapped);
    renderDraftVisuals();
    return;
  }
  // select / edit / delete: hit-test studio layers
  ensureStudioLayers();
  const hits = app.map.queryRenderedFeatures(e.point, { layers: STUDIO_HIT_LAYERS.filter((id) => Boolean(app.map.getLayer(id))) });
  const hit = hits[0];
  const fid = hit?.properties?.id ? String(hit.properties.id) : null;
  if (!fid) { selectStudioFeature(null); return; }
  if (app.studioTool === "delete") {
    confirmDeleteStudioFeatures([fid]);
    return;
  }
  if (app.studioTool === "edit") {
    const feat = app.studioFeatures.find((x) => x.id === fid);
    if (feat && !denyIfViewer() && !denyIfLocked(feat)) {
      const targetPx = app.map.project(pt as unknown as maplibregl.LngLatLike);
      for (const ring of featureRings(feat)) {
        const close = closestPointOnPolyline(pt, ring.pts);
        if (!close || close.segmentIndex < 0) continue;
        const closePx = app.map.project(close.point as unknown as maplibregl.LngLatLike);
        if (Math.hypot(closePx.x - targetPx.x, closePx.y - targetPx.y) > 12) continue;
        const atVertex = ring.pts.some((p) => haversineM(p, close.point) < 1);
        if (atVertex) break;
        pushUndoSnapshot("Insert vertex");
        if (insertVertexAt(feat, ring.path, close.segmentIndex, close.point)) {
          selectedVertex = { featureId: feat.id, ringPath: ring.path, index: close.segmentIndex + 1 };
          feat.updated_at = new Date().toISOString();
          commitStudioChange();
          renderVertexMarkers();
          app.toast("Vertex inserted — drag it to reshape the line.");
        }
        return;
      }
    }
  }
  selectStudioFeature(fid, false, { additive: (e.originalEvent as MouseEvent | undefined)?.shiftKey === true });
});;
app.map.on("mousemove", (e) => {
  if (!app.studioOpenFlag) return;
  const coordsEl = studioEl.querySelector<HTMLElement>("#studioCoords");
  if (coordsEl) coordsEl.textContent = `${e.lngLat.lat.toFixed(5)}, ${e.lngLat.lng.toFixed(5)}`;
  const drawing = app.studioTool === "place" || app.studioTool === "building" || app.studioTool === "road" || app.studioTool === "path" || app.studioTool === "hole";
  if (!drawing && !vertexDragActive) {
    /* Contextual cursors: pointer over a feature in Browse, move over one in Edit vertices. */
    const overFeature = app.map.queryRenderedFeatures(e.point, { layers: STUDIO_HIT_LAYERS.filter((id) => Boolean(app.map.getLayer(id))) }).length > 0;
    app.map.getCanvas().style.cursor = overFeature ? (app.studioTool === "edit" ? "move" : "pointer") : "";
  }
  if (!drawing) {
    snapGuideMarker?.remove();
    snapGuideMarker = null;
    return;
  }
  const raw: [number, number] = [e.lngLat.lng, e.lngLat.lat];
  const snapped = snapPoint(raw);
  const snapLabel = snapTargetLabel(snapped, raw);
  const shiftHeld = (e.originalEvent as MouseEvent | undefined)?.shiftKey === true;
  const angleLocked = shiftHeld && app.draftPoints.length > 0;
  const displayPt = angleLocked ? angleLockedPoint(app.draftPoints[app.draftPoints.length - 1], e.point) : snapped;
  renderDraftVisuals(displayPt, { angleLocked, snapLabel, px: e.point });
  if (!snapGuideMarker) {
    const el = document.createElement("div");
    el.className = "studio-snap-guide";
    snapGuideMarker = new maplibregl.Marker({ element: el }).setLngLat(snapped).addTo(app.map);
  }
  const guideEl = snapGuideMarker.getElement();
  guideEl.className = `studio-snap-guide${snapLabel ? (snapLabel === "segment" ? " studio-snap-guide--segment" : " studio-snap-guide--vertex") : ""}`;
  snapGuideMarker.setLngLat(snapped);
});;
app.map.on("zoom", () => {
  if (!app.studioOpenFlag) return;
  const zoomEl = studioEl.querySelector<HTMLElement>("#studioZoom");
  if (zoomEl) zoomEl.textContent = `Zoom ${app.map.getZoom().toFixed(1)}`;
});;
app.map.on("dblclick", () => {
  if (!app.studioOpenFlag) return;
  if (app.studioTool === "building" || app.studioTool === "road" || app.studioTool === "path" || app.studioTool === "hole") finishDraft();
});;
studioImportInput?.addEventListener("change", async () => {
  const file = studioImportInput.files?.[0];
  studioImportInput.value = "";
  if (!file || denyIfViewer()) return;
  try {
    const data: unknown = JSON.parse(await file.text());
    const feats = (data as { features?: unknown[] }).features;
    if (!Array.isArray(feats)) throw new Error("Expected a GeoJSON FeatureCollection.");
    pushUndoSnapshot("Import GeoJSON");
    let added = 0;
    let skipped = 0;
    for (const raw of feats) {
      if (typeof raw !== "object" || raw === null) { skipped++; continue; }
      const fe = raw as { id?: unknown; properties?: Record<string, unknown>; geometry?: { type?: string; coordinates?: unknown } };
      if (!fe.geometry?.type || fe.geometry.coordinates === undefined) { skipped++; continue; }
      const props = fe.properties ?? {};
      const kindRaw = typeof props.kind === "string" ? props.kind : "";
      const kind: StudioKind = kindRaw === "road" || kindRaw === "path" || kindRaw === "building" || kindRaw === "place"
        ? kindRaw
        : fe.geometry.type === "Polygon" || fe.geometry.type === "MultiPolygon" ? "building"
        : fe.geometry.type === "LineString" ? "path" : "place";
      const fid = typeof fe.id === "string" && fe.id ? fe.id : typeof props.id === "string" && props.id ? props.id : newStudioId(kind);
      if (app.studioFeatures.some((x) => x.id === fid)) { skipped++; continue; }
      app.studioFeatures.push({
        id: fid,
        kind,
        geometry: fe.geometry as StudioFeature["geometry"],
        properties: {
          name: typeof props.name === "string" ? props.name : typeof props.common_name === "string" ? props.common_name : "",
          category: typeof props.category === "string" ? props.category : undefined,
          description: typeof props.description === "string" ? props.description : typeof props.notes === "string" ? props.notes : undefined,
          photograph: typeof props.photograph === "string" ? props.photograph : undefined,
          verification: app.validSurveyStatus(props.verification ?? props.verification_status ?? props.status),
        },
        source: "import",
        updated_at: new Date().toISOString(),
      });
      added++;
    }
    commitStudioChange();
    studioAudit("import", `${added} added, ${skipped} skipped`);
    app.toast(`Imported ${added} features; skipped ${skipped} duplicates/invalid.`);
  } catch (err) {
    app.toast(err instanceof Error ? `Import failed: ${err.message}` : "Import failed: could not read that file.");
  }
});;
  if (studioRoleSelect) studioRoleSelect.value = app.studioRole;
  app.map.on("move", updateStudioScalebar);
  app.map
app.map
app.map
app.map
app.map
app.map
app.map
app.map
app.map
ensureBuildingModelBackendSync();
ensureGeoSyncSystems();
}
