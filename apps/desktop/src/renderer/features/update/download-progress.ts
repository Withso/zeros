import type { UpdaterStatus } from "../../platform/updater";

/** Whole percent of the update received, or null while its size is unknown. */
export function downloadPercent(status: UpdaterStatus): number | null {
  if (status.kind !== "downloading" || !status.total || status.total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((status.downloaded / status.total) * 100)));
}
