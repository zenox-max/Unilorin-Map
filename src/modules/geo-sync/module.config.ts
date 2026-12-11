import type { ModuleConfig } from "../../core/registry/types";

export const config: ModuleConfig = {
  id: "geo-sync",
  enabled: true,
  dependsOn: [],
  permissions: ["geo.sync.read", "geo.sync.write"],
  database: ["studio_features"],
};
