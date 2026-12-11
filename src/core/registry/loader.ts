import { discoverModules } from "./discovery";
import { InMemoryEventRegistry, InMemoryRouteRegistry, InMemoryServiceRegistry } from "./registries";
import type { ModuleConfig } from "./types";

export type RegisteredModule = { config: ModuleConfig; dispose?: () => void };

export class ModuleRegistry {
  readonly services = new InMemoryServiceRegistry();
  readonly routes = new InMemoryRouteRegistry();
  readonly events = new InMemoryEventRegistry();
  private readonly registered = new Map<string, RegisteredModule>();
  private readonly disabled = new Set<string>();

  async initialize(): Promise<void> {
    const discoveredModules = (await discoverModules()).filter((module) => !this.disabled.has(module.config.id));
    const desired = new Set(discoveredModules.map((module) => module.config.id));
    for (const id of [...this.registered.keys()]) if (!desired.has(id)) this.unregister(id);
    for (const discovered of discoveredModules) {
      const { config, definition } = discovered;
      if (this.registered.has(config.id)) continue;
      try {
        const dispose = await definition.register({ services: this.services, routes: this.routes, events: this.events });
        this.registered.set(config.id, { config, dispose: typeof dispose === "function" ? dispose : undefined });
        console.info(`[modules] registered ${config.id}`);
      } catch (error) {
        this.unregister(config.id);
        throw new Error(`[modules] failed to register '${config.id}': ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  disable(moduleId: string): void {
    this.disabled.add(moduleId);
    this.unregister(moduleId);
  }

  enable(moduleId: string): void {
    this.disabled.delete(moduleId);
  }

  permissionsFor(moduleId: string): string[] {
    return [...(this.registered.get(moduleId)?.config.permissions ?? [])];
  }

  databaseDependenciesFor(moduleId: string): string[] {
    return [...(this.registered.get(moduleId)?.config.database ?? [])];
  }

  unregister(moduleId: string): void {
    const entry = this.registered.get(moduleId);
    try { entry?.dispose?.(); } finally {
      this.routes.unregisterModule(moduleId);
      this.services.unregisterModule(moduleId);
      this.events.unregisterModule(moduleId);
      this.registered.delete(moduleId);
    }
  }

  unregisterAll(): void {
    for (const id of [...this.registered.keys()].reverse()) this.unregister(id);
  }

  list(): string[] {
    return [...this.registered.keys()];
  }
}

export async function loadModules(): Promise<ModuleRegistry> {
  const registry = new ModuleRegistry();
  await registry.initialize();
  return registry;
}
