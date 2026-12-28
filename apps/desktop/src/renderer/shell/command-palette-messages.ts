import { useEffect, useMemo, useState } from "react";
import { searchableMessageText } from "@zeros/protocol/agent-messages";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import {
  bridgeMessageSearch,
  type MessageSearchHit,
} from "../platform/bridge/workspace-bridge";
import type { Workspace } from "../platform/git";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { remoteChatThread } from "../features/remote-hosts/open-remote-workspace";
import type { ChatThread } from "../state/store";
import { isRemoteWorkspaceRow } from "../state/remote-destination";
import { messageMatchLine, type PaletteMessageHit } from "./command-palette-model";

export const MESSAGE_SEARCH_MIN_LENGTH = 3;
export const MESSAGE_SEARCH_DEBOUNCE_MS = 250;
const LOCAL_LIMIT = 40;
const CLOUD_LIMIT = 10;
/** Each cloud workspace is its own mirror read; search the most recent few. */
export const MESSAGE_SEARCH_CLOUD_WORKSPACES = 8;
/** And each on another computer is a question to that computer. */
export const MESSAGE_SEARCH_REMOTE_WORKSPACES = 8;

/** A workspace on a computer that can answer now. */
export interface SearchableElsewhere {
  key: string;
  updatedAt: number | null;
}

interface SearchPlan {
  query: string;
  local: boolean;
  cloudFolders: string[];
  remoteFolders?: string[];
}

export function messageSearchPlan(
  query: string,
  workspaces: readonly Workspace[],
  elsewhere: readonly SearchableElsewhere[] = [],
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
  if (!local && !cloud.length && !elsewhere.length) return null;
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
    ...(elsewhere.length > 0 && {
      remoteFolders: [...elsewhere]
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.key.localeCompare(b.key))
        .slice(0, MESSAGE_SEARCH_REMOTE_WORKSPACES)
        .map((row) => row.key),
    }),
  };
}

type Search = (query: string, limit: number, folder?: string, chatIds?: readonly string[]) => Promise<MessageSearchHit[]>;

export interface MessageSearchResult {
  hits: PaletteMessageHit[];
  /** Nothing could be searched. */
  failed: boolean;
  /** A computer that didn't answer. */
  missed?: true;
}

const chatsThere = async (folder: string): Promise<ChatThread[]> =>
  ((await activeRemoteHostBridge()?.chats(folder)) ?? []).map((chat) => remoteChatThread(folder, chat));

/** Local searches the engine's index once, for the best message of each of
 * `localChatIds` (the chats that can be opened here); cloud reads each workspace's
 * history mirror, which never opens or wakes its machine. Another computer
 * searches its own chats, and `onHere` gets the rest while it does. */
export async function searchPaletteMessages(
  plan: SearchPlan,
  search: Search,
  { localChatIds = [], chatsOf = chatsThere, onHere }: {
    localChatIds?: readonly string[];
    chatsOf?: (folder: string) => Promise<ChatThread[]>;
    onHere?: (hits: PaletteMessageHit[]) => void;
  } = {},
): Promise<MessageSearchResult> {
  const found = (hits: readonly MessageSearchHit[], chats: readonly ChatThread[] = []) =>
    hits.flatMap(({ chatId, msgId, payload, createdAt }): PaletteMessageHit[] => {
      const line = messageMatchLine(searchableMessageText(payload), plan.query);
      const chat = chats.find((row) => row.id === chatId);
      return line ? [{ chatId, msgId, line, createdAt, ...(chat && { chat }) }] : [];
    });
  const hitsOf = (settled: readonly PromiseSettledResult<PaletteMessageHit[]>[]) =>
    settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  const here = Promise.allSettled([
    ...(plan.local && localChatIds.length ? [search(plan.query, LOCAL_LIMIT, undefined, localChatIds)] : []),
    ...plan.cloudFolders.map((folder) => search(plan.query, CLOUD_LIMIT, folder)),
  ].map((read) => read.then((hits) => found(hits))));
  const there = Promise.allSettled((plan.remoteFolders ?? []).map(async (folder) => {
    const hits = await search(plan.query, CLOUD_LIMIT, folder);
    return hits.length ? found(hits, await chatsOf(folder)) : [];
  }));
  const shown = await here;
  if (plan.remoteFolders) onHere?.(hitsOf(shown));
  const elsewhere = await there, all = [...shown, ...elsewhere];
  return {
    hits: hitsOf(all),
    failed: all.length > 0 && all.every((result) => result.status === "rejected"),
    ...(elsewhere.some((result) => result.status === "rejected") && { missed: true as const }),
  };
}

const NO_HITS: PaletteMessageHit[] = [];
const NO_CHATS: readonly string[] = [];

/** Debounced; only the exact query and scope that was searched is shown. When
 * the chats here change, it searches again and keeps its rows meanwhile. */
export function useCommandPaletteMessages(
  query: string,
  enabled: boolean,
  workspaces: readonly Workspace[],
  elsewhere: readonly SearchableElsewhere[] = [],
  localChatIds: readonly string[] = NO_CHATS,
) {
  const plan = enabled ? messageSearchPlan(query, workspaces, elsewhere) : null;
  const key = plan ? JSON.stringify(plan) : null;
  // By content: the list is new after every change to any chat.
  const chatList = useMemo(() => JSON.stringify(localChatIds), [localChatIds]);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{
    key: string;
    hits: PaletteMessageHit[];
    loading: boolean;
    failed: boolean;
    missed?: true;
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
      const done = (result: MessageSearchResult) => {
        if (current) setState({ key, ...result, loading: false });
      };
      if (!bridge) return done({ hits: NO_HITS, failed: false });
      void searchPaletteMessages(searched, (term, limit, folder, chatIds) =>
        bridgeMessageSearch(bridge, term, limit, folder, chatIds),
        {
          localChatIds: JSON.parse(chatList) as string[],
          // A slow computer doesn't hold back what is found here.
          onHere: (hits) => { if (current) setState({ key, hits, loading: true, failed: false }); },
        },
      ).then(done, () => done({ hits: NO_HITS, failed: true }));
    }, MESSAGE_SEARCH_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [key, retry, chatList]);
  const exact = !!key && state?.key === key;
  return {
    hits: exact ? state.hits : NO_HITS,
    loading: !!key && (!exact || state.loading),
    failed: exact && state.failed,
    missed: exact && !!state.missed,
    retry: () => setRetry((value) => value + 1),
  };
}
