export type RouteHandler = (request: Request) => Response | Promise<Response>;

export type RouteDefinition = {
  method: string;
  path: string;
  handler: RouteHandler;
};

export type ModuleContext = {
  services: ServiceRegistry;
  routes: RouteRegistry;
  events: EventRegistry;
};

export type ModuleDefinition = {
  id: string;
  register(context: ModuleContext): void | (() => void) | Promise<void | (() => void)>;
};

export type ModuleConfig = {
  id: string;
  enabled?: boolean;
  dependsOn?: string[];
  permissions?: string[];
  database?: string[];
};

export interface ServiceRegistry {
  register<T>(moduleId: string, name: string, service: T): void;
  get<T>(name: string): T | undefined;
  unregisterModule(moduleId: string): void;
}

export interface RouteRegistry {
  register(moduleId: string, route: RouteDefinition): void;
  match(method: string, path: string): RouteDefinition | undefined;
  dispatch(request: Request): Promise<Response>;
  unregisterModule(moduleId: string): void;
}

export interface EventRegistry {
  on(moduleId: string, event: string, listener: (payload: unknown) => void): void;
  emit(event: string, payload: unknown): void;
  unregisterModule(moduleId: string): void;
}
