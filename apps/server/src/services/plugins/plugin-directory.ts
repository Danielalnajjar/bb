import { join } from "node:path";
import { resolveServerPluginRoot } from "@bb/config/server";

export type PluginDirectoryPart = "data.db" | "logs" | "secrets" | "files";

export function pluginDirectory(
  dataDir: string,
  pluginId: string,
  part: PluginDirectoryPart,
): string {
  return join(resolveServerPluginRoot(dataDir, pluginId), part);
}
