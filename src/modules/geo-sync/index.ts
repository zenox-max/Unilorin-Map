import { config } from "./module.config";
import type { ModuleDefinition } from "../../core/registry/types";
import { GeographicSyncRegistry } from "./sync-registry";

/**
 * geo-sync module — auto-discovered by the module registry
 * (src/core/registry/discovery.ts globs `modules/*&#47;module.config.ts`),
 * so adding geographic features or future sync systems never requires
 * editing main.ts or any registration list. The host application registers
 * its system adapters (map layers, search, 3D, routing, backend) with the
 * `geographic-sync` service on startup.
 */
const definition: ModuleDefinition = {
  id: config.id,
  register({ services, routes, events }) {
    const registry = new GeographicSyncRegistry();
    services.register(config.id, "geographic-sync", registry);
    routes.register(config.id, {
      method: "GET",
      path: "/api/geo-sync/status",
      handler: () => Response.json(registry.summary()),
    });
    events.on(config.id, "geo:feature-published", (payload) => {
      const detail = (payload as { detail?: unknown } | undefined)?.detail;
      registry.addLog("info", `geo:feature-published ${JSON.stringify(detail ?? {})}`);
    });
    return () => undefined;
  },
};

export { config };
export { GeographicSyncRegistry };
export default definition;
