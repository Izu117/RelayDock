import { flowMapModel } from "./flow-map-model.ts";
import type { Connection, OfficeSnapshot } from "./office-snapshot.ts";

/**
 * The browser tab title, from real data only (the preview never reaches it): running projects first, then pending gates,
 * else the plain view title. Only a connected snapshot can claim either count.
 */
export function tabTitle(connection: Connection, snapshot: OfficeSnapshot | null, now: number, viewTitle: string): string {
  if (connection === "connected" && snapshot) {
    const map = flowMapModel(connection, snapshot, now);
    const running = map.projects.filter((project) => project.tone === "running").length;
    if (running > 0) return `● ${running} running · RelayDock`;
    const gates = map.projects.reduce((sum, project) => sum + project.gateCount, 0);
    if (gates > 0) return `▲ ${gates} gates · RelayDock`;
  }
  return `RelayDock · ${viewTitle}`;
}
