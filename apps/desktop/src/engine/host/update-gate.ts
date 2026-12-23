// While Zeros is being updated here, no host lets anyone in: what a new version wrote before its updater accepted it is undone if it fails.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ownerAlive, readRegularFile } from "../../../../../scripts/exclusive-file-lock.mjs";
import { runningInstallation } from "./installation";
import { hostProfileLayout } from "./profile";
import { readPrivateFile } from "./private-file";
import { HOST_SERVICE_PREFIX, isMigrationCopy, loadPendingUpdate, PENDING_UPDATE, type PendingUpdate } from "./update-record";

export const HOST_UPDATING = "Zeros is being updated on this computer. Try again in a minute.";
const INTERRUPTED = "An update of Zeros on this computer was interrupted. Run zeros update again there to finish it.";
const UNREADABLE = "An unfinished update of Zeros on this computer can't be read. Run zeros update again there to finish it.";

export class HostUpdatingError extends Error {
  constructor(message = HOST_UPDATING) { super(message); }
}

/** An unfinished update whose new version is this one. `copies`: the profile's migration copies from before it. */
export interface WaitingUpdate { id: string; installation: string; copies: readonly string[] }

/**
 * Null when nothing keeps the profile at `root` from being used. Every way into a profile asks this, and only
 * {@link waitForUpdate} goes on with what it returns.
 */
export function openUpdate(root: string, installation = runningInstallation()): WaitingUpdate | null {
  if (!installation || !lstatSync(join(installation.root, PENDING_UPDATE), { throwIfNoEntry: false })) return null;
  let record: PendingUpdate | null;
  try { record = loadPendingUpdate(installation.root); } catch { throw new HostUpdatingError(UNREADABLE); }
  if (!record) return null;
  const service = record.services.find(({ label }) => label === serviceLabel(root));
  if (installation.version === record.from.version) {
    if (record.phase === "stopping" || record.phase === "publishing") return null;
    // Its databases can still be the new version's.
    const migrated = service && readdirSync(hostProfileLayout(root).dataDir).some(name => isMigrationCopy(name) && !service.copies.includes(name));
    if (record.phase === "rollback" && !migrated) return null;
  } else if (installation.version === record.to.version && service && !service.manual) {
    if (record.phase === "starting") return null;
    if (record.phase === "publishing") return { id: record.id, installation: installation.root, copies: service.copies };
  }
  // A profile the record doesn't name could not be given its data back.
  throw duringUpdate(installation.root);
}

/** Without an updater at work, waiting a minute helps nobody. */
export const duringUpdate = (installation: string) => new HostUpdatingError(updaterRuns(installation) ? HOST_UPDATING : INTERRUPTED);

function serviceLabel(root: string): string | undefined {
  try { return HOST_SERVICE_PREFIX + (JSON.parse(readPrivateFile(root, "service.json", 16_384) ?? "") as { profileId: string }).profileId; } catch { return undefined; }
}

/** Whether its new version still waits: until its updater lets it make its whole start, or an older one takes the record away. */
export function updateWaits(installation: string): boolean {
  if (!existsSync(join(installation, PENDING_UPDATE))) return false;
  try { return loadPendingUpdate(installation)?.phase !== "starting"; } catch { return true; }
}

/** Whether an updater works on it now. Without one it stays open until the next update. */
export function updaterRuns(installation: string): boolean {
  try {
    const owner = JSON.parse(readRegularFile(join(installation, "update.lock")) ?? "null");
    return !!owner && ownerAlive(owner);
  } catch { return false; }
}
