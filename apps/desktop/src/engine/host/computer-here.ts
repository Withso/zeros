// This computer's own folder, for a command that names none. Only from what lies here: nobody is asked.
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { builtPlace, INSTALL_FOLDER } from "../../cli-place";
import { runningDirectHosts } from "./direct-registration";
import { HostDirectoryStore } from "./directory-store";
import { readHostIdentity } from "./host-db";
import { canonicalHostPath } from "./profile";
import { hostServiceLabel } from "./service-definition";
import { SERVICE_EXIT } from "./service-exit";
import { installedServices, serviceCommand } from "./service-inventory";
import { readServiceMarker, SERVICE_MARKER_FILE } from "./service-marker";
import { openHostProfile } from "./start";

export const REMOVED_HERE = "This computer was removed from your account. Run zeros setup to add it again.";

export const there = (at: string) => !!lstatSync(at, { throwIfNoEntry: false });

/** Where `zeros setup` puts this computer first. Null in a build that isn't installed as one. */
export const firstFolder = (home: string): string | null => builtPlace && join(home, INSTALL_FOLDER, "profile");

/** A computer that can't be opened any more stays where it is, as its workspaces do. The next one lies beside it. */
export function latest(first: string): { root: string; next: string } {
  let root = first, n = 2;
  for (; there(`${first}-${n}`); n++) root = `${first}-${n}`;
  return { root, next: `${first}-${n}` };
}

/** Every host here that isn't the app's: one that the system keeps running, or one in a terminal. Throws where they contradict each other. */
export function hostsHere(): Map<string, string> {
  const profiles = new Map<string, string>();
  const add = (id: string, root?: string) => {
    if (!root || !isAbsolute(root) || resolve(root) !== root || !z.uuid().safeParse(id).success ||
        (profiles.has(id) && profiles.get(id) !== root)) throw Error();
    profiles.set(id, root);
  };
  const prefix = hostServiceLabel("");
  for (const service of installedServices(prefix))
    add(service.label.slice(prefix.length), serviceCommand(service, ["host"], ["--profile"])?.selector[1]);
  if (process.platform !== "win32") for (const live of runningDirectHosts()) add(live.profileId, live.profileRoot);
  return profiles;
}

/** The folder of the one computer that is set up here, whether it runs or not. Null without one, and with several. */
export function onlyHostHere(home = homedir()): string | null {
  try {
    const roots = new Set(hostsHere().values()), first = firstFolder(home), own = first && latest(first).root;
    if (own && there(own)) roots.add(canonicalHostPath(own));
    return roots.size === 1 ? [...roots][0]! : null;
  } catch { return null; }
}

/** Whether Zeros told this computer that its owner removed it, and nobody set it up since. An organization's isn't added by `zeros setup`. */
export function removedHere(home = homedir()): boolean {
  const first = firstFolder(home);
  if (!first) return false;
  const { root } = latest(first);
  // Opening a profile takes seconds on Windows, so only one that stopped for good.
  if (!there(join(root, SERVICE_MARKER_FILE))) return false;
  try {
    const profile = openHostProfile({ root });
    try {
      const id = readHostIdentity(profile.hostDb)?.profileId;
      return !!id && readServiceMarker(profile.layout.root, id)?.code === SERVICE_EXIT.ended &&
        new HostDirectoryStore(profile.hostDb).read()?.directory?.machine.kind === "personal";
    } finally { profile.release(); }
  } catch { return false; }
}
