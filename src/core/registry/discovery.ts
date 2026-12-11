import type { ModuleConfig, ModuleDefinition } from "./types";

type ModuleExports = { default: ModuleDefinition };
type ModuleEntry = { config: ModuleConfig; definition: ModuleDefinition };
const approvedConfigs = import.meta.glob<ModuleConfig>("../../modules/*/module.config.ts", {
  eager: true,
  import: "config",
});
const approvedEntries = import.meta.glob<ModuleExports>("../../modules/*/index.ts");
const ID_PATTERN = /^[a-z][a-z0-9-]*$/;

function validateConfig(file: string, value: unknown): ModuleConfig {
  if (typeof value !== "object" || value === null) throw new Error(`Invalid module config '${file}': expected an object.`);
  const config = value as Partial<ModuleConfig>;
  if (typeof config.id !== "string" || !ID_PATTERN.test(config.id)) {
    throw new Error(`Invalid module id in '${file}'. Use lowercase letters, numbers, and hyphens.`);
  }
  if (config.enabled !== undefined && typeof config.enabled !== "boolean") throw new Error(`Invalid enabled flag in '${file}'.`);
  if (config.dependsOn !== undefined && (!Array.isArray(config.dependsOn) || config.dependsOn.some((id) => typeof id !== "string"))) {
    throw new Error(`Invalid dependsOn list in '${file}'.`);
  }
  if (config.permissions !== undefined && (!Array.isArray(config.permissions) || config.permissions.some((item) => typeof item !== "string"))) {
    throw new Error(`Invalid permissions in '${file}'.`);
  }
  if (config.database !== undefined && (!Array.isArray(config.database) || config.database.some((item) => typeof item !== "string"))) {
    throw new Error(`Invalid database dependencies in '${file}'.`);
  }
  return config as ModuleConfig;
}

function orderConfigs(configs: ModuleConfig[]): ModuleConfig[] {
  const byId = new Map(configs.map((config) => [config.id, config]));
  const enabled = configs.filter((config) => config.enabled !== false);
  const enabledById = new Map(enabled.map((config) => [config.id, config]));
  const state = new Map<string, "visiting" | "done">();
  const ordered: ModuleConfig[] = [];
  const visit = (config: ModuleConfig, chain: string[]): void => {
    if (state.get(config.id) === "done") return;
    if (state.get(config.id) === "visiting") throw new Error(`Circular module dependency: ${[...chain, config.id].join(" -> ")}.`);
    state.set(config.id, "visiting");
    for (const dependency of config.dependsOn ?? []) {
      if (!byId.has(dependency)) throw new Error(`Module '${config.id}' requires missing module '${dependency}'.`);
      const required = enabledById.get(dependency);
      if (!required) throw new Error(`Module '${config.id}' requires disabled module '${dependency}'.`);
      visit(required, [...chain, config.id]);
    }
    state.set(config.id, "done");
    ordered.push(config);
  };
  for (const config of enabled) visit(config, []);
  return ordered;
}

export async function discoverModules(): Promise<ModuleEntry[]> {
  const configs: ModuleConfig[] = [];
  const ids = new Set<string>();
  for (const [file, value] of Object.entries(approvedConfigs)) {
    const config = validateConfig(file, value);
    const folderId = file.split("/").at(-2);
    if (folderId !== config.id) throw new Error(`Module folder '${folderId}' does not match configured id '${config.id}'.`);
    if (ids.has(config.id)) throw new Error(`Duplicate module id '${config.id}'.`);
    ids.add(config.id);
    configs.push(config);
  }

  const ordered = orderConfigs(configs);
  const entries: ModuleEntry[] = [];
  for (const config of ordered) {
    const path = `../../modules/${config.id}/index.ts`;
    const importer = approvedEntries[path];
    if (!importer) throw new Error(`Module '${config.id}' is missing its approved index.ts entry.`);
    const exports = await importer();
    const definition = exports?.default;
    if (!definition || typeof definition !== "object" || definition.id !== config.id || typeof definition.register !== "function") {
      throw new Error(`Invalid module '${config.id}': entry must default-export a matching module definition.`);
    }
    entries.push({ config, definition });
  }
  return entries;
}
