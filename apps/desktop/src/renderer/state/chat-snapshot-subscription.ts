import {
  bridgeChatSnapshot,
  type ChatSnapshotWire,
} from "../platform/bridge/workspace-bridge";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type ChatSnapshotRefresh } from "../platform/bridge/workspace-runtime-client";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { chatSyncMetrics, LOCAL_CHAT_OWNER, type ChatSyncMetrics } from "./chat-sync-metrics";
import { logEvent } from "../platform/observability/logging/renderer-log";

/** A painted numbered change: the worker run's epoch (first 8 characters) and number pair it across Macs. Times are
 * this Mac's wall clock; `receiptToPaintMs` is measured on its monotonic clock. No titles or chat IDs. Every Mac,
 * including the one that made the edit, traces from the worker's notice, so pairs compare like with like; the editing
 * Mac's own optimistic paint, before that notice, is not what is measured. */
export interface ChatPaintTrace { epoch: string; sequence: number; receivedAtMs: number; paintedAtMs: number; receiptToPaintMs: number }
interface PendingTrace { owner: string; epoch: string; sequence: number; at: number; wall: number }
const MAX_PENDING_TRACES = 64;
const MAX_TRACES_PER_MINUTE = 120;

/** After the renderer has had a frame to paint what was just applied. `framed` runs as that frame starts, so what
 * is applied later waits for the next one. */
function afterPaint(framed: () => void, callback: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => { framed(); setTimeout(callback, 0); });
  else { framed(); setTimeout(callback, 0); }
}

/** The persistence controller's read-before-write subscription. */
export function subscribeChatSnapshots(options: {
  bridge: RuntimeClient;
  onSnapshot: (snapshot: ChatSnapshotWire) => void;
  onLocalReadinessChange: () => void;
  onError: (error: unknown) => void;
  metrics?: ChatSyncMetrics;
  /** One line per painted numbered cloud change, for pairing two Macs' logs; defaults to the app log. */
  trace?: (line: ChatPaintTrace) => void;
}): () => void {
  const metrics = options.metrics ?? chatSyncMetrics;
  const trace = options.trace ?? (line => logEvent("chat_change_painted", { ...line }, ["sync", "chats"]));
  // Numbered changes waiting for the first applied snapshot read after them, then for the next frame.
  let traces: PendingTrace[] = [];
  // Traces applied and waiting for the next frame; one batch, bounded with `traces`.
  let painting: PendingTrace[] | null = null;
  let traced = { minute: 0, count: 0 };
  let cancelled = false;
  let pullId = 0;
  let localPullId = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let localRetry: ReturnType<typeof setTimeout> | undefined;
  const retryLocal = () => {
    clearTimeout(localRetry);
    if (options.bridge.status === "connected")
      localRetry = setTimeout(() => void reconcile("local"), 2_000);
  };
  const reconcile = async (refresh: ChatSnapshotRefresh = "all") => {
    if (
      !(options.bridge instanceof WorkspaceRuntimeClient) &&
      options.bridge.status !== "connected"
    )
      return;
    const id = ++pullId;
    const refreshLocal = refresh === "all" || refresh === "local";
    const localId = refreshLocal ? ++localPullId : localPullId;
    if (refreshLocal) clearTimeout(localRetry);
    else if (refresh !== "retained") clearTimeout(retry);
    const startedAt = metrics.pullStarted();
    try {
      const snapshot = await bridgeChatSnapshot(options.bridge, refresh);
      if (cancelled) return;
      // Only owners whose data in this reply was read after the pull began can close an open change: Local when this
      // pull refreshed it and it is confirmed, a cloud workspace when its rows came from a read that started later.
      const freshAt = new Map(Object.entries(snapshot.cloudReadAt ?? {}));
      if ((refresh === "all" || refresh === "local" || refresh === "retained") && snapshot.confirmedLocalChats !== false)
        freshAt.set(LOCAL_CHAT_OWNER, startedAt);
      metrics.pullSettled(startedAt, id === pullId ? "applied" : "superseded", freshAt);
      // A cloud publication must not cancel Local's recovery. Partial results
      // can publish confirmed cloud data, but cannot complete the Local pull.
      if (refreshLocal && localId === localPullId && snapshot.confirmedLocalChats === false)
        retryLocal();
      if (id === pullId && snapshot.confirmedLocalChats !== false) clearTimeout(localRetry);
      if (!cancelled && id === pullId) {
        options.onSnapshot(snapshot);
        // Only a change whose workspace this snapshot shows as read at or after it arrived was painted by it.
        const shown = (pending: PendingTrace) => pending.at <= startedAt && (freshAt.get(pending.owner) ?? -Infinity) >= pending.at;
        const ready = traces.filter(shown);
        if (ready.length) {
          traces = traces.filter(pending => !shown(pending));
          if (painting) painting.push(...ready);
          else {
            painting = ready;
            let batch: PendingTrace[] = [];
            afterPaint(() => { batch = painting ?? []; painting = null; }, () => {
              if (cancelled) return;
              const now = performance.now(), wall = Date.now(), minute = Math.floor(wall / 60_000);
              if (traced.minute !== minute) traced = { minute, count: 0 };
              for (const pending of batch) {
                metrics.painted(now - pending.at);
                if (traced.count++ < MAX_TRACES_PER_MINUTE)
                  trace({ epoch: pending.epoch, sequence: pending.sequence, receivedAtMs: pending.wall, paintedAtMs: wall, receiptToPaintMs: Math.round(now - pending.at) });
              }
            });
          }
        }
      }
    } catch (error) {
      if (!cancelled) metrics.pullSettled(startedAt, "failed");
      if (cancelled || (refreshLocal ? localId !== localPullId : id !== pullId)) return;
      options.onError(error);
      if (refreshLocal) retryLocal();
      else if (refresh !== "retained") retry = setTimeout(() => void reconcile(refresh), 2_000);
    }
  };
  const offChanged = options.bridge.on("DB_CHANGED", (raw) => {
    const { kinds, cloudWorkspace, workspaceId, workspaceIds, snapshotPublication, chatChangeAt, chatChangeSource, chatChangeFeed } = raw as unknown as Record<string, unknown>;
    if (!Array.isArray(kinds) || !kinds.includes("chats")) return;
    if (snapshotPublication === true) { void reconcile("retained"); return; }
    const ids = [cloudWorkspace, workspaceId, ...(Array.isArray(workspaceIds) ? workspaceIds : [])];
    const owners = [...new Set(ids.filter((id): id is string => typeof id === "string" && !!parseCloudWorkspaceKey(id)))];
    // A malformed cloud owner must not turn into a Local/global refresh.
    if (cloudWorkspace !== undefined && !owners.length) return;
    if (!owners.length) options.onLocalReadinessChange();
    // A published read is not a new change: its notification already opened one, and opening another would wait for a later read.
    if (chatChangeSource === "read") metrics.reread();
    // A teammate-view event starts no read that could show it, so it is counted but not timed.
    else if (chatChangeSource === "mirror") metrics.mirrorChange();
    else metrics.change(owners.length ? owners : [LOCAL_CHAT_OWNER], typeof chatChangeAt === "number" ? chatChangeAt : undefined, chatChangeSource === "delta");
    const feed = (chatChangeFeed ?? {}) as { epoch?: unknown; sequence?: unknown };
    if (chatChangeSource === "delta" && owners.length === 1 && typeof feed.epoch === "string" && Number.isSafeInteger(feed.sequence) &&
        traces.length + (painting?.length ?? 0) < MAX_PENDING_TRACES)
      traces.push({ owner: owners[0]!, epoch: feed.epoch.slice(0, 8), sequence: feed.sequence as number,
        at: typeof chatChangeAt === "number" ? chatChangeAt : performance.now(), wall: Date.now() });
    void reconcile(owners.length ? owners : "local");
  });
  const offStatus = options.bridge.onStatusChange((status) => {
    options.onLocalReadinessChange();
    localPullId++;
    clearTimeout(localRetry);
    if (status === "connected") void reconcile("local");
  });
  void reconcile();
  return () => {
    cancelled = true;
    pullId++;
    clearTimeout(retry);
    clearTimeout(localRetry);
    offChanged();
    offStatus();
    metrics.end();
  };
}
