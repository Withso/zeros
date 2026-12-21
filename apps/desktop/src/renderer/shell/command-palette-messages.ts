import { useEffect, useState } from "react";
import { searchableMessageText } from "@zeros/protocol/agent-messages";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import {
  bridgeMessageSearch,
  type MessageSearchHit,
} from "../platform/bridge/workspace-bridge";
import type { Workspace } from "../platform/git";
import { isRemoteWorkspaceRow } from "../state/remote-destination";
import { messageMatchLine, type PaletteMessageHit } from "./command-palette-model";

export const MESSAGE_SEARCH_MIN_LENGTH = 3;
export const MESSAGE_SEARCH_DEBOUNCE_MS = 250;
const LOCAL_LIMIT = 40;
const CLOUD_LIMIT = 10;
/** Each cloud workspace is its own mirror read; search the most recent few. */
export const MESSAGE_SEARCH_CLOUD_WORKSPACES = 8;

interface SearchPlan {
  query: string;
  local: boolean;
  cloudFolders: string[];
}

export function messageSearchPlan(
  query: string,
  workspaces: readonly Workspace[],
): SearchPlan | null {
  const term = query.trim();
  if (term.length < MESSAGE_SEARCH_MIN_LENGTH) return null;
  let local = false;
  const cloud: Workspace[] = [];
  for (const workspace of workspaces) {
    if (isRemoteWorkspaceRow(workspace)) continue;
    if (isCloudWorkspace(workspace.path)) cloud.push(workspace);
    else if (workspace.placement !== "cloud") local = true;
  }
  if (!local && !cloud.length) return null;
  cloud.sort(
    (a, b) =>
      (b.lastActiveAt ?? b.createdAt) - (a.lastActiveAt ?? a.createdAt) ||
      a.id.localeCompare(b.id),
  );
  return {
    query: term,
    local,
    cloudFolders: [
      ...new Set(
        cloud
          .slice(0, MESSAGE_SEARCH_CLOUD_WORKSPACES)
          .map((workspace) => workspace.path),
      ),
    ],
  };
}

type Search = (query: string, limit: number, folder?: string) => Promise<MessageSearchHit[]>;

/** Local searches the engine's index once; cloud reads each workspace's
 * history mirror, which never opens or wakes its machine. */
export async function searchPaletteMessages(
  plan: SearchPlan,
  search: Search,
): Promise<{ hits: PaletteMessageHit[]; failed: boolean }> {
  const reads = [
    ...(plan.local ? [search(plan.query, LOCAL_LIMIT)] : []),
    ...plan.cloudFolders.map((folder) => search(plan.query, CLOUD_LIMIT, folder)),
  ];
  const settled = await Promise.allSettled(reads);
  const hits: PaletteMessageHit[] = [];
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    for (const hit of result.value) {
      const line = messageMatchLine(searchableMessageText(hit.payload), plan.query);
      if (line)
        hits.push({ chatId: hit.chatId, msgId: hit.msgId, line, createdAt: hit.createdAt });
    }
  }
  return {
    hits,
    failed: reads.length > 0 && settled.every((result) => result.status === "rejected"),
  };
}

const NO_HITS: PaletteMessageHit[] = [];

/** Debounced; only the exact query and scope that was searched is shown. */
export function useCommandPaletteMessages(
  query: string,
  enabled: boolean,
  workspaces: readonly Workspace[],
) {
  const plan = enabled ? messageSearchPlan(query, workspaces) : null;
  const key = plan ? JSON.stringify(plan) : null;
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{
    key: string;
    hits: PaletteMessageHit[];
    loading: boolean;
    failed: boolean;
  } | null>(null);
  useEffect(() => {
    if (!key) return;
    const searched = JSON.parse(key) as SearchPlan;
    let current = true;
    setState((previous) =>
      previous?.key === key
        ? { ...previous, loading: true, failed: false }
        : { key, hits: NO_HITS, loading: true, failed: false },
    );
    const timer = setTimeout(() => {
      const bridge = getActiveBridge();
      const done = (result: { hits: PaletteMessageHit[]; failed: boolean }) => {
        if (current) setState({ key, ...result, loading: false });
      };
      if (!bridge) return done({ hits: NO_HITS, failed: false });
      void searchPaletteMessages(searched, (term, limit, folder) =>
        bridgeMessageSearch(bridge, term, limit, folder),
      ).then(done, () => done({ hits: NO_HITS, failed: true }));
    }, MESSAGE_SEARCH_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [key, retry]);
  const exact = !!key && state?.key === key;
  return {
    hits: exact ? state.hits : NO_HITS,
    loading: !!key && (!exact || state.loading),
    failed: exact && state.failed,
    retry: () => setRetry((value) => value + 1),
  };
}
