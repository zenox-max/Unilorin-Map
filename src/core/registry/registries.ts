import type { EventRegistry, RouteDefinition, RouteRegistry, ServiceRegistry } from "./types";

export class InMemoryServiceRegistry implements ServiceRegistry {
  private readonly entries = new Map<string, { moduleId: string; value: unknown }>();

  register<T>(moduleId: string, name: string, service: T): void {
    const existing = this.entries.get(name);
    if (existing) throw new Error(`Service '${name}' already registered by module '${existing.moduleId}'.`);
    this.entries.set(name, { moduleId, value: service });
  }

  get<T>(name: string): T | undefined {
    return this.entries.get(name)?.value as T | undefined;
  }

  unregisterModule(moduleId: string): void {
    for (const [name, entry] of this.entries) if (entry.moduleId === moduleId) this.entries.delete(name);
  }
}

export class InMemoryRouteRegistry implements RouteRegistry {
  private readonly entries = new Map<string, { moduleId: string; route: RouteDefinition }>();

  register(moduleId: string, route: RouteDefinition): void {
    const method = route.method.trim().toUpperCase();
    if (!/^[A-Z]+$/.test(method)) throw new Error(`Module '${moduleId}' registered an invalid route method.`);
    if (!route.path.startsWith("/") || route.path.includes("..") || route.path.includes("?")) {
      throw new Error(`Module '${moduleId}' registered invalid route path '${route.path}'.`);
    }
    const key = `${method} ${route.path}`;
    const existing = this.entries.get(key);
    if (existing) throw new Error(`Route '${key}' already registered by module '${existing.moduleId}'.`);
    this.entries.set(key, { moduleId, route: { ...route, method } });
  }

  match(method: string, path: string): RouteDefinition | undefined {
    return this.entries.get(`${method.toUpperCase()} ${path}`)?.route;
  }

  async dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = this.match(request.method, url.pathname);
    return route ? route.handler(request) : new Response("Not Found", { status: 404 });
  }

  unregisterModule(moduleId: string): void {
    for (const [key, entry] of this.entries) if (entry.moduleId === moduleId) this.entries.delete(key);
  }
}

export class InMemoryEventRegistry implements EventRegistry {
  private readonly listeners = new Map<string, Array<{ moduleId: string; listener: (payload: unknown) => void }>>();

  on(moduleId: string, event: string, listener: (payload: unknown) => void): void {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push({ moduleId, listener });
    this.listeners.set(event, listeners);
  }

  emit(event: string, payload: unknown): void {
    for (const entry of this.listeners.get(event) ?? []) entry.listener(payload);
  }

  unregisterModule(moduleId: string): void {
    for (const [event, listeners] of this.listeners) {
      const remaining = listeners.filter((entry) => entry.moduleId !== moduleId);
      if (remaining.length) this.listeners.set(event, remaining);
      else this.listeners.delete(event);
    }
  }
}
