/* Settings Control Centre — lazily loaded chunk (dynamic import on first
   open from application.ts). Shared app state/functions are reached via the
   `app` namespace (circular ESM live bindings); leaf utilities are imported
   directly. */
import * as app from "./application";
import { INTEGRATION_PROVIDERS, PERMISSION_INFO, deriveProviderStatus, loadServiceHealth, saveServiceHealth, type IntegrationConnectionView, type IntegrationProviderDef } from "./integrations";

/* ========================================================================
   SETTINGS CONTROL CENTRE — sectioned, searchable, profiled settings UI.
   Every control binds to AppSettings (persisted) and applies to the real
   map / navigation / studio / location / performance systems.
   ======================================================================== */
export type SettingsSectionId = "account" | "notifications" | "admin-overview" | "admin-map" | "categories" | "media" | "security" | "general" | "map" | "navigation" | "studio" | "integrations" | "geoservices" | "data" | "location" | "performance" | "privacy" | "personalization" | "developer" | "about";
export type SettingsArea = "user" | "admin";
/* Two strictly separated settings areas sharing one persisted store:
   - "user"  — User Settings (#/settings): personal/device preferences and
     the signed-in account's own connected services. Visible to everyone.
   - "admin" — Administrator Settings (#/admin/settings): platform, data,
     studio, media, integration-endpoint, system and audit configuration.
     Only offered when isAdminExperience(); the data behind it is additionally
     permission-gated server-side (/api/admin/*, /api/audit, moderation,
     Studio store). Every pre-split section was moved, none deleted. */
const SETTINGS_SECTIONS: Array<{ id: SettingsSectionId; label: string; desc: string; keywords: string; area: SettingsArea; group: string }> = [
  // --- User Settings ---
  { id: "account", label: "Account", desc: "Profile, sign-in session and account security", keywords: "account profile email sign in session password security display name", area: "user", group: "Account" },
  { id: "personalization", label: "Appearance", desc: "Theme, accent, density, sidebar, animations", keywords: "appearance theme dark light accent density sidebar animation personalization", area: "user", group: "Appearance" },
  { id: "general", label: "General & Profiles", desc: "Units, landing page, configuration profiles & backup", keywords: "general theme units landing language profile backup scale meter metres meters kilometre kilometers distance measurement imperial metric", area: "user", group: "Appearance" },
  { id: "map", label: "Map Preferences", desc: "Styles, 3D, terrain, labels, zoom, imagery", keywords: "map preferences display 3d buildings photorealistic photoreal terrain elevation footprints place labels survey pins reduced detail default zoom tilt pitch rotation opacity coordinates layers imagery satellite scale", area: "user", group: "Map Preferences" },
  { id: "navigation", label: "Navigation", desc: "Travel mode, rerouting, voice, arrival, history", keywords: "navigation route walk drive voice guidance reroute rerouting alternatives arrival directions travel mode", area: "user", group: "Map Preferences" },
  { id: "location", label: "Location", desc: "GPS accuracy, follow mode, location permission & history", keywords: "location gps follow accuracy high accuracy history permission my location follow me", area: "user", group: "Map Preferences" },
  { id: "performance", label: "Performance", desc: "3D quality, bandwidth, battery, device diagnostics", keywords: "performance 3d quality graphics bandwidth low bandwidth battery animations cache diagnostics device cores saver", area: "user", group: "Map Preferences" },
  { id: "notifications", label: "Notifications", desc: "Announcements and review/contribution notifications", keywords: "notifications announcements updates reviews contributions alerts", area: "user", group: "Notifications" },
  { id: "privacy", label: "Privacy", desc: "History controls, connected apps, personal data", keywords: "privacy history cache revoke personal data sessions export", area: "user", group: "Privacy" },
  { id: "integrations", label: "Connected Accounts", desc: "Your Google, Discord, Microsoft and other connected services", keywords: "connected accounts integrations google account discord esri microsoft oauth connect photos services permissions", area: "user", group: "Connected Accounts" },
  { id: "about", label: "About", desc: "Version, data sources, attribution", keywords: "about version attribution credits esri openstreetmap", area: "user", group: "About" },
  // --- Administrator Settings (administrators only) ---
  { id: "admin-overview", label: "Administration", desc: "Admin account, roles, permissions and user management", keywords: "administration admin roles permissions users access control accounts manage", area: "admin", group: "Administration" },
  { id: "admin-map", label: "Map Configuration", desc: "Effective providers, boundaries and rendering configuration", keywords: "map configuration providers layers boundaries rendering basemap imagery dem", area: "admin", group: "Map Configuration" },
  { id: "data", label: "Geographic Data", desc: "Datasets, import/export, caches, versions", keywords: "geographic data datasets import export cache dataset storage geojson validation publishing", area: "admin", group: "Geographic Data" },
  { id: "categories", label: "Categories & Places", desc: "Live place-category and feature inventory", keywords: "categories subcategories places taxonomy metadata icons features", area: "admin", group: "Categories and Places" },
  { id: "studio", label: "Map Studio", desc: "Editing tools, snapping, autosave, publishing workflow", keywords: "studio editor draw snap autosave undo publish vertices geometry validation drafts", area: "admin", group: "Map Studio" },
  { id: "media", label: "Media Management", desc: "Moderation queue and pending media", keywords: "media images upload moderation limits photos videos storage", area: "admin", group: "Media Management" },
  { id: "geoservices", label: "Integrations & APIs", desc: "Geo-service endpoints and health (Photon, Overpass, OSRM, Valhalla, Elevation)", keywords: "integrations apis geospatial open photon overpass osrm valhalla elevation geocoding routing opentopodata osm services endpoint health providers", area: "admin", group: "Integrations and APIs" },
  { id: "developer", label: "System", desc: "Application/backend/database status, feature flags, logs, maintenance", keywords: "system developer diagnostics health backend database modules flags debug errors logs maintenance status", area: "admin", group: "System" },
  { id: "security", label: "Security & Audit", desc: "Administrative activity and audit log", keywords: "security audit activity log authentication events permission changes admin", area: "admin", group: "Security and Audit" },
];
let scSection: SettingsSectionId = "general";
let scArea: SettingsArea = "user";
let scIntegrationDetail: string | null = null;
export const settingsCentre = document.createElement("section");
settingsCentre.className = "settings-centre";
settingsCentre.hidden = true;
settingsCentre.setAttribute("aria-label", "Settings");
settingsCentre.innerHTML = `
  <header class="sc-header">
    <button type="button" class="button button--secondary button--small" id="scBackBtn">← Back</button>
    <div class="sc-header__titles">
      <div class="sc-title" id="scTitle">User Settings</div>
      <div class="sc-breadcrumb" id="scBreadcrumb">User Settings / Account</div>
    </div>
    <input type="search" id="scSearch" class="form-field sc-search" placeholder="Search settings… (Ctrl+K)" aria-label="Search settings">
  </header>
  <div class="sc-body">
    <nav class="sc-nav" id="scNav" aria-label="Settings sections"></nav>
    <div class="sc-content" id="scContent"></div>
  </div>`;
document.body.appendChild(settingsCentre);
const scNavEl = settingsCentre.querySelector<HTMLElement>("#scNav");
const scContentEl = settingsCentre.querySelector<HTMLElement>("#scContent");
export const scSearchEl = settingsCentre.querySelector<HTMLInputElement>("#scSearch");
const scBreadcrumbEl = settingsCentre.querySelector<HTMLElement>("#scBreadcrumb");
settingsCentre.querySelector<HTMLButtonElement>("#scBackBtn")?.addEventListener("click", () => {
  // With a search active, Back first clears the search (returning to the
  // full section list) instead of closing Settings — on mobile the nav is
  // hidden while searching, so this is the only way back to the list.
  if ((scSearchEl?.value ?? "").trim()) {
    scSearchEl!.value = "";
    scIntegrationDetail = null;
    renderScNav();
    renderScContent();
    return;
  }
  if (scIntegrationDetail) { scIntegrationDetail = null; renderScContent(); return; }
  // Desktop two-pane: Back first returns to the section list. On narrow
  // (stacked) layouts the list stays visible, so Back closes Settings.
  if (document.body.classList.contains("sc-detail-open") && window.matchMedia("(min-width: 701px)").matches) { document.body.classList.remove("sc-detail-open"); return; }
  app.closeSettingsUI();
});
export function scQueryTokens(): string[] {
  return (scSearchEl?.value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}
function scSectionMatches(s: (typeof SETTINGS_SECTIONS)[number], tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = `${s.label} ${s.desc} ${s.keywords} ${s.group}`.toLowerCase();
  return tokens.every((t) => hay.includes(t));
}
/** After rendering a section under an active search, highlight the rows
 *  whose text matches every query token and scroll the first into view —
 *  search now reaches the settings themselves, not just section titles. */
function applyScSearchHighlight(): void {
  const tokens = scQueryTokens();
  if (tokens.length === 0 || !scContentEl) return;
  let first: Element | null = null;
  scContentEl.querySelectorAll(".sc-row, .sc-btn-row, .sc-history").forEach((el) => {
    const txt = (el.textContent ?? "").toLowerCase();
    if (tokens.every((t) => txt.includes(t))) {
      el.classList.add("sc-row--match");
      if (!first) first = el;
    }
  });
  const f = first as HTMLElement | null;
  if (f) window.setTimeout(() => { try { f.scrollIntoView({ block: "nearest", behavior: "auto" }); } catch { /* noop */ } }, 0);
}
/** Empty state for a settings search with no matching section: replaces
 *  the content pane instead of leaving the previous section (with stale
 *  highlights from an earlier query) on screen. */
function renderScNoResults(): void {
  if (!scContentEl) return;
  scContentEl.replaceChildren();
  document.body.classList.add("sc-detail-open");
  const q = (scSearchEl?.value ?? "").trim();
  scContentEl.appendChild(app.mk("div", "studio__hint", `No matching settings for “${q}” — try “3D”, “zoom”, “units” or “voice”.`));
  renderScNav();
}
scSearchEl?.addEventListener("input", () => {
  renderScNav();
  const tokens = scQueryTokens();
  if (tokens.length === 0) { renderScContent(); return; }
  // Jump straight to the first matching section so its rows are visible
  // (and highlighted) instead of leaving a blank content pane. Always
  // re-render (even when the section is unchanged) so match highlights
  // from a previous query never linger.
  const first = SETTINGS_SECTIONS.find((s) => s.area === scArea && scSectionMatches(s, tokens));
  if (first) {
    scSection = first.id;
    scIntegrationDetail = null;
    renderScContent();
  } else {
    renderScNoResults();
  }
});
scSearchEl?.addEventListener("keydown", (e) => { if (e.key === "Enter") { const first = scNavEl?.querySelector<HTMLButtonElement>(".sc-nav__item"); first?.click(); } });
export function openSettingsCentre(section: SettingsSectionId = "general", area?: SettingsArea): void {
  const meta = SETTINGS_SECTIONS.find((s) => s.id === section);
  const targetArea: SettingsArea = area ?? meta?.area ?? "user";
  // Administrator Settings is never opened from the regular Settings routes:
  // without an administrator session the request is refused here as well as
  // by the route guard and (for its data) by the backend permission checks.
  if (targetArea === "admin" && !app.isAdminExperience()) {
    app.toast("Administrator Settings requires an administrator account. Use “Administrator login” in the sidebar.");
    return;
  }
  scArea = targetArea;
  scSection = meta?.area === targetArea ? section : (SETTINGS_SECTIONS.find((s) => s.area === targetArea)?.id ?? "general");
  scIntegrationDetail = null;
  settingsCentre.hidden = false;
  app.settingsButton.setAttribute("aria-expanded", "true");
  document.body.classList.remove("sc-detail-open");
  renderScNav();
  renderScContent();
}
function renderScNav(): void {
  if (!scNavEl) return;
  scNavEl.replaceChildren();
  const q = (scSearchEl?.value ?? "").trim().toLowerCase();
  // Strict area separation: the nav only ever lists sections of the current
  // area, and Administrator Settings is unreachable for non-administrators.
  if (scArea === "admin" && !app.isAdminExperience()) { scNavEl.appendChild(app.mk("div", "studio__hint", "Administrator Settings requires an administrator account.")); return; }
  let lastGroup = "";
  for (const s of SETTINGS_SECTIONS) {
    if (s.area !== scArea) continue;
    if (q && !scSectionMatches(s, scQueryTokens())) continue;
    if (!q && s.group !== lastGroup) {
      lastGroup = s.group;
      scNavEl.appendChild(app.mk("div", "sc-nav__group", s.group));
    }
    const b = document.createElement("button");
    b.type = "button";
    b.className = `sc-nav__item${s.id === scSection && !scIntegrationDetail ? " sc-nav__item--active" : ""}`;
    b.textContent = s.label;
    b.addEventListener("click", () => {
      scSection = s.id;
      scIntegrationDetail = null;
      document.body.classList.add("sc-detail-open");
      renderScNav();
      renderScContent();
    });
    scNavEl.appendChild(b);
  }
  if (q && scNavEl.children.length === 0) scNavEl.appendChild(app.mk("div", "studio__hint", "No matching settings — try “3D”, “zoom”, “units” or “voice”."));
}
export function scHead(title: string, desc: string): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "sc-head";
  const t = document.createElement("div");
  t.className = "sc-head__title";
  t.textContent = title;
  const d = document.createElement("div");
  d.className = "sc-head__desc";
  d.textContent = desc;
  wrap.append(t, d);
  return wrap;
}
function scRow(title: string, desc: string, control: HTMLElement): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "sc-row";
  const text = document.createElement("div");
  text.className = "sc-row__text";
  const t = document.createElement("div");
  t.className = "sc-row__title";
  t.textContent = title;
  const d = document.createElement("div");
  d.className = "sc-row__desc";
  d.textContent = desc;
  text.append(t, d);
  row.append(text, control);
  return row;
}
function scToggleRow(title: string, desc: string, get: () => boolean, set: (v: boolean) => void): HTMLLabelElement {
  const row = document.createElement("label");
  row.className = "sc-row sc-row--toggle";
  const text = document.createElement("div");
  text.className = "sc-row__text";
  const t = document.createElement("div");
  t.className = "sc-row__title";
  t.textContent = title;
  const d = document.createElement("div");
  d.className = "sc-row__desc";
  d.textContent = desc;
  text.append(t, d);
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = get();
  input.setAttribute("aria-label", title);
  input.addEventListener("change", () => set(input.checked));
  row.append(text, input);
  return row;
}
function scSelectRow<T extends string>(title: string, desc: string, options: Array<{ value: T; label: string }>, get: () => T, set: (v: T) => void): HTMLDivElement {
  const sel = document.createElement("select");
  sel.className = "form-field sc-select";
  sel.setAttribute("aria-label", title);
  for (const o of options) {
    const opt = document.createElement("option");
    opt.value = o.value;
    opt.textContent = o.label;
    sel.appendChild(opt);
  }
  sel.value = get();
  sel.addEventListener("change", () => set(sel.value as T));
  return scRow(title, desc, sel);
}
function scRangeRow(title: string, desc: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, fmt?: (v: number) => string): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "sc-range";
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min); input.max = String(max); input.step = String(step);
  input.value = String(get());
  input.setAttribute("aria-label", title);
  const val = document.createElement("span");
  val.className = "sc-range__val";
  val.textContent = fmt ? fmt(get()) : String(get());
  input.addEventListener("input", () => {
    const v = Number(input.value);
    val.textContent = fmt ? fmt(v) : String(v);
    set(v);
  });
  wrap.append(input, val);
  return scRow(title, desc, wrap);
}
export function scButton(title: string, label: string, kind: "primary" | "secondary", onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `button button--${kind} button--small`;
  b.textContent = label;
  b.title = title;
  b.addEventListener("click", onClick);
  return b;
}
function scResetRow(label: string, keys: Array<keyof app.AppSettings>, extra?: () => void): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "sc-row sc-row--reset";
  const text = document.createElement("div");
  text.className = "sc-row__text";
  const t = document.createElement("div");
  t.className = "sc-row__title";
  t.textContent = label;
  text.appendChild(t);
  const btn = scButton(label, "Reset section", "secondary", () => {
    app.showModal({
      title: "Reset section?",
      icon: "warn",
      body: `Reset ${label} to its defaults? This only affects these settings, not your places or drafts.`,
      actions: [{ label: "Reset", onClick: () => { app.resetSettingsSection(keys); extra?.(); renderScContent(); app.toast(`${label} reset to defaults.`); } }],
    });
  });
  wrap.append(text, btn);
  return wrap;
}
function setMapBooleanPref(key: "footprints" | "placeLabels" | "surveyPins" | "buildings3d" | "terrain" | "reducedDetail", value: boolean): void {
  if (key === "footprints") { app.setFootprintsVisible(value); app.mapPreferences.footprints = value; }
  else app.mapPreferences[key] = value;
  if (key === "buildings3d" && value) app.mapPreferences.reducedDetail = false;
  if (key === "terrain") app.setTerrain(value);
  if (key === "reducedDetail") app.map.setMaxZoom(20);
  if (key === "placeLabels") {
    app.setLayerGroupVisibility(["places-labels"], value);
    app.setLayerGroupVisibility(["survey-labels"], value && app.mapPreferences.surveyPins);
  }
  if (key === "surveyPins") {
    app.setLayerGroupVisibility(["survey-points"], value);
    app.setLayerGroupVisibility(["survey-labels"], value && app.mapPreferences.placeLabels);
  }
  app.applyFootprintVisibility();
  app.saveMapPreferences();
  app.syncModeButtons();
  app.syncLayerBar();
}
/* --- User Settings: Account & Notifications (new sections) ---------------- */
function renderScAccount(host: HTMLElement): void {
  host.appendChild(scHead("Account", app.API_URL ? "Your UNILORIN Maps account and sign-in session. Preferences in other User Settings sections are stored on this device." : "Local mode: no account is connected. Your preferences are stored only on this device."));
  if (!app.API_URL) {
    host.appendChild(app.mk("div", "studio__hint", "The backend (VITE_API_URL) is not configured, so there is no account to manage. Everything else in User Settings still works offline."));
    return;
  }
  if (app.serverUser) {
    const info = document.createElement("div");
    info.className = "sc-history";
    info.textContent = `${app.serverUser.email}${app.serverUser.name ? ` · ${app.serverUser.name}` : ""}\nRole: ${app.serverUser.role} · Experience: ${app.currentExperience}${app.serverUser.role === "administrator" ? " (Administrator Settings available)" : ""}`;
    host.appendChild(scRow("Profile", "Identity from your signed-in account (server-verified via /api/auth/me).", info));
    const wrap = document.createElement("div");
    wrap.className = "sc-inline";
    wrap.appendChild(scButton("Sign out", "Sign out", "secondary", () => {
      app.setServerToken(null);
      app.setServerUser(null);
      try { localStorage.removeItem(app.STUDIO_TOKEN_KEY); localStorage.removeItem(app.STUDIO_USER_KEY); } catch { /* optional */ }
      app.resetAccessState();
      try { app.renderStudioAuth(); } catch { /* studio not built yet */ }
      renderScContent();
      app.toast("Signed out. User Settings are back to device-only preferences.");
    }));
    host.appendChild(scRow("Session", "End this device's signed-in session. Your saved preferences and places stay on this device.", wrap));
  } else {
    const wrap = document.createElement("div");
    wrap.className = "sc-inline";
    wrap.appendChild(scButton("Sign in", "Sign in / Create account", "primary", () => app.openCommunitySignIn(() => renderScContent())));
    host.appendChild(scRow("Not signed in", "Sign in to connect accounts, contributions and moderation tied to your profile. Signing in is optional for local preferences.", wrap));
  }
  const pwNote = document.createElement("div");
  pwNote.className = "sc-history";
  pwNote.textContent = "Not available in-app yet — password changes and profile-photo management are not exposed by the backend. Administrator passwords are rotated by the project owner with server/scripts/create-admin.js.";
  host.appendChild(scRow("Password & authentication", "Password and authentication options.", pwNote));
  const hexNote = document.createElement("div");
  hexNote.className = "sc-history";
  hexNote.textContent = `Voice search works for visitors through their browser's built-in speech recognition when available (Chrome, Edge, Safari and current desktop browsers; some browsers send audio to their vendor's service unless a local model is installed). On this PC it can instead use the local Hex bridge at ${app.HEX_BRIDGE_URL}: start it with "npm run hex-bridge" (tools/hex-bridge.mjs). Keep the Hex app listening for fast (~1s) dictation — otherwise the slower file-transcription fallback is used.`;
  const hexCheck = scButton("Check Hex bridge", "Check bridge", "secondary", () => {
    void fetch(`${app.HEX_BRIDGE_URL}/health`)
      .then(async (r) => {
        const j = (await r.json().catch(() => null)) as { ok?: boolean; version?: string; error?: string } | null;
        app.toast(r.ok && j?.ok ? `Hex bridge connected (hex ${j.version ?? "?"}) — voice buttons are ready.` : `Hex bridge problem: ${j?.error ?? `HTTP ${r.status}`}`);
      })
      .catch(() => app.toast(app.hexBridgeHint()));
  });
  const hexWrap = document.createElement("div");
  hexWrap.append(hexNote, hexCheck);
  host.appendChild(scRow("Voice input", "Voice search and typing via this browser's speech service; local Hex bridge on this PC when running.", hexWrap));
}
function renderScNotifications(host: HTMLElement): void {
  host.appendChild(scHead("Notifications", "Device-level notification preferences. UNILORIN Maps has no push service — these stored preferences control in-app announcements and contribution prompts on this device."));
  host.appendChild(scToggleRow("Updates & announcements", "Show in-app announcements about map data and features.", () => app.appSettings.notifAnnouncements, (v) => app.updateSetting("notifAnnouncements", v)));
  host.appendChild(scToggleRow("Review & contribution notifications", "In-app prompts about your reviews, ratings and place contributions.", () => app.appSettings.notifReviews, (v) => app.updateSetting("notifReviews", v)));
  host.appendChild(scResetRow("Notifications", ["notifAnnouncements", "notifReviews"]));
}
/* --- Administrator Settings sections (administrators only) ---------------- */
function renderScAdminOverview(host: HTMLElement): void {
  host.appendChild(scHead("Administration", "Administrator account, roles, permissions and access control. Every change here is enforced again by the backend permission checks."));
  const info = document.createElement("div");
  info.className = "sc-history";
  info.textContent = app.serverUser ? `${app.serverUser.email} · role ${app.serverUser.role} · experience ${app.currentExperience}\nPermissions: ${[...app.currentPermissions].sort().join(", ") || "(none loaded)"}` : "No administrator session loaded.";
  host.appendChild(scRow("Signed-in administrator", "Roles and permissions currently granted to this account.", info));
  const wrap = document.createElement("div");
  wrap.className = "sc-inline";
  wrap.append(
    scButton("Open Admin Overview dashboard", "Admin Overview", "primary", () => { app.closeSettingsUI(); app.showView("admin"); }),
    scButton("Manage users and roles", "User Management", "secondary", () => { app.closeSettingsUI(); app.showView("admin-users"); }),
    scButton("Open Map Studio", "Open Map Studio", "secondary", () => { app.closeSettingsUI(); app.showView("studio"); }),
  );
  host.appendChild(scRow("Administration tools", "Platform status, user/role management and the geographic editor.", wrap));
}
function renderScAdminMap(host: HTMLDivElement | HTMLElement): void {
  host.appendChild(scHead("Map Configuration", "Effective map providers, campus extent and rendering configuration. Provider endpoints are build-time settings (VITE_*_URL) — secrets are never shown here."));
  const info = document.createElement("div");
  info.className = "sc-history";
  const layers = [
    `3D buildings: ${app.mapPreferences.buildings3d && !app.mapPreferences.reducedDetail ? "on" : "off"}`,
    `Terrain: ${app.mapPreferences.terrain ? "on" : "off"}`,
    `Footprints: ${app.mapPreferences.footprints ? "on" : "off"}`,
    `Place labels: ${app.mapPreferences.placeLabels ? "on" : "off"}`,
    `Survey pins: ${app.mapPreferences.surveyPins ? "on" : "off"}`,
    `Reduced detail: ${app.mapPreferences.reducedDetail ? "on" : "off"}`,
  ].join(" · ");
  info.textContent = `Campus extent (OSM discovery bbox): ${app.OSM_BBOX}\nBasemap: OpenFreeMap vector styles · Imagery: Esri World Imagery (${import.meta.env.VITE_ARCGIS_KEY ? "referer-restricted key configured" : "public endpoint"}) and Stadia Alidade Satellite (${import.meta.env.VITE_STADIA_API_KEY ? "key configured" : "domain auth, localhost keyless"}) · Terrain: AWS Terrain Tiles DEM\nRouting: OSRM foot/car · Geocoding: Photon · Elevation: OpenTopoData-compatible (backend proxy)\nLayers on this device: ${layers}`;
  host.appendChild(scRow("Effective configuration", "Live renderer/provider summary for this deployment.", info));
  const wrap = document.createElement("div");
  wrap.className = "sc-inline";
  wrap.append(
    scButton("Per-user default zoom, tilt and layers live in User Settings", "Open User Map Preferences", "secondary", () => openSettingsCentre("map", "user")),
    scButton("Endpoint health and tests", "Open Integrations & APIs", "secondary", () => { scSection = "geoservices"; renderScContent(); }),
  );
  host.appendChild(scRow("Related settings", `Default zoom ${app.appSettings.defaultZoom.toFixed(1)} · default tilt ${Math.round(app.appSettings.defaultPitch)}° are per-device user preferences, not platform defaults.`, wrap));
}
function renderScCategories(host: HTMLElement): void {
  host.appendChild(scHead("Categories & Places", "Live inventory of the place taxonomy in the current dataset. Categories are versioned with the geographic data (GeoJSON + app taxonomy); counts below are computed from the loaded places."));
  const counts = new Map<string, number>();
  for (const p of app.places) {
    const c = (p.properties.category || "other").toString();
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const box = document.createElement("div");
  box.className = "sc-history";
  box.textContent = counts.size ? [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c}: ${n}`).join("\n") : "No places loaded yet.";
  host.appendChild(scRow("Place categories", `${app.places.length} places across ${counts.size} categories in the live dataset.`, box));
  const kinds = new Map<string, number>();
  for (const f of app.studioFeatures) kinds.set(f.kind, (kinds.get(f.kind) ?? 0) + 1);
  const kindBox = document.createElement("div");
  kindBox.className = "sc-history";
  kindBox.textContent = kinds.size ? [...kinds.entries()].map(([k, n]) => `${k}: ${n}`).join(" · ") : "Studio draft is empty.";
  host.appendChild(scRow("Feature metadata (Studio draft)", "Feature kinds currently in the Map Studio draft.", kindBox));
}
function renderScMedia(host: HTMLElement): void {
  host.appendChild(scHead("Media Management", "Community photos/videos are moderation-gated server-side: uploads are validated by magic bytes, stripped of EXIF/GPS, and only served publicly after approval. Storage limits are server environment settings and are never shown here."));
  const box = document.createElement("div");
  box.className = "sc-history";
  box.textContent = app.API_URL ? "Loading moderation counts…" : "Backend not configured (local mode) — media moderation needs the API.";
  host.appendChild(scRow("Pending moderation", "Live counts from /api/admin/stats (developer.access permission).", box));
  if (app.API_URL) {
    void (async () => {
      try {
        const res = await app.studioApiFetch("/api/admin/stats");
        if (!res.ok) { box.textContent = `Moderation counts unavailable (HTTP ${res.status}).`; return; }
        const s = (await res.json().catch(() => null)) as { moderation?: { pendingMedia?: number; pendingSubmissions?: number; pendingReviews?: number; pendingReports?: number } } | null;
        const m = s?.moderation;
        box.textContent = m ? `Pending media: ${m.pendingMedia ?? 0} · submissions: ${m.pendingSubmissions ?? 0} · reviews: ${m.pendingReviews ?? 0} · reports: ${m.pendingReports ?? 0}` : "Moderation counts unavailable.";
      } catch { box.textContent = "Moderation counts unavailable (network error)."; }
    })();
  }
  const wrap = document.createElement("div");
  wrap.className = "sc-inline";
  wrap.appendChild(scButton("Open moderation queue", "Open moderation queue", "primary", () => { app.closeSettingsUI(); app.openModerationQueue(); }));
  host.appendChild(scRow("Moderation queue", "Approve/reject media, reviews, suggested edits and place submissions.", wrap));
}
function renderScSecurity(host: HTMLElement): void {
  host.appendChild(scHead("Security & Audit", "Administrative activity log from the backend audit table (audit.view permission). Authentication events, permission changes and publishing actions are recorded server-side."));
  const permBox = document.createElement("div");
  permBox.className = "sc-history";
  permBox.textContent = `Your permissions: ${[...app.currentPermissions].sort().join(", ") || "(none loaded)"}`;
  host.appendChild(scRow("Access control", "Permissions the backend granted this administrator session.", permBox));
  const auditBox = document.createElement("div");
  auditBox.className = "sc-history";
  auditBox.textContent = app.API_URL ? "Loading audit log…" : "Backend not configured (local mode) — no server audit log.";
  const refreshWrap = document.createElement("div");
  refreshWrap.className = "sc-inline";
  refreshWrap.appendChild(scButton("Refresh audit log", "Refresh", "secondary", () => renderScContent()));
  const auditRow = scRow("Audit log", "Most recent administrative events (newest first).", refreshWrap);
  auditRow.appendChild(auditBox);
  host.appendChild(auditRow);
  if (app.API_URL) {
    void (async () => {
      try {
        const res = await app.studioApiFetch("/api/audit");
        if (!res.ok) { auditBox.textContent = `Audit log unavailable (HTTP ${res.status}) — requires the audit.view permission.`; return; }
        const data = (await res.json().catch(() => null)) as { audit?: Array<{ actor_email?: string; action?: string; detail?: string; created_at?: string }> } | null;
        const rows = data?.audit ?? [];
        auditBox.textContent = rows.length ? rows.slice(0, 20).map((r) => `${(r.created_at ?? "").slice(0, 16).replace("T", " ")} · ${r.actor_email ?? "?"} · ${r.action ?? "?"}${r.detail ? ` — ${r.detail}` : ""}`).join("\n") : "No audit events recorded yet.";
      } catch { auditBox.textContent = "Audit log unavailable (network error)."; }
    })();
  }
}
function renderScGeneral(host: HTMLElement): void {
  host.appendChild(scHead("General", "Core preferences for UNILORIN Maps. Changes save automatically."));
  host.appendChild(scSelectRow("Theme", "Dark, light, or follow your device setting.", [
    { value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "System" },
  ], () => app.appSettings.theme, (v) => app.updateSetting("theme", v)));
  host.appendChild(scSelectRow("Distance units", "Used in search distances, routes and place details.", [
    { value: "metric", label: "Kilometres / metres" }, { value: "imperial", label: "Miles / feet" },
  ], () => app.appSettings.units, (v) => app.updateSetting("units", v)));
  host.appendChild(scSelectRow("Landing page", "Where the app opens on start (applies on next reload).", [
    { value: "home", label: "Home (map)" }, { value: "search", label: "Search" }, { value: "places", label: "Places" },
  ], () => app.appSettings.landingPage, (v) => app.updateSetting("landingPage", v)));
  const langSel = document.createElement("select");
  langSel.className = "form-field sc-select";
  langSel.disabled = true;
  langSel.innerHTML = `<option value="en">English</option>`;
  langSel.title = "Additional languages are not available yet";
  host.appendChild(scRow("Language", "English is currently the only supported interface language.", langSel));
  const profileSel = document.createElement("select");
  profileSel.className = "form-field sc-select";
  profileSel.setAttribute("aria-label", "Settings profile");
  const profileNames = [...Object.keys(app.BUILTIN_PROFILES), ...app.loadCustomProfiles().map((p) => p.name)];
  for (const name of profileNames) {
    const o = document.createElement("option");
    o.value = name;
    o.textContent = name;
    profileSel.appendChild(o);
  }
  const applyBtn = scButton("Apply profile", "Apply", "primary", () => {
    const name = profileSel.value;
    const patch = app.BUILTIN_PROFILES[name] ?? app.loadCustomProfiles().find((p) => p.name === name)?.settings;
    if (!patch) { app.toast("Profile not found."); return; }
    app.applySettingsProfile(patch);
    if (name === "Navigation") { app.setDirMode(app.appSettings.navPreferredMode); }
    renderScContent();
    app.toast(`Profile "${name}" applied.`);
  });
  const profileWrap = document.createElement("div");
  profileWrap.className = "sc-inline";
  profileWrap.append(profileSel, applyBtn);
  host.appendChild(scRow("Configuration profile", "Switch a bundle of settings at once (Navigation / Surveying / Low Performance / Developer).", profileWrap));
  const saveProfileBtn = scButton("Save custom profile", "Save current as profile…", "secondary", () => {
    const name = window.prompt("Profile name (unique):", "My profile")?.trim();
    if (!name) return;
    const list = app.loadCustomProfiles().filter((p) => p.name !== name);
    list.push({ name, settings: { ...app.appSettings } });
    app.saveCustomProfiles(list);
    app.toast(`Profile "${name}" saved.`);
    renderScContent();
  });
  host.appendChild(scRow("Custom profiles", "Snapshot the current settings under your own name.", saveProfileBtn));
  const backupWrap = document.createElement("div");
  backupWrap.className = "sc-inline";
  backupWrap.append(
    scButton("Export settings backup", "Export backup", "secondary", exportSettingsBackup),
    scButton("Import settings backup", "Import backup", "secondary", () => settingsBackupInput?.click()),
  );
  host.appendChild(scRow("Settings backup", "Download/import your preferences as JSON. Secrets and tokens are never included.", backupWrap));
  host.appendChild(scResetRow("General", ["theme", "units", "landingPage", "language"]));
}
const settingsBackupInput = document.createElement("input");
settingsBackupInput.type = "file";
settingsBackupInput.accept = ".json,application/json";
settingsBackupInput.hidden = true;
settingsBackupInput.addEventListener("change", async () => {
  const file = settingsBackupInput.files?.[0];
  settingsBackupInput.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text()) as { settings?: Partial<app.AppSettings>; profiles?: app.SettingsProfile[] };
    if (!data.settings || typeof data.settings !== "object") throw new Error("No settings found in that file.");
    const allowed = Object.keys(app.DEFAULT_SETTINGS) as Array<keyof app.AppSettings>;
    const patch: Partial<app.AppSettings> = {};
    for (const k of allowed) if (k in data.settings) (patch as Record<string, unknown>)[k] = (data.settings as Record<string, unknown>)[k];
    app.applySettingsProfile(patch);
    if (Array.isArray(data.profiles)) app.saveCustomProfiles(data.profiles);
    renderScContent();
    app.toast("Settings backup imported.");
  } catch (err) {
    app.toast(err instanceof Error ? `Import failed: ${err.message}` : "Import failed: invalid backup file.");
  }
});
document.body.appendChild(settingsBackupInput);
function exportSettingsBackup(): void {
  const payload = JSON.stringify({ app: "unilorin-maps", version: 1, exportedAt: new Date().toISOString(), settings: app.appSettings, profiles: app.loadCustomProfiles() }, null, 1);
  app.downloadTextFile(`unilorin-settings-${new Date().toISOString().slice(0, 10)}.json`, payload, "application/json");
  app.toast("Settings backup downloaded (no secrets included).");
}
function renderScMap(host: HTMLElement): void {
  host.appendChild(scHead("Map & Display", "Everything here drives the live MapLibre renderer immediately."));
  host.appendChild(scToggleRow("3D buildings", "Extruded building geometry (Overture/OSM footprints + named places).", () => app.mapPreferences.buildings3d && !app.mapPreferences.reducedDetail, (v) => { setMapBooleanPref("buildings3d", v); if (v && !app.isSatellite) app.map.easeTo({ pitch: 55, duration: 500 }); }));
  host.appendChild(scToggleRow("Terrain elevation", "DEM terrain shading from AWS Terrain Tiles (separate from imagery).", () => app.mapPreferences.terrain, (v) => setMapBooleanPref("terrain", v)));
  host.appendChild(scToggleRow("Building footprints", "Flat footprint fills under the 3D extrusions.", () => app.footprintsVisible, (v) => setMapBooleanPref("footprints", v)));
  host.appendChild(scToggleRow("Place labels", "Name labels for campus places.", () => app.mapPreferences.placeLabels, (v) => setMapBooleanPref("placeLabels", v)));
  host.appendChild(scToggleRow("Survey pins", "Your contributed/saved places layer.", () => app.mapPreferences.surveyPins, (v) => setMapBooleanPref("surveyPins", v)));
  host.appendChild(scToggleRow("Reduced-detail mode", "Disables 3D extrusions and heavy detail for weaker devices — zoom stays full.", () => app.mapPreferences.reducedDetail, (v) => setMapBooleanPref("reducedDetail", v)));
  host.appendChild(scRangeRow("Default zoom", "Applied now and used as the opening zoom.", 12, 19, 0.5, () => app.appSettings.defaultZoom, (v) => { app.updateSetting("defaultZoom", v); app.map.setZoom(v); }, (v) => v.toFixed(1)));
  host.appendChild(scRangeRow("Default tilt", "Opening pitch in degrees (0 = top-down, 75 = oblique).", 0, 75, 1, () => app.appSettings.defaultPitch, (v) => { app.updateSetting("defaultPitch", v); app.map.easeTo({ pitch: v, duration: 400 }); }, (v) => `${Math.round(v)}°`));
  host.appendChild(scRangeRow("Imagery opacity", "Satellite imagery transparency (active Esri or Stadia layer).", 0.2, 1, 0.05, () => app.appSettings.imageryOpacity, (v) => app.updateSetting("imageryOpacity", v), (v) => `${Math.round(v * 100)}%`));
  host.appendChild(scSelectRow("Coordinates", "Status-bar coordinate format.", [
    { value: "decimal", label: "Decimal degrees" }, { value: "dms", label: "Degrees · minutes · seconds" },
  ], () => app.appSettings.coordinateDisplay, (v) => { app.updateSetting("coordinateDisplay", v); app.updateStatusBar(); }));
  host.appendChild(scToggleRow("Map rotation", "Allow rotating the map (right-drag / trackpad).", () => app.appSettings.rotationEnabled, (v) => app.updateSetting("rotationEnabled", v)));
  const modeWrap = document.createElement("div");
  modeWrap.className = "sc-inline";
  modeWrap.append(
    scButton("Street map", "Map", "secondary", () => app.roadButton.click()),
    scButton("Satellite imagery (Esri)", "Esri", "secondary", () => app.setBasemapMode("esri")),
    scButton("Stadia Alidade Satellite", "Stadia", "secondary", () => app.setBasemapMode("stadia")),
    scButton("Terrain", "Terrain", "secondary", () => app.terrainButton.click()),
    scButton("3D buildings", "3D", "primary", () => app.threeDButton.click()),
  );
  host.appendChild(scRow("Base style", "Switch the live basemap now (OpenFreeMap vector, Esri or Stadia imagery, DEM terrain). Stadia production domains must be registered in the Stadia dashboard.", modeWrap));
  const offlineDesc = document.createElement("div");
  offlineDesc.className = "sc-history";
  offlineDesc.textContent = "Checking downloaded tiles…";
  const refreshOfflineStatus = (): void => {
    void app.offlinePackStatus().then((s) => {
      const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;
      offlineDesc.textContent = `${s.tileEntries.toLocaleString()} map tiles stored locally${s.quota ? ` · ${mb(s.usage)} used of ${mb(s.quota)} storage quota` : ""}.`;
    }).catch(() => { offlineDesc.textContent = "Offline storage unavailable in this browser."; });
  };
  const offlineWrap = document.createElement("div");
  offlineWrap.className = "sc-inline";
  const downloadPack = (kind: "vector" | "satellite", btn: HTMLButtonElement): void => {
    btn.disabled = true;
    const label = btn.textContent ?? "";
    void app.downloadOfflinePack(kind, (done, total) => { btn.textContent = `Downloading ${done}/${total}…`; })
      .then((r) => {
        app.toast(r.failed ? `Offline pack: ${r.cached}/${r.total} tiles saved (${r.failed} failed — check connection and retry).` : `Offline pack ready: ${r.cached} tiles saved. The campus map now works without network.`);
        refreshOfflineStatus();
      })
      .catch((e) => app.toast(e instanceof Error ? e.message : "Offline download failed."))
      .finally(() => { btn.disabled = false; btn.textContent = label; });
  };
  const vectorBtn = scButton("Download campus vector map tiles (z12–14, small) for offline use", "Vector pack", "secondary", () => downloadPack("vector", vectorBtn));
  const satelliteBtn = scButton("Download campus satellite imagery tiles (z14–16, larger) for offline use", "Satellite pack", "secondary", () => downloadPack("satellite", satelliteBtn));
  offlineWrap.append(vectorBtn, satelliteBtn);
  const offlineRow = scRow("Offline campus pack", "Download campus map tiles to this device so the whole map — roads, labels, places and 3D buildings — works with no network. Vector is small; satellite is larger.", offlineWrap);
  const offlineRowDesc = offlineRow.querySelector<HTMLElement>(".sc-row__desc");
  if (offlineRowDesc) offlineRowDesc.replaceChildren(offlineDesc);
  host.appendChild(offlineRow);
  refreshOfflineStatus();
  host.appendChild(scRow("Hard refresh & optimize", "Scan for the newest deployed build, clear the offline cache/service worker and reload — use when the app feels stuck, slow or out of date.", scButton("Hard refresh now", "Hard refresh", "primary", () => { void app.hardRefreshApp(); })));
  host.appendChild(scResetRow("Map & Display", ["defaultZoom", "defaultPitch", "imageryOpacity", "coordinateDisplay", "rotationEnabled"], () => {
    app.mapPreferences.buildings3d = true; app.mapPreferences.terrain = false; app.mapPreferences.footprints = false;
    app.mapPreferences.placeLabels = true; app.mapPreferences.surveyPins = true; app.mapPreferences.reducedDetail = false;
    app.setFootprintsVisible(false);
    app.map.setMaxZoom(20);
    app.setTerrain(false);
    app.applyFootprintVisibility();
    app.setLayerGroupVisibility(["places-labels"], true);
    app.setLayerGroupVisibility(["survey-labels"], true);
    app.setLayerGroupVisibility(["survey-points"], true);
    app.saveMapPreferences();
    app.syncModeButtons();
    app.syncLayerBar();
  }));
}
function renderScNavigation(host: HTMLElement): void {
  host.appendChild(scHead("Navigation", "Internal routing only — OSRM over OpenStreetMap data, rendered on this map."));
  host.appendChild(scSelectRow("Preferred travel mode", "Default for new directions (you can still switch per-route).", [
    { value: "foot", label: "Walking" }, { value: "car", label: "Driving" },
  ], () => app.appSettings.navPreferredMode, (v) => {
    app.updateSetting("navPreferredMode", v);
    app.setDirMode(v);
    for (const [m, btn] of Object.entries(app.modeButtons)) btn.classList.toggle("segmented__btn--active", m === v);
  }));
  host.appendChild(scToggleRow("Route alternatives", "Ask the routing engine for alternatives when available.", () => app.appSettings.navAlternatives, (v) => app.updateSetting("navAlternatives", v)));
  host.appendChild(scToggleRow("Automatic rerouting", "Recalculate when live GPS drifts more than 50 m off-route.", () => app.appSettings.navAutoReroute, (v) => app.updateSetting("navAutoReroute", v)));
  host.appendChild(scToggleRow("Voice guidance", "Speak turn instructions aloud during live navigation (device TTS).", () => app.appSettings.navVoice, (v) => { app.updateSetting("navVoice", v); app.setLastSpokenInstruction(""); }));
  host.appendChild(scRangeRow("Route line weight", "Thickness of the active route line on the map.", 2, 10, 1, () => app.appSettings.navRouteWidth, (v) => app.updateSetting("navRouteWidth", v)));
  host.appendChild(scRangeRow("Arrival radius", "Distance from destination that counts as arrived.", 10, 150, 5, () => app.appSettings.navArrivalRadiusM, (v) => app.updateSetting("navArrivalRadiusM", v), (v) => `${Math.round(v)} m`));
  host.appendChild(scSelectRow("Default starting point", "Used when directions open without a chosen start.", [
    { value: "campus", label: "Campus centre" }, { value: "gps", label: "My location (GPS)" },
  ], () => app.appSettings.navDefaultStart, (v) => app.updateSetting("navDefaultStart", v)));
  const history = app.loadNavHistory();
  const histWrap = document.createElement("div");
  histWrap.className = "sc-inline";
  histWrap.appendChild(scButton("Clear navigation history", "Clear history", "secondary", () => {
    try { localStorage.removeItem(app.NAV_HISTORY_KEY); } catch { /* optional */ }
    renderScContent();
    app.toast("Navigation history cleared.");
  }));
  const histBox = document.createElement("div");
  histBox.className = "sc-history";
  if (history.length === 0) histBox.textContent = "No completed navigations recorded yet.";
  else for (const h of history.slice(0, 6)) histBox.appendChild(app.mk("div", "saved-place__category", `${h.dest} · ${app.fmtRouteDistance(h.distanceM)} · ${h.at.slice(0, 10)}`));
  const histRow = scRow("Navigation history", app.appSettings.privacySaveNavHistory ? "Completed trips are recorded on this device." : "Recording is off (Privacy settings).", histWrap);
  histRow.appendChild(histBox);
  host.appendChild(histRow);
  host.appendChild(scResetRow("Navigation", ["navPreferredMode", "navAlternatives", "navAutoReroute", "navVoice", "navRouteWidth", "navArrivalRadiusM", "navDefaultStart"]));
}
function renderScStudio(host: HTMLElement): void {
  host.appendChild(scHead("Map Studio", "Defaults for the integrated editor. Changes apply to the live editing session."));
  host.appendChild(scSelectRow("Default tool", "Tool active when Studio opens.", [
    { value: "select", label: "Select" }, { value: "place", label: "Place" }, { value: "building", label: "Building" },
    { value: "road", label: "Road" }, { value: "path", label: "Footpath" }, { value: "edit", label: "Edit vertices" }, { value: "delete", label: "Delete" },
  ], () => app.appSettings.studioDefaultTool, (v) => app.updateSetting("studioDefaultTool", v)));
  host.appendChild(scToggleRow("Vertex snapping", "Snap new points to nearby vertices and segments while drawing.", () => app.appSettings.studioSnap, (v) => app.updateSetting("studioSnap", v)));
  host.appendChild(scRangeRow("Snap tolerance", "How close (in screen pixels) a click must be to snap.", 4, 40, 1, () => app.appSettings.studioSnapTolerancePx, (v) => app.updateSetting("studioSnapTolerancePx", v), (v) => `${Math.round(v)} px`));
  host.appendChild(scToggleRow("Autosave drafts", "Persist the Studio draft on every change (localStorage).", () => app.appSettings.studioAutosave, (v) => app.updateSetting("studioAutosave", v)));
  host.appendChild(scRangeRow("Undo history limit", "Number of undo steps kept per session.", 10, 200, 10, () => app.appSettings.studioUndoLimit, (v) => app.updateSetting("studioUndoLimit", v)));
  host.appendChild(scSelectRow("Coordinate precision", "Decimal places for coordinates in the status bar.", [
    { value: "4", label: "4 (~11 m)" }, { value: "5", label: "5 (~1 m)" }, { value: "6", label: "6 (~0.1 m)" }, { value: "7", label: "7 (~0.01 m)" },
  ], () => String(Math.max(4, Math.min(7, app.appSettings.studioCoordPrecision))), (v) => app.updateSetting("studioCoordPrecision", Number(v))));
  host.appendChild(scToggleRow("Review before publishing", "Show the Save changes dialog (changes + any errors) before saving Studio changes to the app. Off = publish immediately, validation errors still block.", () => app.appSettings.studioPublishConfirm, (v) => app.updateSetting("studioPublishConfirm", v)));
  host.appendChild(scSelectRow("Editor density", "Spacing of Studio panels.", [
    { value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" },
  ], () => app.appSettings.studioDensity, (v) => app.updateSetting("studioDensity", v)));
  const openBtn = scButton("Open Map Studio", "Open Map Studio", "primary", () => { app.closeSettingsUI(); app.showView("studio"); });
  host.appendChild(scRow("Editor", "Jump straight into the editor.", openBtn));
  host.appendChild(scResetRow("Map Studio", ["studioDefaultTool", "studioSnap", "studioSnapTolerancePx", "studioAutosave", "studioUndoLimit", "studioCoordPrecision", "studioPublishConfirm", "studioDensity"]));
}
/* INTEGRATIONS-UI-BEGIN (replaced/extended in the integrations batch) */

let integrationCatalogCache: { configured: Record<string, boolean>; services: Record<string, string[]>; missingEnv?: Record<string, string[]> } | null = null;
let integrationConnectionsCache: IntegrationConnectionView[] = [];
const networkLog: Array<{ at: string; label: string; status: string }> = [];
export function scNetLog(label: string, status: string): void {
  networkLog.unshift({ at: new Date().toISOString(), label, status });
  if (networkLog.length > 30) networkLog.pop();
}
async function fetchIntegrationState(): Promise<void> {
  if (!app.API_URL || !app.serverToken) { integrationCatalogCache = null; integrationConnectionsCache = []; return; }
  try {
    const catRes = await app.apiFetch("/api/integrations/catalog");
    if (catRes.ok) integrationCatalogCache = await catRes.json() as typeof integrationCatalogCache;
    scNetLog("GET /api/integrations/catalog", String(catRes.status));
    const listRes = await app.apiFetch("/api/integrations");
    if (listRes.ok) {
      const data = await listRes.json() as { connections?: IntegrationConnectionView[] };
      integrationConnectionsCache = data.connections ?? [];
    }
    scNetLog("GET /api/integrations", String(listRes.status));
  } catch { /* offline states rendered by caller */ }
}
function renderIntegrationsSection(host: HTMLElement): void {
  host.appendChild(scHead("Connected Accounts", "Your connected external services, stored per user on the backend. Connect external services securely. UNILORIN Maps always remains its own map — integrations never replace the renderer or navigation."));
  const box = app.mk("div", "", "");
  box.id = "integrationsBody";
  box.innerHTML = `<div class="studio__hint">Loading provider catalogue…</div>`;
  host.appendChild(box);
  void (async () => {
    await fetchIntegrationState();
    renderIntegrationsCatalog(box);
  })();
}
function renderIntegrationsCatalog(host: HTMLElement): void {
  host.replaceChildren();
  const connected = (p: string, s: string) => integrationConnectionsCache.find((c) => c.provider === p && c.service === s);
  const categories: Array<IntegrationProviderUI["category"]> = ["Accounts and Identity", "Cloud Storage", "Mapping and Geographic Data", "Communication", "Productivity", "Developer Services"];
  for (const category of categories) {
    const inCategory = INTEGRATION_PROVIDERS_UI.filter((p) => p.category === category);
    if (inCategory.length === 0) continue;
    host.appendChild(app.mk("div", "panel-section-title", category));
    for (const provider of inCategory) {
    const card = document.createElement("div");
    card.className = "integration-card";
    const head = document.createElement("div");
    head.className = "integration-card__head";
    const logo = document.createElement("span");
    logo.className = "integration-card__logo";
    logo.textContent = provider.monogram;
    logo.style.background = provider.color;
    const titles = document.createElement("div");
    titles.className = "integration-card__titles";
    titles.innerHTML = `<div class="integration-card__name"></div><div class="integration-card__desc"></div>`;
    const nm = titles.querySelector(".integration-card__name");
    if (nm) nm.textContent = provider.name;
    const ds = titles.querySelector(".integration-card__desc");
    if (ds) ds.textContent = provider.tagline;
    const statusSvc = provider.services[0];
    const conn = statusSvc ? connected(provider.id, statusSvc.id) : undefined;
    let configured = integrationCatalogCache?.configured?.[provider.id] ?? provider.builtin;
    if (provider.id === "esri") configured = Boolean(import.meta.env.VITE_ARCGIS_KEY);
    if (provider.id === "stadia") configured = Boolean(import.meta.env.VITE_STADIA_API_KEY);
    const status = integrationStatusOf(provider, conn, configured);
    const pill = document.createElement("span");
    pill.className = `integration-status integration-status--${status.tone}`;
    pill.textContent = status.label;
    head.append(logo, titles, pill);
    card.appendChild(head);
    const caps = document.createElement("div");
    caps.className = "integration-card__caps";
    caps.textContent = provider.services.map((s) => s.label).join(" · ");
    card.appendChild(caps);
    const actions = document.createElement("div");
    actions.className = "integration-card__actions";
    const detailBtn = scButton("Open details", "Configure", "secondary", () => {
      scIntegrationDetail = provider.id;
      document.body.classList.add("sc-detail-open");
      renderScContent();
    });
    actions.appendChild(detailBtn);
    if (!provider.builtin) {
      if (conn) {
        actions.appendChild(scButton("Disconnect", "Disconnect", "secondary", () => void integrationDisconnect(provider.id, statusSvc.id, false)));
      } else {
        const connectBtn = scButton("Connect", "Connect", "primary", () => connectIntegration(provider.id, statusSvc.id));
        if (!configured) connectBtn.disabled = true;
        actions.appendChild(connectBtn);
      }
    } else {
      const testBtn = scButton("Test service", "Test", "secondary", () => void testBuiltinIntegration(provider.id));
      actions.appendChild(testBtn);
    }
    card.appendChild(actions);
    if (conn?.lastOkAt) card.appendChild(app.mk("div", "studio__hint", `Last successful connection ${conn.lastOkAt.slice(0, 16).replace("T", " ")}${conn.email ? ` · ${conn.email}` : ""}`));
    if (conn?.lastError) card.appendChild(app.mk("div", "integration-card__error", conn.lastError));
    host.appendChild(card);
    }
  }
  if (!app.API_URL) host.appendChild(app.mk("div", "studio__hint", "Backend not configured (VITE_API_URL unset): OAuth providers show as awaiting configuration. Local mode remains fully functional."));
  else if (!app.serverToken) host.appendChild(app.mk("div", "studio__hint", "Sign in from User Settings → Account (or the Map Studio header) to connect accounts. Connections are stored per user on the backend; tokens never reach this page's JavaScript storage beyond your session token."));
}
type IntegrationProviderUI = IntegrationProviderDef;
const INTEGRATION_PROVIDERS_UI = INTEGRATION_PROVIDERS;
function integrationStatusOf(provider: IntegrationProviderUI, conn: IntegrationConnectionView | undefined, configured: boolean): { label: string; tone: string } {
  const health = provider.id === "esri" || provider.id === "stadia" || provider.id === "openstreetmap" || provider.id === "osrm-local" ? loadServiceHealth(provider.id) : undefined;
  const hasAnyGoogle = provider.id === "google" ? integrationConnectionsCache.some((c) => c.provider === "google") : false;
  return deriveProviderStatus(provider, conn, configured, health, hasAnyGoogle);
}
async function connectIntegration(provider: string, service: string): Promise<void> {
  if (!app.API_URL) { app.toast("Backend not configured. Set VITE_API_URL (see README) to connect accounts."); return; }
  if (!app.serverToken) { app.toast("Sign in first (Map Studio header), then connect."); return; }
  try {
    // A top-level browser redirect cannot send the Authorization header, so
    // mint a one-time handoff code via the authenticated API first.
    const res = await app.apiFetch(`/api/integrations/${provider}/${service}/handoff`, { method: "POST" });
    const data = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
    if (!res.ok || !data?.url) throw new Error(data?.error || `HTTP ${res.status}`);
    window.location.href = data.url;
  } catch (err) {
    app.toast(err instanceof Error ? `Could not start connection: ${err.message}` : "Could not start connection. Is the backend running?");
  }
}
async function integrationDisconnect(provider: string, service: string, revoke: boolean): Promise<void> {
  if (!app.API_URL || !app.serverToken) return;
  try {
    const res = await app.apiFetch(`/api/integrations/${provider}/${service}${revoke ? "?revoke=1" : ""}`, { method: "DELETE" });
    scNetLog(`DELETE integration ${provider}/${service}`, String(res.status));
    if (res.ok) app.toast(revoke ? "Revoked and disconnected." : "Disconnected.");
    else app.toast("Disconnect failed — backend returned an error.");
  } catch { app.toast("Disconnect failed — backend unreachable."); }
  await fetchIntegrationState();
  renderScContent();
}
export async function testBuiltinIntegration(provider: string): Promise<void> {
  const finish = (ok: boolean, detail: string) => {
    saveServiceHealth(provider, { state: ok ? "ok" : "error", at: new Date().toISOString(), detail });
    app.toast(detail);
    renderScContent();
  };
  try {
    if (provider === "esri") {
      const key = (import.meta.env.VITE_ARCGIS_KEY as string | undefined) || "";
      if (!key) { finish(false, "Esri: API key missing (VITE_ARCGIS_KEY unset) — awaiting configuration."); return; }
      const url = `https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/14/7804/8404?token=${key}`;
      const r = await fetch(url);
      scNetLog("Esri tile test", String(r.status));
      finish(r.ok, r.ok ? "Esri World Imagery verified (tile HTTP 200)." : `Esri tile HTTP ${r.status} — check the key is valid and this origin is referer-allowed in the Esri dashboard.`);
      return;
    }
    if (provider === "stadia") {
      const key = (import.meta.env.VITE_STADIA_API_KEY as string | undefined) || "";
      const query = key ? `?api_key=${encodeURIComponent(key)}` : "";
      const url = `https://tiles.stadiamaps.com/data/imagery/14/8404/7804.jpg${query}`;
      const r = await fetch(url);
      scNetLog("Stadia tile test", String(r.status));
      finish(
        r.ok,
        r.ok
          ? "Stadia Alidade Satellite verified (tile HTTP 200)."
          : r.status === 401 || r.status === 403
            ? `Stadia tile HTTP ${r.status} — this origin is not authorised. Add it in the Stadia dashboard (or set VITE_STADIA_API_KEY).`
            : `Stadia tile HTTP ${r.status} — check network/terms and retry.`,
      );
      return;
    }
    if (provider === "osrm-local") {
      const footBase = (((import.meta.env.VITE_OSRM_FOOT_URL as string | undefined) || "https://routing.openstreetmap.org/routed-foot")).replace(/\/$/, "");
      const r = await fetch(`${footBase}/route/v1/foot/4.6718,8.4799;4.6725,8.4833?overview=false`, { signal: AbortSignal.timeout(8000) });
      scNetLog("OSRM foot ping", String(r.status));
      finish(r.ok, r.ok ? `OSRM routing verified via ${footBase}` : `OSRM ping HTTP ${r.status} at ${footBase}`);
      return;
    }
    const r = await fetch("https://api.openstreetmap.org/api/0.6/capabilities");
    scNetLog("OSM capabilities", String(r.status));
    finish(r.ok, r.ok ? "OpenStreetMap API reachable (public data service — not an account login)." : `OSM test failed (HTTP ${r.status}).`);
  } catch {
    finish(false, "Service test failed — network unreachable.");
  }
}
function renderIntegrationDetail(host: HTMLElement, providerId: string): void {
  const provider = INTEGRATION_PROVIDERS_UI.find((p) => p.id === providerId);
  if (!provider) { host.innerHTML = `<div class="studio__hint">Provider not found.</div>`; return; }
  host.appendChild(scHead(provider.name, provider.tagline));
  host.appendChild(app.mk("div", "studio__hint", `Authentication: ${provider.authMethod}. Documentation: ${provider.docs}`));
  if (!provider.builtin) {
    const missing = integrationCatalogCache?.missingEnv?.[provider.id] ?? provider.requiredEnv;
    if (missing.length > 0) {
      host.appendChild(app.mk("div", "integration-card__error", `Missing on server: ${missing.join(", ")}. Set them in the backend environment (see README), restart the API, then connect.`));
    }
  }
  for (const svc of provider.services) {
    const conn = integrationConnectionsCache.find((c) => c.provider === provider.id && c.service === svc.id);
    const configured = integrationCatalogCache?.configured?.[provider.id] ?? provider.builtin;
    const status = integrationStatusOf(provider, conn, configured);
    const card = document.createElement("div");
    card.className = "integration-card";
    const titleRow = document.createElement("div");
    titleRow.className = "integration-card__head";
    const t = document.createElement("div");
    t.className = "integration-card__name";
    t.textContent = svc.label;
    const pill = document.createElement("span");
    pill.className = `integration-status integration-status--${status.tone}`;
    pill.textContent = status.label;
    titleRow.append(t, pill);
    card.appendChild(titleRow);
    card.appendChild(app.mk("div", "studio__hint", svc.desc));
    if (svc.id === "photos") card.appendChild(app.mk("div", "integration-card__error", "Google Photos access is restricted: only photos you pick via the Photos Picker can be shared, and broad library scopes require Google verification. Enabling requests the minimum scope; expect Google to limit or deny until verification completes."));
    if (conn) {
      const info = document.createElement("div");
      info.className = "sc-history";
      const parts: string[] = [];
      if (conn.email) parts.push(conn.email);
      if (conn.name) parts.push(conn.name);
      if (conn.lastOkAt) parts.push(`last sync ${conn.lastOkAt.slice(0, 16).replace("T", " ")}`);
      info.textContent = parts.join(" · ") || "Connected";
      card.appendChild(info);
      if (svc.scopes.length > 0) {
        const permBox = document.createElement("div");
        permBox.className = "sc-history";
        for (const scope of svc.scopes) {
          const info = PERMISSION_INFO[scope];
          const granted = conn.scopes.includes(scope) || scope === "openid";
          permBox.appendChild(app.mk("div", "", `${granted ? "✓" : "○"} ${info?.label ?? scope} — ${info?.desc ?? "Provider permission"}${info?.required ? " (required)" : " (optional)"}${info?.feature ? ` · ${info.feature}` : ""}`));
        }
        card.appendChild(permBox);
      }
      if (conn.lastError) card.appendChild(app.mk("div", "integration-card__error", conn.lastError));
      const actions = document.createElement("div");
      actions.className = "integration-card__actions";
      if (provider.id === "microsoft" && svc.id === "onedrive") {
        actions.appendChild(scButton("Sync now (read-only list; nothing is uploaded or changed)", "Sync now", "primary", () => void syncIntegration(provider.id, svc.id)));
      }
      if (provider.id === "discord") {
        actions.appendChild(scButton("Copy a UNILORIN Maps link to share yourself (the app never posts for you)", "Copy share link", "secondary", () => {
          const link = `${location.origin}${location.pathname}${app.selectedPlace ? `?place=${encodeURIComponent(app.selectedPlace.properties.id)}` : ""}`;
          void navigator.clipboard?.writeText(link).then(() => app.toast("Share link copied — paste it in Discord yourself."));
        }));
      }
      actions.append(
        scButton("Test connection (refreshes token if needed)", "Test", "secondary", () => void testIntegrationConnection(provider.id, svc.id)),
        scButton("Disconnect locally (tokens removed from server)", "Disconnect", "secondary", () => void integrationDisconnect(provider.id, svc.id, false)),
        scButton("Revoke at provider and disconnect", "Revoke + disconnect", "secondary", () => void integrationDisconnect(provider.id, svc.id, true)),
      );
      card.appendChild(actions);
      const lastSync = lastSyncResults[`${provider.id}/${svc.id}`];
      if (lastSync) {
        const syncBox = document.createElement("div");
        syncBox.className = "sc-history";
        syncBox.textContent = `Last sync ${lastSync.at.slice(0, 16).replace("T", " ")} · ${lastSync.count} item(s)${lastSync.names.length ? `: ${lastSync.names.join(", ")}` : ""}`;
        card.appendChild(syncBox);
      }
    } else {
      const actions = document.createElement("div");
      actions.className = "integration-card__actions";
      const btn = scButton(`Connect ${svc.label}`, provider.builtin ? "Test connection" : configured ? "Connect" : "Awaiting configuration", "primary", () => {
        if (provider.builtin) { void testBuiltinIntegration(provider.id); return; }
        connectIntegration(provider.id, svc.id);
      });
      btn.disabled = !configured && !provider.builtin;
      actions.appendChild(btn);
      card.appendChild(actions);
      if (svc.scopes.length) card.appendChild(app.mk("div", "studio__hint", `Requests only: ${svc.scopes.join(", ")}`));
    }
    host.appendChild(card);
  }
  if (provider.id === "google") {
    host.appendChild(app.mk("div", "studio__hint", "Connecting Google sign-in does not enable Photos — enable each service above so only its narrow scope is requested. Nothing here connects Google Maps or changes the map renderer."));
  }
}
async function testIntegrationConnection(provider: string, service: string): Promise<void> {
  if (!app.API_URL || !app.serverToken) return;
  const res = await app.apiFetch(`/api/integrations/${provider}/${service}/test`, { method: "POST" }).catch(() => null);
  scNetLog(`POST integration test ${provider}/${service}`, res ? String(res.status) : "network-error");
  app.toast(res?.ok ? "Connection verified." : "Connection test failed — see status/logs.");
  await fetchIntegrationState();
  renderScContent();
}
const lastSyncResults: Record<string, { count: number; at: string; names: string[] }> = {};
async function syncIntegration(provider: string, service: string): Promise<void> {
  if (!app.API_URL || !app.serverToken) return;
  app.toast("Syncing (read-only)…");
  const res = await app.apiFetch(`/api/integrations/${provider}/${service}/sync`, { method: "POST" }).catch(() => null);
  scNetLog(`POST integration sync ${provider}/${service}`, res ? String(res.status) : "network-error");
  if (!res?.ok) { app.toast("Sync failed — see the service card for details."); await fetchIntegrationState(); renderScContent(); return; }
  const data = (await res.json().catch(() => null)) as { count?: number; items?: Array<{ name: string }> } | null;
  const items = data?.items ?? [];
  lastSyncResults[`${provider}/${service}`] = { count: data?.count ?? items.length, at: new Date().toISOString(), names: items.slice(0, 8).map((i) => i.name) };
  app.toast(`Synced ${lastSyncResults[`${provider}/${service}`].count} item(s) (read-only).`);
  renderScContent();
}
/* INTEGRATIONS-UI-END */
export function renderScContent(): void {
  if (!scContentEl) return;
  scContentEl.replaceChildren();
  document.body.classList.add("sc-detail-open");
  // Defence in depth: never render a section outside the active area, and
  // never render Administrator Settings without an administrator session.
  let section = SETTINGS_SECTIONS.find((s) => s.id === scSection);
  if (!section || section.area !== scArea || (section.area === "admin" && !app.isAdminExperience())) {
    scArea = section?.area === "admin" && !app.isAdminExperience() ? "user" : scArea;
    scSection = SETTINGS_SECTIONS.find((s) => s.area === scArea)?.id ?? "general";
    section = SETTINGS_SECTIONS.find((s) => s.id === scSection);
    scIntegrationDetail = null;
  }
  const areaLabel = scArea === "admin" ? "Administrator Settings" : "User Settings";
  const scTitleEl = settingsCentre.querySelector<HTMLElement>("#scTitle");
  if (scTitleEl) scTitleEl.textContent = areaLabel;
  if (scBreadcrumbEl) scBreadcrumbEl.textContent = scIntegrationDetail ? `${areaLabel} / Connected Accounts / ${scIntegrationDetail}` : `${areaLabel} / ${section?.label ?? ""}`;
  renderScNav();
  if (scIntegrationDetail) { renderIntegrationDetail(scContentEl, scIntegrationDetail); return; }
  switch (scSection) {
    case "account": renderScAccount(scContentEl); break;
    case "notifications": renderScNotifications(scContentEl); break;
    case "admin-overview": renderScAdminOverview(scContentEl); break;
    case "admin-map": renderScAdminMap(scContentEl); break;
    case "categories": renderScCategories(scContentEl); break;
    case "media": renderScMedia(scContentEl); break;
    case "security": renderScSecurity(scContentEl); break;
    case "general": renderScGeneral(scContentEl); break;
    case "map": renderScMap(scContentEl); break;
    case "navigation": renderScNavigation(scContentEl); break;
    case "studio": renderScStudio(scContentEl); break;
    case "integrations": renderIntegrationsSection(scContentEl); break;
    case "geoservices": app.renderGeoServicesSection(scContentEl); break;
    case "data": renderScData(scContentEl); break;
    case "location": renderScLocation(scContentEl); break;
    case "performance": renderScPerformance(scContentEl); break;
    case "privacy": renderScPrivacy(scContentEl); break;
    case "personalization": renderScPersonalization(scContentEl); break;
    case "developer": renderScDeveloper(scContentEl); break;
    case "about": renderScAbout(scContentEl); break;
  }
  applyScSearchHighlight();
}

function storageBytes(): number {
  let total = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k) total += k.length + (localStorage.getItem(k)?.length ?? 0);
    }
  } catch { /* storage unavailable */ }
  return total * 2;
}
function renderScData(host: HTMLElement): void {
  host.appendChild(scHead("Data Management", "Authoritative campus datasets, imports/exports, caches and store health. External services never overwrite surveyed data."));
  const info = document.createElement("div");
  info.className = "sc-history";
  info.textContent = `Places dataset: ${app.places.length} features · Field survey: ${app.survey.length} · Paths: ${app.surveyPaths.length} · Studio draft: ${app.studioFeatures.length} · Local storage used: ~${Math.round(storageBytes() / 1024)} KB · ${app.datasetVersionLabel()}`;
  host.appendChild(info);
  const exportPlaces = scButton("Export places dataset", "Export places GeoJSON", "secondary", () => {
    app.downloadTextFile(`unilorin_places_${new Date().toISOString().slice(0, 10)}.geojson`, JSON.stringify({ type: "FeatureCollection", name: "unilorin_places", features: app.places }, null, 1), "application/geo+json");
  });
  host.appendChild(scRow("Places dataset", "Download the current in-memory places dataset (survey + OSM + published Studio merged).", exportPlaces));
  const surveyWrap = document.createElement("div");
  surveyWrap.className = "sc-inline";
  surveyWrap.append(
    scButton("Export field survey", "Export survey", "secondary", () => app.exportBtn.click()),
    scButton("Import building GeoJSON", "Import buildings…", "secondary", () => app.geojsonInput.click()),
    scButton("Import survey GeoJSON", "Import survey…", "secondary", () => app.importInput.click()),
  );
  host.appendChild(scRow("Survey & imports", "Field-survey export, building GeoJSON import (Settings data tools), and survey re-import with duplicate protection.", surveyWrap));
  const modelWrap = document.createElement("div");
  modelWrap.className = "sc-inline";
  const modelId = document.createElement("input");
  modelId.className = "form-field sc-select";
  modelId.placeholder = "Building ID for GLB model";
  modelId.setAttribute("aria-label", "Building ID for GLB model");
  const modelBtn = scButton("Attach GLB/GLTF model", "Attach model…", "secondary", () => {
    app.modelBuildingId.value = modelId.value;
    app.modelInput.click();
  });
  modelWrap.append(modelId, modelBtn);
  host.appendChild(scRow("3D models", "Attach a GLB/GLTF to a building ID (in-memory preview; export to keep).", modelWrap));
  const cacheWrap = document.createElement("div");
  cacheWrap.className = "sc-inline";
  cacheWrap.append(
    scButton("Rebuild search index", "Rebuild search index", "secondary", () => {
      app.buildChipCategories();
      app.renderChips();
      app.refreshPlaceDatalists();
      app.renderQuickAccess();
      app.toast(`Search index rebuilt over ${app.places.length} places.`);
    }),
    scButton("Clear OSM cache", "Clear OSM cache", "secondary", () => {
      try { localStorage.removeItem(app.OSM_CACHE_KEY); } catch { /* optional */ }
      app.toast("OSM live-cache cleared. Next Places → Load from OpenStreetMap refetches.");
    }),
    scButton("Routing health check", "Check routing", "secondary", () => void pingRoutingFromSettings()),
  );
  host.appendChild(scRow("Caches & indexes", "Search index derives from the places dataset; OSM cache is device-local (30-day TTL).", cacheWrap));
  const versions = app.loadStudioVersions();
  const verWrap = document.createElement("div");
  verWrap.className = "sc-inline";
  verWrap.appendChild(scButton("Open version history in Studio", "Open Studio", "secondary", () => { app.closeSettingsUI(); app.showView("studio"); }));
  host.appendChild(scRow("Dataset versions", `${versions.length} Studio version snapshot(s) stored locally${versions[0] ? ` · latest ${versions[0].label} (${versions[0].at.slice(0, 10)})` : ""}.`, verWrap));
  host.appendChild(app.mk("div", "studio__hint", "Authoritative IDs are stable: surveyed `uil-*`, OSM `osm-*`, Studio `studio-*`, survey `s-*`. Imports deduplicate by ID and by name+location; nothing overwrites surveyed records silently."));
}
async function pingRoutingFromSettings(): Promise<void> {
  const footBase = ((import.meta.env.VITE_OSRM_FOOT_URL as string | undefined) || "https://routing.openstreetmap.org/routed-foot").replace(/\/$/, "");
  try {
    const r = await fetch(`${footBase}/route/v1/foot/4.6718,8.4799;4.6725,8.4833?overview=false`, { signal: AbortSignal.timeout(8000) });
    scNetLog("routing ping (foot)", String(r.status));
    app.toast(r.ok ? "Routing engine reachable (foot profile)." : `Routing ping failed (HTTP ${r.status}).`);
  } catch {
    app.toast("Routing engine unreachable from this device/browser.");
  }
}
function renderScLocation(host: HTMLElement): void {
  host.appendChild(scHead("Location", "GPS is requested only when you use location features. Nothing here enables background tracking."));
  const permText = document.createElement("div");
  permText.className = "sc-history";
  permText.textContent = "Permission state: checking…";
  host.appendChild(scRow("Location permission", "Granted only on demand (locate button, navigation, contribute GPS).", permText));
  if (navigator.permissions?.query) {
    navigator.permissions.query({ name: "geolocation" as PermissionName }).then((s) => { permText.textContent = `Permission state: ${s.state}`; }).catch(() => { permText.textContent = "Permission state: unknown (browser doesn't report it)"; });
  } else permText.textContent = "Permission state: unknown (browser doesn't report it)";
  host.appendChild(scToggleRow("High-accuracy GPS", "Use precise positioning when available (more battery).", () => app.appSettings.locationHighAccuracy, (v) => app.updateSetting("locationHighAccuracy", v)));
  host.appendChild(scToggleRow("Follow my location", "Camera follows you during live navigation by default.", () => app.appSettings.locationFollow, (v) => app.updateSetting("locationFollow", v)));
  host.appendChild(scSelectRow("Default starting point", "See Navigation settings (shared preference).", [
    { value: "campus", label: "Campus centre" }, { value: "gps", label: "My location (GPS)" },
  ], () => app.appSettings.navDefaultStart, (v) => app.updateSetting("navDefaultStart", v)));
  const clearWrap = document.createElement("div");
  clearWrap.className = "sc-inline";
  clearWrap.appendChild(scButton("Clear location-derived history", "Clear histories", "secondary", () => {
    try { localStorage.removeItem(app.NAV_HISTORY_KEY); localStorage.removeItem(app.RECENT_KEY); } catch { /* optional */ }
    app.toast("Navigation + search history cleared.");
  }));
  host.appendChild(scRow("Location history", "Stored locally only: completed destinations and recent searches.", clearWrap));
  host.appendChild(app.mk("div", "studio__hint", "Background location is not used by UNILORIN Maps (browsers also restrict it); location is only read while you navigate, locate, or contribute."));
}
function renderScPerformance(host: HTMLElement): void {
  host.appendChild(scHead("Performance", "Renderer-affecting options for weaker devices and connections."));
  host.appendChild(scSelectRow("Map quality", "Automatic adapts to your connection and device. Data Saver lowers render resolution, turns terrain off, and delays detailed footprints until you zoom in. High Quality always loads full detail.", [
    { value: "auto", label: "Automatic" }, { value: "data-saver", label: "Data Saver" }, { value: "balanced", label: "Balanced" }, { value: "high", label: "High Quality" },
  ], () => app.appSettings.mapQuality, (v) => app.updateSetting("mapQuality", v)));
  host.appendChild(scToggleRow("Low-bandwidth mode", "Disables 3D extrusions and heavy detail — lighter rendering without limiting zoom.", () => app.appSettings.perfLowBandwidth, (v) => {
    app.updateSetting("perfLowBandwidth", v);
    setMapBooleanPref("reducedDetail", v);
    if (v) setMapBooleanPref("buildings3d", false);
  }));
  host.appendChild(scToggleRow("Battery-conscious mode", "Disables interface animations and smooth follow-camera easing.", () => app.appSettings.perfBattery, (v) => app.updateSetting("perfBattery", v)));
  host.appendChild(scSelectRow("3D quality", "High renders full extrusions; Low uses reduced-detail mode.", [
    { value: "high", label: "High" }, { value: "low", label: "Low" },
  ], () => (app.mapPreferences.reducedDetail ? "low" : "high"), (v) => {
    if (v === "low") setMapBooleanPref("reducedDetail", true);
    else setMapBooleanPref("reducedDetail", false);
    renderScContent();
  }));
  host.appendChild(scSelectRow("Label density", "Sparse hides place/survey labels for a cleaner low-zoom map.", [
    { value: "normal", label: "Normal" }, { value: "sparse", label: "Sparse" },
  ], () => app.appSettings.perfLabelDensity, (v) => {
    app.updateSetting("perfLabelDensity", v);
    if (v === "sparse") {
      app.setLayerGroupVisibility(["places-labels"], false);
      app.setLayerGroupVisibility(["survey-labels"], false);
    } else {
      app.setLayerGroupVisibility(["places-labels"], app.mapPreferences.placeLabels);
      app.setLayerGroupVisibility(["survey-labels"], app.mapPreferences.surveyPins && app.mapPreferences.placeLabels);
    }
  }));
  const diag = document.createElement("div");
  diag.className = "sc-history";
  let gpu = "unknown";
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    gpu = gl ? (ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "WebGL available") : "WebGL unavailable";
  } catch { gpu = "unknown"; }
  const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
  diag.textContent = `GPU: ${gpu} · JS heap: ${mem?.usedJSHeapSize ? `${Math.round(mem.usedJSHeapSize / 1048576)} MB` : "not reported by this browser"} · Places loaded: ${app.places.length}`;
  host.appendChild(scRow("Diagnostics", "Hardware acceleration and memory as reported by this browser.", diag));
}
function renderScPrivacy(host: HTMLElement): void {
  host.appendChild(scHead("Privacy & Security", "Control what's stored on this device and what's shared with connected services. Destructive actions always confirm first."));
  host.appendChild(scToggleRow("Save search history", "Remember recent searches for suggestions.", () => app.appSettings.privacySaveSearchHistory, (v) => app.updateSetting("privacySaveSearchHistory", v)));
  host.appendChild(scToggleRow("Save navigation history", "Record completed trips (destination + distance) on this device.", () => app.appSettings.privacySaveNavHistory, (v) => app.updateSetting("privacySaveNavHistory", v)));
  const clearWrap = document.createElement("div");
  clearWrap.className = "sc-inline";
  clearWrap.append(
    scButton("Clear search history", "Clear searches", "secondary", () => { try { localStorage.removeItem(app.RECENT_KEY); } catch { /* optional */ } app.toast("Search history cleared."); }),
    scButton("Clear navigation history", "Clear trips", "secondary", () => { try { localStorage.removeItem(app.NAV_HISTORY_KEY); } catch { /* optional */ } app.toast("Navigation history cleared."); }),
  );
  host.appendChild(scRow("History controls", "Histories live only in this browser's localStorage.", clearWrap));
  const appsWrap = document.createElement("div");
  appsWrap.className = "sc-inline";
  appsWrap.appendChild(scButton("Manage connected apps", "Open Connected Accounts", "primary", () => { scSection = "integrations"; scIntegrationDetail = null; renderScContent(); }));
  if (app.API_URL && app.serverUser) {
    appsWrap.appendChild(scButton("Revoke all integrations", "Revoke all", "secondary", () => {
      app.showModal({
        title: "Revoke all integrations?",
        icon: "warn",
        body: "Disconnect every connected provider (Google, Discord, Microsoft) and revoke tokens where the provider supports it?",
        actions: [{ label: "Revoke all", onClick: () => void revokeAllIntegrations() }],
      });
    }));
  }
  host.appendChild(scRow("Connected applications", app.serverUser ? `Signed in as ${app.serverUser.email} (${app.serverUser.role}).` : "Sign in (User Settings → Account, or the Map Studio header) to connect accounts.", appsWrap));
  const exportWrap = document.createElement("div");
  exportWrap.className = "sc-inline";
  exportWrap.appendChild(scButton("Export personal data", "Export my data", "secondary", () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      settings: app.appSettings,
      recentSearches: app.loadRecentSearches(),
      navigationHistory: app.loadNavHistory(),
      storedCounts: { survey: app.survey.length, paths: app.surveyPaths.length, studioDraft: app.studioFeatures.length },
      note: "No passwords, tokens or integration credentials are included in this export.",
    };
    app.downloadTextFile(`unilorin-my-data-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 1), "application/json");
  }));
  host.appendChild(scRow("Export personal data", "Settings + on-device histories (never credentials or tokens).", exportWrap));
  const cacheBtn = scButton("Clear local caches", "Clear caches", "secondary", () => {
    app.showModal({
      title: "Clear local caches?",
      icon: "warn",
      body: "Removes the OpenStreetMap live-cache and published Studio snapshot merge cache. Your surveyed places, saved paths and Studio draft are kept. The app will refetch on demand.",
      actions: [{ label: "Clear caches", onClick: () => {
        try { localStorage.removeItem(app.OSM_CACHE_KEY); localStorage.removeItem(app.STUDIO_PUBLISHED_KEY); } catch { /* optional */ }
        app.toast("Caches cleared. Reload the app to refetch.");
      } }],
    });
  });
  host.appendChild(scRow("Local cache", "OSM live places cache + published merge cache.", cacheBtn));
}
async function revokeAllIntegrations(): Promise<void> {
  if (!app.API_URL || !app.serverToken) return;
  await fetchIntegrationState();
  for (const c of [...integrationConnectionsCache]) {
    await app.apiFetch(`/api/integrations/${c.provider}/${c.service}?revoke=1`, { method: "DELETE" }).catch(() => null);
  }
  await fetchIntegrationState();
  app.toast("All integrations revoked/disconnected where providers support revocation.");
  renderScContent();
}
function renderScPersonalization(host: HTMLElement): void {
  host.appendChild(scHead("Personalization", "Appearance and layout preferences, persisted on this device."));
  host.appendChild(scSelectRow("Theme", "Shared with General settings.", [
    { value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "System" },
  ], () => app.appSettings.theme, (v) => app.updateSetting("theme", v)));
  const accentWrap = document.createElement("div");
  accentWrap.className = "sc-inline";
  const colorIn = document.createElement("input");
  colorIn.type = "color";
  colorIn.value = app.appSettings.accent;
  colorIn.className = "sc-color-input";
  colorIn.setAttribute("aria-label", "Accent colour");
  colorIn.addEventListener("input", () => app.updateSetting("accent", colorIn.value));
  accentWrap.appendChild(colorIn);
  for (const hex of ["#c8102e", "#2563eb", "#7c3aed", "#0f766e", "#b45309"]) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "sc-swatch";
    sw.style.background = hex;
    sw.title = hex;
    sw.setAttribute("aria-label", `Accent ${hex}`);
    sw.addEventListener("click", () => { colorIn.value = hex; app.updateSetting("accent", hex); });
    accentWrap.appendChild(sw);
  }
  host.appendChild(scRow("Accent colour", "Applied to primary actions and highlights immediately.", accentWrap));
  host.appendChild(scSelectRow("Interface density", "Comfortable or compact spacing across panels.", [
    { value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" },
  ], () => app.appSettings.density, (v) => app.updateSetting("density", v)));
  host.appendChild(scToggleRow("Sidebar auto-collapse", "Start with the sidebar collapsed on narrower windows.", () => app.appSettings.sidebarAutoCollapse, (v) => {
    app.updateSetting("sidebarAutoCollapse", v);
    document.body.classList.toggle("sidebar-collapsed", v && window.innerWidth < 1400 ? true : v ? document.body.classList.contains("sidebar-collapsed") : false);
    if (!v) document.body.classList.remove("sidebar-collapsed");
  }));
  host.appendChild(scToggleRow("Animations", "Panel transitions and motion (also off in battery mode).", () => app.appSettings.animations, (v) => app.updateSetting("animations", v)));
  host.appendChild(scSelectRow("Distance units", "Shared with General settings.", [
    { value: "metric", label: "Kilometres / metres" }, { value: "imperial", label: "Miles / feet" },
  ], () => app.appSettings.units, (v) => app.updateSetting("units", v)));
  host.appendChild(scResetRow("Personalization", ["accent", "density", "sidebarAutoCollapse", "animations"]));
}
const SC_ERRORS_KEY = "unilorin-error-log-v1";
function loadErrorLog(): Array<{ at: string; message: string }> {
  try {
    const raw = localStorage.getItem(SC_ERRORS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as Array<{ at: string; message: string }>) : [];
  } catch { return []; }
}
function pushErrorLog(message: string): void {
  try {
    const list = loadErrorLog();
    list.unshift({ at: new Date().toISOString(), message: message.slice(0, 200) });
    localStorage.setItem(SC_ERRORS_KEY, JSON.stringify(list.slice(0, 50)));
  } catch { /* optional */ }
}
window.addEventListener("error", (e) => { if (e.message) pushErrorLog(e.message); });
window.addEventListener("unhandledrejection", (e) => { pushErrorLog(e.reason instanceof Error ? e.reason.message : String(e.reason)); });
function healthRow(label: string, detail: string, tone: "ok" | "warn" | "error" | "muted"): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "sc-health-row";
  const left = document.createElement("span");
  left.textContent = label;
  const right = document.createElement("span");
  right.className = `integration-status integration-status--${tone === "ok" ? "ok" : tone === "warn" ? "warn" : tone === "error" ? "error" : "muted"}`;
  right.textContent = detail;
  row.append(left, right);
  return row;
}
function renderScDeveloper(host: HTMLElement): void {
  host.appendChild(scHead("System", "Live application, backend and database status, feature flags, logs and maintenance. Secrets are never shown here."));
  const healthBox = document.createElement("div");
  healthBox.className = "sc-health";
  healthBox.innerHTML = `<div class="studio__hint">Checking services…</div>`;
  host.appendChild(healthBox);
  void (async () => {
    healthBox.replaceChildren();
    const rows: HTMLDivElement[] = [];
    const add = (label: string, detail: string, tone: "ok" | "warn" | "error" | "muted") => { const r = healthRow(label, detail, tone); rows.push(r); healthBox.appendChild(r); };
    if (app.API_URL) {
      try {
        const r = await fetch(`${app.API_URL}/api/health`, { signal: AbortSignal.timeout(6000) });
        const j = (await r.json().catch(() => null)) as { ok?: boolean; db?: boolean } | null;
        scNetLog("GET /api/health", String(r.status));
        add("Backend API", r.ok && j?.ok ? "Connected" : "Degraded", r.ok && j?.ok ? "ok" : "error");
        add("Database", j?.db ? "Connected" : "Unavailable", j?.db ? "ok" : "error");
      } catch { add("Backend API", "Unreachable", "error"); add("Database", "Unknown (API unreachable)", "warn"); }
    } else {
      add("Backend API", "Not configured (local mode)", "muted");
      add("Database", "Local storage only", "muted");
    }
    add("Map renderer", app.map.loaded() ? "MapLibre GL ready" : "Loading", app.map.loaded() ? "ok" : "warn");
    add("Esri imagery", app.satelliteLayerReady ? "Layer ready" : "Loading/unavailable", app.satelliteLayerReady ? "ok" : "warn");
    add("Search index", `${app.places.length} places`, app.places.length > 0 ? "ok" : "error");
    add("3D buildings", app.mapPreferences.buildings3d && !app.mapPreferences.reducedDetail ? "Enabled" : "Off (preference)", app.mapPreferences.buildings3d ? "ok" : "muted");
    add("Map Studio", `${app.studioFeatures.length} draft features`, "ok");
    const cov = app.buildingAssetCoverage();
    add("Building assets", `${cov.total} buildings · ${cov.coloured} coloured in 3D (${cov.detailed} authored models, ${cov.partial} individually-tinted procedural) · ${cov.awaitingPhotos} awaiting photographs/references`, "ok");
    const pubCount = integrationConnectionsCache.length;
    add("Integrations", app.API_URL ? `${pubCount} connection(s)` : "Local mode", app.API_URL ? "ok" : "muted");
    try {
      const r = await fetch("https://api.openstreetmap.org/api/0.6/capabilities", { signal: AbortSignal.timeout(6000) });
      scNetLog("OSM capabilities", String(r.status));
      add("OpenStreetMap API", r.ok ? "Reachable" : `HTTP ${r.status}`, r.ok ? "ok" : "warn");
    } catch { add("OpenStreetMap API", "Unreachable", "warn"); }
    const footBase = (import.meta.env.VITE_OSRM_FOOT_URL as string | undefined) || "https://routing.openstreetmap.org/routed-foot";
    try {
      const r = await fetch(`${footBase.replace(/\/$/, "")}/route/v1/foot/4.6718,8.4799;4.6725,8.4833?overview=false`, { signal: AbortSignal.timeout(6000) });
      scNetLog("routing ping", String(r.status));
      add("Routing (OSRM foot)", r.ok ? "Reachable" : `HTTP ${r.status}`, r.ok ? "ok" : "warn");
    } catch { add("Routing (OSRM foot)", "Unreachable", "error"); }
  })();
  const refreshBtn = scButton("Refresh health", "Refresh health", "secondary", () => renderScContent());
  host.appendChild(scRow("System health monitor", "Live status of every subsystem the app depends on.", refreshBtn));
  host.appendChild(scToggleRow("Debug mode", "Shows the legacy diagnostics panel and logs settings/network activity in the console.", () => app.appSettings.debugMode, (v) => {
    app.updateSetting("debugMode", v);
    if (app.diagnosticsPanel) app.diagnosticsPanel.hidden = !v;
    if (v) app.refreshDiagnostics();
  }));
  let moduleNames: string[] = [];
  try {
    const mods = (window as unknown as { __UNILORIN_MODULES__?: { services?: { list?: () => string[] } } }).__UNILORIN_MODULES__;
    moduleNames = mods?.services?.list ? mods.services.list() : [];
  } catch { moduleNames = []; }
  const modBox = document.createElement("div");
  modBox.className = "sc-history";
  modBox.textContent = moduleNames.length ? `Registered services: ${moduleNames.join(", ")}` : "Module registry: campus-models + campus-status (see Diagnostics in Map & Display data tools).";
  host.appendChild(scRow("Module registry", "Services registered by the module system.", modBox));
  const flagNames: Array<[string, string]> = [
    ["studioRouterPack", "Studio router rebuild pack"],
    ["osmLiveFetch", "Live OSM place fetching (Places panel)"],
    ["experimentalStudioTools", "Experimental Studio tools"],
  ];
  for (const [key, label] of flagNames) {
    host.appendChild(scToggleRow(label, "Feature flag (persisted with settings).", () => Boolean(app.appSettings.featureFlags[key]), (v) => {
      app.appSettings.featureFlags = { ...app.appSettings.featureFlags, [key]: v };
      app.saveAppSettings();
      if (key === "osmLiveFetch") app.osmFetchBtn.hidden = !v;
    }));
  }
  const errors = loadErrorLog();
  const errBox = document.createElement("div");
  errBox.className = "sc-history";
  errBox.textContent = errors.length ? errors.slice(0, 6).map((e) => `${e.at.slice(0, 16).replace("T", " ")} — ${e.message}`).join("\n") : "No captured errors this device.";
  const errWrap = document.createElement("div");
  errWrap.className = "sc-inline";
  errWrap.appendChild(scButton("Clear error log", "Clear log", "secondary", () => { try { localStorage.removeItem(SC_ERRORS_KEY); } catch { /* optional */ } renderScContent(); }));
  const errRow = scRow("Error log", "Recent runtime errors captured on this device (no secrets).", errWrap);
  errRow.appendChild(errBox);
  host.appendChild(errRow);
  const netBox = document.createElement("div");
  netBox.className = "sc-history";
  netBox.textContent = networkLog.length ? networkLog.slice(0, 8).map((n) => `${n.at.slice(11, 19)} ${n.label} → ${n.status}`).join("\n") : "No network calls logged yet (integration/health checks appear here).";
  host.appendChild(scRow("Network log", "Recent integration and health-check calls.", netBox));
  const dangerWrap = document.createElement("div");
  dangerWrap.className = "sc-inline";
  dangerWrap.appendChild(scButton("Reset ALL settings to defaults", "Reset all settings", "secondary", () => {
    app.showModal({
      title: "Reset all settings?",
      icon: "warn",
      body: "Restore every AppSettings preference to defaults? Your places, drafts and history are NOT deleted.",
      actions: [{ label: "Reset everything", onClick: () => {
        app.setAppSettings({ ...app.DEFAULT_SETTINGS, featureFlags: { ...app.DEFAULT_SETTINGS.featureFlags } });
        app.saveAppSettings();
        app.applySettingsSideEffects();
        renderScContent();
        app.toast("All settings reset to defaults.");
      } }],
    });
  }));
  host.appendChild(scRow("Reset everything", "Danger zone: full preferences reset (data untouched).", dangerWrap));
}
function renderScAbout(host: HTMLElement): void {
  host.appendChild(scHead("About UNILORIN Maps", "Your campus. In your hands."));
  const about = document.createElement("div");
  about.className = "settings-about";
  about.innerHTML = `<img class="settings-logo" src="/logo.png" alt="University of Ilorin crest"><strong>UNILORIN Maps</strong><br>Version 1.0 · University of Ilorin campus mapping platform<br>Explore · Navigate · Discover<br>Campus survey by <strong>Popoola Francis</strong><br><br><span style="color:var(--muted)">MapLibre GL renderer · Imagery © Esri · Base map © OpenFreeMap/OpenMapTiles · Buildings © Overture Maps &amp; OpenStreetMap contributors (ODbL) · Terrain © AWS Terrain Tiles · Routing © OpenStreetMap/OSRM (local instances preferred) · Geocoding © Photon/OpenStreetMap contributors · Elevation © OpenTopoData/SRTM</span>`;
  host.appendChild(about);
  const status = document.createElement("div");
  status.className = "sc-history";
  status.textContent = `Backend: ${app.API_URL || "not configured (local mode)"} · Places: ${app.places.length} · Survey saved: ${app.survey.length} · Paths: ${app.surveyPaths.length}`;
  host.appendChild(status);
}

