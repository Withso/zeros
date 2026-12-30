// What runs in a workspace on another computer, for the start page of its Browser tabs.
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { PreviewServer } from "@zeros/protocol/remote-previews";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { pollWhileForeground } from "../../shared/lib/element-activity";
import { LOCAL_DEV_SERVERS_POLL_MS } from "./local-dev-servers";
import type { PageComputer } from "./remote-page-words";

export interface RemoteServers {
  /** As that computer said last. Null: it hasn't yet. */
  servers: readonly PreviewServer[] | null;
  /** This person may open none there. */
  refused: string | null;
  /** A new one each time it couldn't be asked. */
  failed: object | null;
}
const NOTHING: RemoteServers = { servers: null, refused: null, failed: null };
const FOLDERS = 32;
/** Refusals about the person or the workspace. Anything else is a look that failed. */
const RIGHTS = new Set(["capability-not-granted", "full-terminal-required", "isolation-unavailable", "not-a-member", "no-workspace"]);

const known = new Map<string, RemoteServers>(), looks = new Map<string, Promise<void>>(), listeners = new Set<() => void>();

function keep(folder: string, next: RemoteServers): void {
  known.delete(folder);
  known.set(folder, next);
  if (known.size > FOLDERS) known.delete(known.keys().next().value!);
  for (const listener of [...listeners]) listener();
}

/** One look at a time for each workspace, however many tabs wait for it. */
export function lookForRemoteServers(folder: string): Promise<void> {
  const under = looks.get(folder);
  if (under) return under;
  const look = (async () => {
    const before = known.get(folder) ?? NOTHING;
    try {
      const servers = await activeRemoteHostBridge()?.previewServers(folder);
      if (servers) keep(folder, { servers: JSON.stringify(servers) === JSON.stringify(before.servers) ? before.servers : servers, refused: null, failed: null });
    } catch (error) {
      if (error instanceof RemoteRefusedError && RIGHTS.has(error.reason)) keep(folder, { servers: null, refused: error.reason, failed: null });
      else keep(folder, { ...before, failed: {} });
    }
  })().finally(() => looks.delete(folder));
  looks.set(folder, look);
  return look;
}

export function useRemoteServers({ folder, reach, active }: { folder: string; reach: PageComputer["reach"]; active: boolean }): RemoteServers & { look: () => Promise<void> } {
  const read = () => known.get(folder) ?? NOTHING;
  const state = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, read, read);
  const looking = active && reach === "here";
  useEffect(() => looking ? pollWhileForeground(() => void lookForRemoteServers(folder), LOCAL_DEV_SERVERS_POLL_MS) : undefined, [folder, looking]);
  const look = useCallback(() => lookForRemoteServers(folder), [folder]);
  return { ...state, look };
}

export function forgetRemoteServersForTests(): void {
  known.clear();
  looks.clear();
}
