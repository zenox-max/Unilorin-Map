/**
 * Integration provider registry — provider metadata, permissions, status
 * derivation and service-health storage. Provider-specific logic (OAuth
 * flows, token handling) lives on the backend; this module is the shared
 * catalogue the Settings UI renders from. Adding a provider means adding
 * one entry here plus — only if it needs OAuth — one backend config block.
 */

export type IntegrationConnectionView = {
  provider: string;
  service: string;
  status: string;
  email?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
  scopes: string[];
  lastOkAt?: string | null;
  lastError?: string | null;
};

export type IntegrationServiceDef = {
  id: string;
  label: string;
  desc: string;
  scopes: string[];
  capabilities: string[];
};

export type IntegrationProviderDef = {
  id: string;
  name: string;
  monogram: string;
  color: string;
  tagline: string;
  category: "Accounts and Identity" | "Cloud Storage" | "Mapping and Geographic Data" | "Communication" | "Productivity" | "Developer Services";
  builtin: boolean;
  authMethod: string;
  docs: string;
  /** Server env var names that must be set for Connect to enable (names only, never values). */
  requiredEnv: string[];
  services: IntegrationServiceDef[];
  note?: string;
};

export type IntegrationUiStatus = { label: string; tone: "ok" | "warn" | "error" | "muted" };

export type ServiceHealth = { state: "unknown" | "ok" | "error"; at?: string; detail?: string };

const HEALTH_KEYS: Record<string, string> = {
  esri: "unilorin-health-esri-v1",
  stadia: "unilorin-health-stadia-v1",
  openstreetmap: "unilorin-health-osm-v1",
  "osrm-local": "unilorin-health-osrm-v1",
  overpass: "unilorin-health-overpass-v1",
  photon: "unilorin-health-photon-v1",
  valhalla: "unilorin-health-valhalla-v1",
  elevation: "unilorin-health-elevation-v1",
};
export function loadServiceHealth(providerId: string): ServiceHealth {
  const key = HEALTH_KEYS[providerId];
  if (!key) return { state: "unknown" };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { state: "unknown" };
    const parsed = JSON.parse(raw) as ServiceHealth;
    return parsed && (parsed.state === "ok" || parsed.state === "error") ? parsed : { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}
export function saveServiceHealth(providerId: string, health: ServiceHealth): void {
  const key = HEALTH_KEYS[providerId];
  if (!key) return;
  try { localStorage.setItem(key, JSON.stringify(health)); } catch { /* optional */ }
}

/** scope -> human explanation for the permissions UI */
export const PERMISSION_INFO: Record<string, { label: string; desc: string; required: boolean; feature: string }> = {
  openid: { label: "OpenID Connect identity", desc: "Verifies who you are with this provider.", required: true, feature: "Sign-in and account display" },
  email: { label: "Email address", desc: "Shows the connected account's email.", required: true, feature: "Account card" },
  profile: { label: "Public profile", desc: "Shows your display name and avatar.", required: false, feature: "Account card" },
  "https://www.googleapis.com/auth/photoslibrary.readonly": { label: "Photos (Picker-selected only)", desc: "Restricted scope: Google only exposes media you pick in the Photos Picker, and broad access requires app verification.", required: true, feature: "Photo picking (restricted)" },
  identify: { label: "Discord identity", desc: "Your Discord username and avatar. No guild access.", required: true, feature: "Account card" },
  "Files.Read": { label: "OneDrive files (read)", desc: "List/read files in the connected OneDrive when you run a sync.", required: true, feature: "OneDrive file listing" },
  "User.Read": { label: "Microsoft profile", desc: "Account name/email for the connection card.", required: false, feature: "Account card" },
  offline_access: { label: "Stay signed in", desc: "Allows token refresh so the connection survives access-token expiry.", required: true, feature: "Persistent connection" },
};

export const INTEGRATION_PROVIDERS: IntegrationProviderDef[] = [
  {
    id: "google",
    name: "Google Account",
    monogram: "G",
    color: "#4285f4",
    tagline: "Sign in with Google; enable Photos individually.",
    category: "Accounts and Identity",
    builtin: false,
    authMethod: "OAuth 2.0 + OpenID Connect (Authorization Code + PKCE)",
    docs: "https://developers.google.com/identity/openid-connect/openid-connect",
    requiredEnv: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    services: [
      { id: "identity", label: "Google Account (identity)", desc: "Email, name and avatar via OpenID Connect.", scopes: ["openid", "email", "profile"], capabilities: ["Account display", "Session identity"] },
      { id: "photos", label: "Google Photos", desc: "Restricted API: only media selected via the Photos Picker can be accessed. Full-library access requires Google app verification.", scopes: ["https://www.googleapis.com/auth/photoslibrary.readonly"], capabilities: ["Picker-selected media only (restricted)"] },
    ],
  },
  {
    id: "discord",
    name: "Discord",
    monogram: "D",
    color: "#5865f2",
    tagline: "Link Discord to show your profile. Sharing copies a map link — nothing is posted automatically.",
    category: "Communication",
    builtin: false,
    authMethod: "OAuth2 (identify scope only)",
    docs: "https://discord.com/developers/docs/topics/oauth2",
    requiredEnv: ["DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET"],
    services: [
      { id: "identity", label: "Discord account", desc: "Username/avatar via identify. No guilds, no messages, no activity publishing.", scopes: ["identify"], capabilities: ["Account display", "Copy map share link"] },
    ],
  },
  {
    id: "microsoft",
    name: "Microsoft OneDrive",
    monogram: "M",
    color: "#00a4ef",
    tagline: "Connect a Microsoft account to list OneDrive files on demand — nothing syncs automatically.",
    category: "Cloud Storage",
    builtin: false,
    authMethod: "OAuth 2.0 (Microsoft identity platform, PKCE)",
    docs: "https://learn.microsoft.com/en-us/graph/api/resources/onedrive",
    requiredEnv: ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET"],
    services: [
      { id: "onedrive", label: "OneDrive", desc: "List files in the connected OneDrive (Files.Read) when you press Sync.", scopes: ["Files.Read", "User.Read", "openid", "offline_access"], capabilities: ["List files (sync)"] },
    ],
  },
  {
    id: "esri",
    name: "Esri ArcGIS",
    monogram: "E",
    color: "#0079c1",
    tagline: "World Imagery tiles already power satellite mode (browser-restricted key via VITE_ARCGIS_KEY).",
    category: "Mapping and Geographic Data",
    builtin: true,
    authMethod: "Browser-restricted API key (VITE_ARCGIS_KEY, referer-limited in Esri dashboard)",
    docs: "https://developers.arcgis.com/documentation/",
    requiredEnv: ["VITE_ARCGIS_KEY"],
    services: [
      { id: "imagery", label: "World Imagery", desc: "Satellite tile layer used by Satellite mode. Attribution: Imagery © Esri, Vantor, Earthstar Geographics.", scopes: [], capabilities: ["Satellite tiles", "Tile health test"] },
    ],
  },
  {
    id: "stadia",
    name: "Stadia Maps",
    monogram: "S",
    color: "#1f9d8f",
    tagline: "Alidade Satellite imagery as a selectable basemap (imagery-only; the app keeps its own labels, buildings and routes on top).",
    category: "Mapping and Geographic Data",
    builtin: true,
    authMethod: "Domain authentication (recommended) or VITE_STADIA_API_KEY fallback; localhost is keyless",
    docs: "https://docs.stadiamaps.com/authentication/",
    requiredEnv: ["VITE_STADIA_API_KEY"],
    services: [
      { id: "imagery", label: "Alidade Satellite", desc: "Satellite raster tiles used by the Stadia basemap option. Visualisation only: no extraction, bulk download or permanent caching. Attribution: © CNES, Distribution Airbus DS, © Airbus DS, © PlanetObserver (Contains Copernicus Data), © Stadia Maps © OpenMapTiles © OpenStreetMap.", scopes: [], capabilities: ["Satellite tiles", "Tile health test"] },
    ],
    note: "Imagery terms: visualisation only. Do not extract, bulk-download, permanently cache or redistribute tiles.",
  },
  {
    id: "openstreetmap",
    name: "OpenStreetMap",
    monogram: "OSM",
    color: "#7ebc6f",
    tagline: "Public map data API (no account): live place ingestion + Studio road context. UNILORIN edits are never uploaded to OSM by this app.",
    category: "Mapping and Geographic Data",
    builtin: true,
    authMethod: "Public unauthenticated API (attribution required, fair-use)",
    docs: "https://wiki.openstreetmap.org/wiki/API",
    requiredEnv: [],
    services: [
      { id: "data", label: "OSM API", desc: "Bounding-box place/road fetches for ingestion and editing context. Reading public data is not an OSM account login.", scopes: [], capabilities: ["Capabilities check", "Bbox place fetch", "Road fetch for Studio"] },
    ],
  },
  {
    id: "osrm-local",
    name: "Local OSRM Routing",
    monogram: "R",
    color: "#f59e0b",
    tagline: "Your self-hosted foot/car routers (Docker containers). Independent of the public OSM API above.",
    category: "Developer Services",
    builtin: true,
    authMethod: "Self-hosted service URLs (VITE_OSRM_FOOT_URL / VITE_OSRM_CAR_URL, demo fallback)",
    docs: "https://github.com/Project-OSRM/osrm-backend/wiki/Running-OSRM",
    requiredEnv: [],
    services: [
      { id: "routing", label: "OSRM routing engine", desc: "Foot (port 5001) and car (port 5000) instances built from the campus extract. Rebuild via the Studio router pack after publishing network changes.", scopes: [], capabilities: ["Route computation", "Health ping"] },
    ],
  },
];

/** Derive the card status from actual config + connection + health evidence. */
export function deriveProviderStatus(
  provider: IntegrationProviderDef,
  conn: IntegrationConnectionView | undefined,
  configured: boolean,
  health?: ServiceHealth,
  hasAnyServiceConnected?: boolean,
): IntegrationUiStatus {
  if (provider.id === "esri") {
    if (!configured) return { label: "Awaiting Configuration", tone: "muted" };
    if (health?.state === "ok") return { label: "Connected", tone: "ok" };
    if (health?.state === "error") return { label: "Configuration Error", tone: "error" };
    return { label: "Ready to Connect", tone: "warn" };
  }
  if (provider.id === "stadia") {
    /* Domain authentication can work with no key at all, so "configured"
       only reflects the optional key. Status comes from the tile test. */
    if (health?.state === "ok") return { label: "Connected", tone: "ok" };
    if (health?.state === "error") return { label: "Configuration Error", tone: "error" };
    return configured ? { label: "Ready to Connect", tone: "warn" } : { label: "Domain auth / Not Tested", tone: "muted" };
  }
  if (provider.id === "openstreetmap") {
    if (health?.state === "ok") return { label: "Service Available", tone: "ok" };
    if (health?.state === "error") return { label: "Service Unavailable", tone: "error" };
    return { label: "Not Tested", tone: "muted" };
  }
  if (provider.id === "osrm-local") {
    if (health?.state === "ok") return { label: "Connected", tone: "ok" };
    if (health?.state === "error") return { label: "Service Unavailable", tone: "error" };
    return { label: "Not Tested", tone: "muted" };
  }
  if (conn) {
    if (conn.status === "expired") return { label: "Authentication Expired", tone: "error" };
    if (conn.status === "error") return { label: "Connection Error", tone: "error" };
    if (hasAnyServiceConnected && provider.id === "google") return { label: "Partially Connected", tone: "warn" };
    return { label: "Connected", tone: "ok" };
  }
  if (!configured) return { label: "Awaiting Configuration", tone: "muted" };
  return { label: "Ready to Connect", tone: "warn" };
}
