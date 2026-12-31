import { useCallback, useMemo, useSyncExternalStore } from "react";
import { parseCloudScopedId, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { accountStreamLive, accountStreamLiveTurn, subscribeAccountStreamLive } from "../state/cloud-account-stream";

export type CloudLiveTurn = "waiting" | "working" | null;
const NO_TURNS: ReadonlyMap<string, Exclude<CloudLiveTurn, null>> = new Map();

/** A cloud workspace's turn on any Mac (live-v1), or that of one chat by its id; null for Local rows and while the stream proves nothing. */
export function cloudLiveTurnOf(path: string): CloudLiveTurn {
  const chat = parseCloudScopedId(path), target = chat ? null : parseCloudWorkspaceKey(path);
  if (chat) return accountStreamLiveTurn(accountStreamLive(), chat.workspaceId, chat.id);
  return target && !target.relativePath ? accountStreamLiveTurn(accountStreamLive(), target.workspaceId) : null;
}

export function useCloudLiveTurn(path: string): CloudLiveTurn {
  const read = useCallback(() => cloudLiveTurnOf(path), [path]);
  return useSyncExternalStore(subscribeAccountStreamLive, read, read);
}

export function useCloudWaitingChat(chatIds: readonly string[] | null): string | null {
  const read = useCallback(() => chatIds?.find(id => cloudLiveTurnOf(id) === "waiting") ?? null, [chatIds]);
  return useSyncExternalStore(subscribeAccountStreamLive, read, read);
}

/** Each listed cloud workspace's live turn, read as one string so the list re-renders only when one flips. */
export function useCloudLiveTurns(workspaces: readonly { id: string; path: string }[]): ReadonlyMap<string, Exclude<CloudLiveTurn, null>> {
  const read = useCallback(() => {
    let out = "";
    for (const workspace of workspaces) {
      const turn = cloudLiveTurnOf(workspace.path);
      if (turn) out += `${workspace.id}\u0000${turn}\u0001`;
    }
    return out;
  }, [workspaces]);
  const key = useSyncExternalStore(subscribeAccountStreamLive, read, read);
  return useMemo(() => {
    if (!key) return NO_TURNS;
    const turns = new Map<string, Exclude<CloudLiveTurn, null>>();
    for (const entry of key.split("\u0001")) {
      const [id, turn] = entry.split("\u0000");
      if (id && (turn === "waiting" || turn === "working")) turns.set(id, turn);
    }
    return turns;
  }, [key]);
}
