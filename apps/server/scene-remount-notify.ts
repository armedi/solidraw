import type { ViteDevServer } from "npm:vite@6.3.5";
import type { DevServerHandle } from "./preview-dev.ts";

/** Ask preview Vite to debounce a scene remount after a successful disk write. */
export function scheduleSceneRemountAfterWrite(
  dev: DevServerHandle,
  changedFile: string,
): void {
  const schedule = (dev.server as ViteDevServer & {
    __solidrawScheduleSceneRemount?: (file: string) => void;
  }).__solidrawScheduleSceneRemount;
  schedule?.(changedFile);
}
