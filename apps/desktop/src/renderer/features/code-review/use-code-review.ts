import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type {
  CodeReviewThread,
  CodeReviewListResult,
} from "@zeros/protocol/code-review";
import { CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY } from "@zeros/protocol/code-review";
import {
  createCodeReviewThread,
  deleteCodeReviewComment,
  editCodeReviewComment,
  listCodeReviewThreads,
  replyCodeReviewThread,
  setCodeReviewThreadResolved,
} from "@/renderer/platform/bridge/code-review-bridge";
import { useCloudGithubPrScope } from "../../platform/cloud-github-pr-scope";
import { namesRemote } from "@/renderer/platform/bridge/cloud-runtime-wire";
import { remoteUnsupportedError } from "@/renderer/platform/bridge/remote-unavailable";
import { codeReviewAvailable, codeReviewTarget, githubReviewAvailable, useCodeReviewAvailable } from "@/renderer/platform/bridge/code-review-availability";
import {
  getActiveBridge,
  onActiveBridgeChange,
  onActiveBridgeConnected,
} from "@/renderer/platform/bridge/active-bridge";
import {
  KeyedAsyncCache,
  type AsyncCacheSnapshot,
} from "@/renderer/shared/lib/keyed-async-cache";
import {
  codeReviewCache,
  codeReviewCacheKey,
  codeReviewTargetFromKey,
  publishCodeReviewPage,
  publishCodeReviewThread,
  removeCachedReviewComment,
  removeReviewComment,
  type CodeReviewCollection,
} from "./review-cache";
import {
  beginReviewCacheRequest,
  registerReviewCacheForget,
} from "./review-cache-forget";
import { ReviewDraftStore } from "./review-draft-store";
import { reviewDraftPersistence } from "./review-draft-persistence";
import { useCodeReviewExternal } from "./review-external-context";
import {
  EMPTY_REVIEW_THREADS,
  type CodeReviewExternalSource,
  type CodeReviewOperations,
  type CodeReviewThreadItem,
} from "./review-thread-model";

const EMPTY_THREADS: readonly CodeReviewThread[] = Object.freeze([]);
const IDLE: AsyncCacheSnapshot<CodeReviewCollection> = Object.freeze({
  data: undefined,
  loading: false,
  refreshing: false,
  error: null,
  updatedAt: 0,
  invalidationVersion: 0,
});
const pages = new KeyedAsyncCache<CodeReviewListResult>({
  maxEntries: 128,
  maxWeight: 16 * 1024 * 1024,
  weightOf: (page) =>
    page.threads.reduce(
      (sum, thread) =>
        sum +
        thread.comments.reduce(
          (bytes, comment) => bytes + comment.body.length * 2,
          0,
        ),
      0,
    ),
});
const aliases = new Map<string, string>();
const pendingMutations = new Set<{
  key: string;
  ownDeletion?: string;
  deletions: Map<string, Set<string>>;
}>();

function beginReviewMutation(key: string, ownDeletion?: string) {
  const { cwd, workspaceId } = codeReviewTargetFromKey(key);
  const lifetime = beginReviewCacheRequest(cwd);
  const bridge = getActiveBridge();
  const mutation = { key, ownDeletion, deletions: new Map<string, Set<string>>() };
  pendingMutations.add(mutation);
  const isCurrentOwner = () =>
    lifetime.isCurrent() &&
    bridge === getActiveBridge() &&
    codeReviewCacheKey(cwd, workspaceId) === key;
  return {
    ...lifetime,
    isCurrentOwner,
    publish: (thread: CodeReviewThread) => {
      if (!isCurrentOwner()) return;
      let confirmed: CodeReviewThread | undefined = thread;
      for (const commentId of mutation.deletions.get(thread.id) ?? []) {
        if (!confirmed) break;
        confirmed = removeReviewComment(confirmed, commentId);
      }
      if (confirmed) publishCodeReviewThread(codeReviewCache, key, confirmed, lifetime);
    },
    finish: () => {
      pendingMutations.delete(mutation);
      lifetime.finish();
    },
  };
}

// Root reads own membership. A page must not supersede a newer root read's
// cache generation, even before that read has a confirmed snapshot to expose.
const pendingListings = new Map<string, number>();
let nextListingId = 0;
registerReviewCacheForget((ownsFolder) => {
  for (const key of pages.keys()) {
    const [ownerKey] = JSON.parse(key) as [
      string,
      number | null,
      string | null,
      string | null,
    ];
    if (ownsFolder(codeReviewTargetFromKey(ownerKey).cwd)) pages.forget(key);
  }
  for (const key of aliases.keys()) {
    if (ownsFolder(codeReviewTargetFromKey(key).cwd)) aliases.delete(key);
  }
  for (const key of pendingListings.keys()) {
    if (ownsFolder(codeReviewTargetFromKey(key).cwd))
      pendingListings.delete(key);
  }
});
const normalized = new WeakMap<CodeReviewThread, CodeReviewThreadItem>();
let eventsStarted = false;

function startReviewEvents(): void {
  if (eventsStarted) return;
  eventsStarted = true;
  let stop: (() => void) | undefined;
  const attach = (bridge: ReturnType<typeof getActiveBridge>) => {
    stop?.();
    stop = bridge?.on("DB_CHANGED", (message) => {
      if (message.type !== "DB_CHANGED") return;
      if (!message.kinds.includes("codeReview")) return;
      const ids = message.workspaceIds;
      for (const key of codeReviewCache.keys()) {
        const [, target] = JSON.parse(key) as [string, string];
        if (
          !ids?.length ||
          ids.includes(target) ||
          ids.includes(aliases.get(key) ?? "")
        ) {
          const deletion = message.reviewDeletion;
          if (deletion && ids?.length) {
            // The worker broadcasts before acknowledging. Keep concurrent
            // deletions tied to the in-flight responses they can supersede.
            for (const mutation of pendingMutations) {
              if (mutation.key !== key || mutation.ownDeletion === deletion.commentId) continue;
              const comments = mutation.deletions.get(deletion.threadId) ?? new Set();
              comments.add(deletion.commentId);
              mutation.deletions.set(deletion.threadId, comments);
            }
            removeCachedReviewComment(codeReviewCache, key, deletion);
          }
          codeReviewCache.invalidate(key);
        }
      }
    });
  };
  attach(getActiveBridge());
  onActiveBridgeChange((bridge) => {
    codeReviewCache.invalidateAll();
    pages.invalidateAll();
    attach(bridge);
  });
}

export async function loadCodeReview(
  key: string,
  force = false,
): Promise<CodeReviewCollection> {
  const { cwd, workspaceId } = codeReviewTargetFromKey(key);
  const assertOwner = () => { if (codeReviewCacheKey(cwd, workspaceId) !== key) throw new Error("The review owner changed. Open the workspace again."); };
  assertOwner();
  if (namesRemote(cwd) || namesRemote(workspaceId)) throw remoteUnsupportedError("codeReview.list");
  if (!codeReviewAvailable({ cwd, workspaceId }))
    throw new Error("Review comments are unavailable for cloud workspaces.");
  const request = beginReviewCacheRequest(cwd);
  let listingId: number | undefined;
  try {
    const collection = await codeReviewCache.load(
      key,
      async () => {
        request.assertCurrent();
        assertOwner();
        listingId = ++nextListingId;
        pendingListings.set(key, listingId);
        const listingInvalidationVersion =
          codeReviewCache.peekSnapshot(key).invalidationVersion;
        const result = await listCodeReviewThreads({
          cwd,
          workspaceId,
          includeResolved: true,
        });
        request.assertCurrent();
        assertOwner();
        aliases.set(key, result.workspaceId);
        const retained = new Set(codeReviewCache.keys());
        for (const alias of aliases.keys())
          if (!retained.has(alias)) aliases.delete(alias);
        return {
          ...result,
          partial: !!result.partial,
          listingId,
          listingInvalidationVersion,
        };
      },
      { force, maxAgeMs: 15_000 },
    );
    request.assertCurrent();
    assertOwner();
    return collection;
  } finally {
    if (listingId !== undefined && pendingListings.get(key) === listingId)
      pendingListings.delete(key);
    request.finish();
  }
}

export async function loadCodeReviewPage(
  key: string,
  request: { cursor?: string; threadId?: string },
): Promise<void> {
  const { cwd, workspaceId } = codeReviewTargetFromKey(key);
  if (codeReviewCacheKey(cwd, workspaceId) !== key) return;
  if (!codeReviewAvailable({ cwd, workspaceId })) return;
  const lifetime = beginReviewCacheRequest(cwd);
  const listingId = codeReviewCache.peekSnapshot(key).data?.listingId;
  const isCurrentListing = () => {
    const snapshot = codeReviewCache.peekSnapshot(key);
    return (
      snapshot.data !== undefined &&
      snapshot.data.listingId === listingId &&
      (snapshot.data.listingInvalidationVersion === undefined ||
        snapshot.data.listingInvalidationVersion ===
          snapshot.invalidationVersion) &&
      !snapshot.refreshing &&
      !pendingListings.has(key)
    );
  };
  const pageKey = JSON.stringify([
    key,
    listingId ?? null,
    request.threadId ?? null,
    request.cursor ?? null,
  ]);
  try {
    if (!isCurrentListing()) return;
    const page = await pages.load(
      pageKey,
      () => {
        lifetime.assertCurrent();
        return listCodeReviewThreads({
          cwd,
          workspaceId,
          includeResolved: true,
          ...request,
        });
      },
      { force: true },
    );
    lifetime.assertCurrent();
    if (codeReviewCacheKey(cwd, workspaceId) === key && isCurrentListing())
      publishCodeReviewPage(codeReviewCache, key, page, {
        ...request,
        listingId,
      });
  } finally {
    lifetime.finish();
  }
}

export interface CodeReviewController {
  ownerKey: string;
  /** The workspace folder; review boxes list its files after @. */
  cwd?: string;
  /** Shared placement capability, also applied at the bridge boundary. */
  commentsAvailable?: boolean;
  /** Creating a private workspace comment requires its own persistence. */
  workspaceCommentsAvailable?: boolean;
  /** The workspace store keeps whole-file discussions and comment edits. */
  fileCommentsAvailable?: boolean;
  threads: readonly CodeReviewThreadItem[];
  operations: CodeReviewOperations;
  drafts: ReviewDraftStore;
  external?: CodeReviewExternalSource;
  loading: boolean;
  error: Error | null;
  notice?: string;
  refresh: () => void | Promise<void>;
  partial?: boolean;
  nextCursor?: string;
  viewerActorId?: string;
  localViewerActorId?: string;
  loadMore?: () => Promise<void>;
}

export function useCodeReview({
  cwd,
  workspaceId,
  active,
  refreshKey = 0,
  external: suppliedExternal,
  comments = true,
}: {
  cwd: string | undefined;
  workspaceId?: string | null;
  active: boolean;
  refreshKey?: number;
  external?: CodeReviewExternalSource;
  /** False for a surface that never hosts review: it neither reads nor shows
   *  threads, and offers no comment affordance. */
  comments?: boolean;
}): CodeReviewController {
  const inheritedExternal = useCodeReviewExternal();
  const workspaceCommentsAvailable = useCodeReviewAvailable({ cwd, workspaceId }, active && comments) && comments;
  const canDeleteComments = useCodeReviewAvailable({ cwd, workspaceId }, active && comments, CODE_REVIEW_DELETE_CAPABILITY) && workspaceCommentsAvailable;
  const canEditComments = useCodeReviewAvailable({ cwd, workspaceId }, active && comments, CODE_REVIEW_FILE_EDIT_CAPABILITY) && workspaceCommentsAvailable;
  const cloudTarget = codeReviewTarget({ cwd, workspaceId });
  const commentsAvailable = comments && (workspaceCommentsAvailable || githubReviewAvailable({ cwd, workspaceId }));
  const external = commentsAvailable
    ? suppliedExternal ?? inheritedExternal
    : undefined;
  const target = workspaceId || cwd || "";
  const scope = useCloudGithubPrScope(target);
  const ownerKey = keyForReviewOwner(target, scope);
  const key = comments && cloudTarget !== false && cwd && target ? codeReviewCacheKey(cwd, target) : null;
  const subscribe = useCallback(
    (listener: () => void) =>
      key ? codeReviewCache.subscribe(key, listener) : () => {},
    [key],
  );
  const getSnapshot = useCallback(
    () => (key ? codeReviewCache.getSnapshot(key) : IDLE),
    [key],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const externalRef = useRef(external);
  externalRef.current = external;
  const activeRef = useRef({ key, active });
  activeRef.current = { key, active };
  const drafts = useMemo(
    () =>
      new ReviewDraftStore(
        undefined,
        ownerKey ? reviewDraftPersistence(ownerKey) : undefined,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- in-memory drafts have the exact workspace cache owner's lifetime
    [key, ownerKey],
  );
  useEffect(() => {
    if (!active || !key || !workspaceCommentsAvailable) return;
    startReviewEvents();
    void loadCodeReview(key).catch(() => {});
  }, [active, key, refreshKey, snapshot.invalidationVersion, workspaceCommentsAvailable]);
  useEffect(() => {
    if (!active || !key || !cwd || !workspaceCommentsAvailable) return;
    return onActiveBridgeConnected((_bridge, { initial }) => {
      if (!initial) codeReviewCache.invalidate(key);
      return loadCodeReview(key).catch(() => {});
    }, cwd);
  }, [active, key, cwd, workspaceCommentsAvailable]);

  const local = useMemo(
    () =>
      (snapshot.data?.threads ?? EMPTY_THREADS).map((thread) => {
        let item = normalized.get(thread);
        if (!item) {
          item = {
            ...thread,
            source: "workspace",
            canReply: true,
            canResolve: true,
          };
          normalized.set(thread, item);
        }
        return workspaceCommentsAvailable ? item : { ...item, canReply: false, canResolve: false };
      }),
    [snapshot.data?.threads, workspaceCommentsAvailable],
  );
  const removedThreads = snapshot.data?.removedThreads;
  const subscribeRemovedDrafts = useCallback((listener: () => void) => {
    const stops = removedThreads?.flatMap(({ id }) => {
      const draftKey = `reply:workspace:${id}`;
      if (!drafts.hasDraft(draftKey)) return [];
      const stop = drafts.subscribe(draftKey, () => {
        if (!drafts.hasDraft(draftKey)) stop();
        listener();
      });
      return [stop];
    });
    return () => stops?.forEach(stop => stop());
  }, [drafts, removedThreads]);
  const getRemovedDrafts = useCallback(() => JSON.stringify(
    removedThreads?.filter(({ id }) => drafts.hasDraft(`reply:workspace:${id}`)).map(({ id }) => id) ?? [],
  ), [drafts, removedThreads]);
  const removedDrafts = useSyncExternalStore(subscribeRemovedDrafts, getRemovedDrafts, getRemovedDrafts);
  const threads = useMemo(() => {
    const remote = external?.threads ?? EMPTY_REVIEW_THREADS;
    const withDraft = new Set<string>(JSON.parse(removedDrafts));
    const deleted: CodeReviewThreadItem[] = (removedThreads ?? [])
      .filter(({ id }) => withDraft.has(id) && !local.some(thread => thread.id === id))
      .map(thread => ({
        ...thread, deleted: true, source: "workspace", resolved: false, comments: [],
        canReply: false, canResolve: false,
      }));
    return remote.length || deleted.length ? [...local, ...deleted, ...remote] : local;
  }, [local, external?.threads, removedThreads, removedDrafts]);
  const operations = useMemo<CodeReviewOperations>(
    () => ({
      create: async (anchor, body, requestId) => {
        if (!key || !target)
          throw new Error("Open a workspace to add a comment.");
        const request = beginReviewMutation(key);
        try {
          const thread = await createCodeReviewThread({
            cwd,
            workspaceId: target,
            anchor,
            body,
            requestId,
          });
          request.assertCurrent();
          request.publish(thread);
          if (request.isCurrentOwner()) codeReviewCache.invalidate(key);
        } finally {
          request.finish();
        }
      },
      reply: async (thread, body, requestId) => {
        if (thread.source !== "workspace") {
          const adapter = externalRef.current;
          if (!thread.canReply || !adapter?.reply)
            throw new Error("This discussion is read-only.");
          await adapter.reply(thread, body);
          return;
        }
        if (!key || !target) throw new Error("Open a workspace to reply.");
        const request = beginReviewMutation(key);
        try {
          const result = await replyCodeReviewThread({
            cwd,
            workspaceId: target,
            threadId: thread.id,
            body,
            requestId,
          });
          request.assertCurrent();
          request.publish(result);
          if (request.isCurrentOwner()) codeReviewCache.invalidate(key);
        } finally {
          request.finish();
        }
      },
      setResolved: async (thread, resolved) => {
        if (thread.source !== "workspace") {
          const adapter = externalRef.current;
          if (!thread.canResolve || !adapter?.setResolved)
            throw new Error("This discussion is read-only.");
          await adapter.setResolved(thread, resolved);
          return;
        }
        if (!key || !target || typeof thread.version !== "number")
          throw new Error("Open a workspace to update this discussion.");
        const request = beginReviewMutation(key);
        try {
          const result = await setCodeReviewThreadResolved({
            cwd,
            workspaceId: target,
            threadId: thread.id,
            resolved,
            expectedVersion: thread.version,
            requestId: crypto.randomUUID(),
          });
          request.assertCurrent();
          request.publish(result);
        } finally {
          if (request.isCurrentOwner()) codeReviewCache.invalidate(key);
          request.finish();
        }
      },
      ...(canDeleteComments ? { deleteComment: async (thread: CodeReviewThreadItem, commentId: string) => {
        if (thread.source !== "workspace" || !key || !target)
          throw new Error("Open a workspace to delete this comment.");
        const request = beginReviewMutation(key, commentId);
        try {
          const result = await deleteCodeReviewComment({ cwd, workspaceId: target, threadId: thread.id, commentId });
          request.assertCurrent();
          if (!request.isCurrentOwner()) return;
          removeCachedReviewComment(codeReviewCache, key, result);
          if (result.thread) request.publish(result.thread);
          codeReviewCache.invalidate(key);
        } finally {
          request.finish();
        }
      } } : {}),
      ...(canEditComments ? { editComment: async (thread: CodeReviewThreadItem, commentId: string, body: string) => {
        if (thread.source !== "workspace" || !key || !target)
          throw new Error("Open a workspace to edit this comment.");
        const request = beginReviewMutation(key);
        try {
          const result = await editCodeReviewComment({ cwd, workspaceId: target, threadId: thread.id, commentId, body });
          request.assertCurrent();
          request.publish(result);
          if (request.isCurrentOwner()) codeReviewCache.invalidate(key);
        } finally {
          request.finish();
        }
      } } : {}),
      loadMoreComments: async (thread) => {
        if (
          !key ||
          thread.source !== "workspace" ||
          !thread.commentsCursor ||
          activeRef.current.key !== key ||
          !activeRef.current.active
        )
          return;
        await loadCodeReviewPage(key, {
          threadId: thread.id,
          cursor: thread.commentsCursor,
        });
      },
    }),
    [key, target, cwd, canDeleteComments, canEditComments],
  );
  const refresh = useCallback(() => {
    if (key && active && workspaceCommentsAvailable) {
      codeReviewCache.invalidate(key);
      void loadCodeReview(key).catch(() => {});
    }
  }, [key, active, workspaceCommentsAvailable]);
  const loadMore = useCallback(async () => {
    if (!key || !workspaceCommentsAvailable || activeRef.current.key !== key || !activeRef.current.active)
      return;
    const current = codeReviewCache.getSnapshot(key).data;
    if (current?.nextCursor)
      await loadCodeReviewPage(key, { cursor: current.nextCursor });
    else if (current?.partial) await loadCodeReview(key, true);
  }, [key, workspaceCommentsAvailable]);
  return {
    ownerKey: key ?? ownerKey,
    cwd,
    commentsAvailable,
    workspaceCommentsAvailable,
    fileCommentsAvailable: canEditComments,
    threads,
    operations,
    drafts,
    external,
    loading: workspaceCommentsAvailable && snapshot.loading,
    error: cloudTarget && !workspaceCommentsAvailable ? null : snapshot.error,
    refresh,
    partial: snapshot.data?.partial,
    nextCursor: snapshot.data?.nextCursor,
    viewerActorId: snapshot.data?.viewerActorId,
    localViewerActorId: snapshot.data?.localViewerActorId,
    loadMore,
  };
}

function keyForReviewOwner(target: string, scope: string): string { return target ? JSON.stringify([target, scope]) : ""; }
