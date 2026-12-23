import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describeHost, HostAdminChannel } from "./admin-channel";
import { readHostIdentity } from "./host-db";
import type { Installation } from "./installation";
import { removePrivateFile, writePrivateFile } from "./private-file";
import { canonicalHostPath } from "./profile";
import { openHostProfile, type OpenHostProfileDeps } from "./start";
import { openUpdate, updaterRuns } from "./update-gate";
import { PENDING_UPDATE, UPDATE_WAIT } from "./update-record";

/**
 * The first step of every host's start. A new version proves here that it runs and can open its databases, answers its
 * updater, and does nothing else until that has accepted it. False: it was asked to stop meanwhile.
 */
export async function waitForUpdate(profileRoot: string, options: {
  say: (line: string) => void; signal?: AbortSignal; pollMs?: number; installation?: Installation; open?: OpenHostProfileDeps;
}): Promise<boolean> {
  const root = canonicalHostPath(profileRoot), update = openUpdate(root, options.installation);
  if (!update) return true;
  const expectRoot = lstatSync(root, { bigint: true });
  // Without it a failed version's databases stay as they are, for the owner to decide.
  writePrivateFile(root, UPDATE_WAIT, update.id, { exclusive: false });
  const profile = openHostProfile({ root }, { ...options.open, expectRoot, installation: options.installation, duringUpdate: update.id });
  const stop = new AbortController(), startedAt = Date.now(), identity = readHostIdentity(profile.hostDb) ?? { hostId: "", profileId: "" };
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal, end = () => stop.abort();
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, end);
  const channel = new HostAdminChannel({
    admin: null, prepareUpdate: () => true, requestStop: end,
    profileRoot: profile.layout.root, runtimeDir: profile.layout.runtimeDir,
    status: () => ({ ...describeHost({
      admin: { listControllers: () => [], listRepositories: () => [] }, profile: { ...profile, identity }, startedAt,
      services: {}, controllerSocket: null, adminSocket: channel.socketPath,
    }), updating: true }),
  });
  try {
    await channel.start();
    options.say("Zeros is being updated. No device can use this computer until that is finished.");
    for (let told = false; existsSync(join(update.installation, PENDING_UPDATE)); await sleep(options.pollMs ?? 250, undefined, { signal })) {
      if (told || updaterRuns(update.installation)) continue;
      told = true;
      options.say("The update was interrupted. This computer stays closed to devices until zeros update is run again here.");
    }
    removePrivateFile(root, UPDATE_WAIT);
    return true;
  } catch (error) {
    if (signal.aborted) return false;
    throw error;
  } finally {
    for (const name of ["SIGINT", "SIGTERM"] as const) process.off(name, end);
    await channel.stop();
    profile.release();
  }
}
