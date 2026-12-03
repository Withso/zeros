import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CodeReviewThread } from "@zeros/protocol/code-review";
const f = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  subscriptions: [] as Array<(listener: () => void) => () => void>,
  list: vi.fn(), create: vi.fn(), reply: vi.fn(), resolve: vi.fn(), available: false,
  drafts: new Map<string, unknown>(),
  handlers: new Map<string, Set<(message?: unknown) => void>>(),
}));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useMemo: (compute: () => unknown, deps: unknown[]) => {
    const value = compute();
    if (!value || typeof value !== "object" || !("requestFocus" in value)) return value;
    const key = JSON.stringify(deps);
    if (!f.drafts.has(key)) f.drafts.set(key, value);
    return f.drafts.get(key);
  },
  useRef: (value: unknown) => ({ current: value }),
  useEffect: (effect: () => void | (() => void)) => { f.effects.push(effect); },
  useSyncExternalStore: (subscribe: (listener: () => void) => () => void, snapshot: () => unknown) => { f.subscriptions.push(subscribe); return snapshot(); },
}));
vi.mock("../../../platform/bridge/code-review-bridge", () => ({ listCodeReviewThreads: f.list, createCodeReviewThread: f.create, replyCodeReviewThread: f.reply, setCodeReviewThreadResolved: f.resolve }));
vi.mock("../review-external-context", () => ({ useCodeReviewExternal: () => undefined }));
const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const thread: CodeReviewThread = { id: "thread", workspaceId: folder, anchor: { path: "example.ts", side: "new", startLine: 1, endLine: 1, revision: "original" },
  comments: [{ id: "comment", author: { id: "human:fixture", name: "Reviewer", kind: "human" }, body: "Retain this comment", createdAt: 1 }], resolved: false, version: 1, createdAt: 1, updatedAt: 1 };
const cleanups: Array<() => void> = [];
function on(event: string, listener: (message?: unknown) => void) {
  const listeners = f.handlers.get(event) ?? new Set(); listeners.add(listener); f.handlers.set(event, listeners);
  return () => { listeners.delete(listener); };
}
const emit = (event: string, message?: unknown) => { for (const listener of f.handlers.get(event) ?? []) listener(message); };
const effects = () => { for (const effect of f.effects.splice(0)) { const stop = effect(); if (stop) cleanups.push(stop); } };
beforeEach(async () => {
  vi.resetModules(); f.effects.length = 0; f.subscriptions.length = 0; f.handlers.clear(); f.drafts.clear(); f.available = false;
  f.list.mockReset().mockResolvedValue({ workspaceId: folder, threads: [thread], partial: false });
  const { setActiveBridge } = await import("../../../platform/bridge/active-bridge");
  setActiveBridge({ on, onStatusChange: (listener: () => void) => on("status", listener), status: "disconnected", supportsEngineCapability: () => f.available } as never);
});
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

it("reacts to capability changes without waking, retains the same owner's snapshot, and disables writes while stopped", async () => {
  const { useCodeReview } = await import("../use-code-review");
  const input = { cwd: folder, workspaceId: folder, active: true };
  const unavailable = useCodeReview(input), changed = vi.fn();
  for (const subscribe of f.subscriptions.splice(0)) cleanups.push(subscribe(changed));
  effects(); await unavailable.refresh();
  expect(f.list).not.toHaveBeenCalled();
  expect(unavailable.error).toBeNull();
  // No sentence of its own: the Review tab's frame shows its one not-ready empty state (owner ruling 2026-11-13).
  expect(unavailable.notice).toBeUndefined();
  f.available = true; emit("ENGINE_READY"); expect(changed).toHaveBeenCalled();
  useCodeReview(input); effects(); await vi.waitFor(() => expect(f.list).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(useCodeReview(input).threads).toHaveLength(1));
  const connected = useCodeReview(input);
  f.available = false; emit("status");
  const stopped = useCodeReview(input);
  expect(stopped.ownerKey).toBe(connected.ownerKey);
  expect(stopped.threads[0].comments).toEqual(thread.comments);
  expect(stopped.threads[0]).toMatchObject({ canReply: false, canResolve: false });
  expect(stopped.workspaceCommentsAvailable).toBe(false); expect(stopped.error).toBeNull();
  expect(stopped.notice).toBeUndefined();
  await stopped.refresh(); await stopped.loadMore?.();
  expect(f.list).toHaveBeenCalledOnce();
});

it("retires cached comments and a pending read when the account/owner scope changes", async () => {
  f.available = true;
  const { codeReviewCache, codeReviewCacheKey } = await import("../review-cache");
  const { invalidateCloudGithubPrScope } = await import("../../../platform/cloud-github-pr-scope");
  const { loadCodeReview, useCodeReview } = await import("../use-code-review");
  const key = codeReviewCacheKey(folder, folder);
  codeReviewCache.setData(key, { workspaceId: folder, threads: [thread], partial: false });
  let resolve!: (value: unknown) => void;
  f.list.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const pending = loadCodeReview(key, true); const settled = pending.catch(error => error);
  await vi.waitFor(() => expect(f.list).toHaveBeenCalledOnce());
  invalidateCloudGithubPrScope();
  expect(codeReviewCacheKey(folder, folder)).not.toBe(key);
  expect(useCodeReview({ cwd: folder, workspaceId: folder, active: true }).threads).toEqual([]);
  resolve({ workspaceId: folder, threads: [thread] });
  expect(await settled).toBeInstanceOf(Error);
});

it("keeps hidden cloud review surfaces inert", async () => {
  f.available = true;
  const { useCodeReview } = await import("../use-code-review");
  const review = useCodeReview({ cwd: folder, workspaceId: folder, active: false });
  for (const subscribe of f.subscriptions.splice(0)) cleanups.push(subscribe(() => {}));
  effects(); await review.refresh(); await review.loadMore?.();
  expect(f.list).not.toHaveBeenCalled();
  expect([...f.handlers.values()].reduce((n, handlers) => n + handlers.size, 0)).toBe(0);
});

it.each(["reply", "resolve", "overlapping deletion"] as const)(
  "handles %s on a later Cloud discussion when DB_CHANGED precedes the response",
  async (operation) => {
    f.available = true;
    const { useCodeReview, loadCodeReview, loadCodeReviewPage } = await import("../use-code-review");
    const { codeReviewCacheKey } = await import("../review-cache");
    const input = { cwd: folder, workspaceId: folder, active: true };
    const later = { ...thread, id: "later", comments: [{ ...thread.comments[0]!, id: "later-root" }] };
    f.list.mockImplementation(async ({ cursor }) => cursor
      ? { workspaceId: folder, threads: [later], partial: false }
      : { workspaceId: folder, threads: [thread], partial: true, nextCursor: "later-page" });
    useCodeReview(input);
    effects();
    const key = codeReviewCacheKey(folder, folder);
    await loadCodeReview(key);
    await loadCodeReviewPage(key, { cursor: "later-page" });
    const review = useCodeReview(input);
    expect(review.threads).toHaveLength(2);
    const remove = operation === "overlapping deletion";
    const resolved = operation === "resolve";
    const reply = { ...later.comments[0]!, id: "new-reply" };
    const acknowledgement = { ...later, resolved, version: 2, comments: resolved ? later.comments : [...later.comments, reply] };
    (resolved ? f.resolve : f.reply).mockImplementationOnce(async () => {
      emit("DB_CHANGED", { type: "DB_CHANGED", kinds: ["codeReview"], workspaceIds: [folder],
        ...(remove ? { reviewDeletion: { threadId: later.id, commentId: later.comments[0]!.id } } : {}) });
      return acknowledgement;
    });
    if (resolved) await review.operations.setResolved(review.threads[1]!, true);
    else await review.operations.reply(review.threads[1]!, "Reply", "request");
    const updated = useCodeReview(input).threads.find(({ id }) => id === later.id);
    if (remove) expect(updated?.comments).toEqual([reply]);
    else expect(updated).toMatchObject(acknowledgement);
  },
);

it("keeps the peer's reply draft attached to a deleted thread", async () => {
  f.available = true;
  const { loadCodeReview, useCodeReview } = await import("../use-code-review");
  const { codeReviewCacheKey } = await import("../review-cache");
  const input = { cwd: folder, workspaceId: folder, active: true };
  useCodeReview(input);
  effects();
  await loadCodeReview(codeReviewCacheKey(folder, folder));
  const review = useCodeReview(input);
  review.drafts.setBody("reply:workspace:thread", "Keep this draft");
  f.list.mockResolvedValue({ workspaceId: folder, threads: [], partial: false });
  emit("DB_CHANGED", { type: "DB_CHANGED", kinds: ["codeReview"], workspaceIds: [folder],
    reviewDeletion: { threadId: thread.id, commentId: thread.comments[0]!.id } });
  await loadCodeReview(codeReviewCacheKey(folder, folder), true);
  expect(useCodeReview(input).threads[0]).toMatchObject({ id: thread.id, deleted: true, comments: [], canReply: false });
  expect(review.drafts.getSnapshot("reply:workspace:thread").body).toBe("Keep this draft");
  review.drafts.setBody("reply:workspace:thread", "");
  expect(useCodeReview(input).threads).toEqual([]);
});

it("does not allocate draft records for deleted discussions without drafts", async () => {
  f.available = true;
  const { useCodeReview } = await import("../use-code-review");
  const { codeReviewCache, codeReviewCacheKey } = await import("../review-cache");
  const input = { cwd: folder, workspaceId: folder, active: true };
  codeReviewCache.setData(codeReviewCacheKey(folder, folder), {
    workspaceId: folder, threads: [], partial: false,
    removedThreads: Array.from({ length: 128 }, (_, id) => ({ ...thread, id: String(id) })),
  });
  const review = useCodeReview(input);
  const stop = review.drafts.subscribe("reply:workspace:live", () => {});
  review.drafts.setBody("reply:workspace:live", "Unsent reply");
  for (const subscribe of f.subscriptions.splice(0)) cleanups.push(subscribe(() => {}));
  stop();
  expect(review.drafts.getSnapshot("reply:workspace:live").body).toBe("Unsent reply");
  expect(review.drafts.size).toBe(1);
});

it("retains an unmounted deleted discussion draft while other empty composers are mounted", async () => {
  f.available = true;
  const { useCodeReview } = await import("../use-code-review");
  const { codeReviewCache, codeReviewCacheKey } = await import("../review-cache");
  const input = { cwd: folder, workspaceId: folder, active: true };
  const key = "reply:workspace:thread";
  useCodeReview(input).drafts.setBody(key, "Unsent reply");
  f.subscriptions.length = 0;
  codeReviewCache.setData(codeReviewCacheKey(folder, folder), {
    workspaceId: folder, threads: [], partial: false, removedThreads: [thread],
  });
  const review = useCodeReview(input);
  for (const subscribe of f.subscriptions.splice(0)) cleanups.push(subscribe(() => {}));
  for (let index = 0; index < 128; index++)
    cleanups.push(review.drafts.subscribe(`reply:workspace:other-${index}`, () => {}));
  expect(review.drafts.getSnapshot(key).body).toBe("Unsent reply");
});

it("publishes a new Cloud discussion after the worker's earlier DB_CHANGED", async () => {
  f.available = true;
  const { loadCodeReview, useCodeReview } = await import("../use-code-review");
  const { codeReviewCacheKey } = await import("../review-cache");
  const input = { cwd: folder, workspaceId: folder, active: true };
  const review = useCodeReview(input);
  effects();
  await loadCodeReview(codeReviewCacheKey(folder, folder));
  const created = { ...thread, id: "created" };
  f.create.mockImplementationOnce(async () => {
    emit("DB_CHANGED", { type: "DB_CHANGED", kinds: ["codeReview"], workspaceIds: [folder] });
    return created;
  });
  await review.operations.create(created.anchor, "Review", "create");
  expect(useCodeReview(input).threads.map(({ id }) => id)).toEqual([thread.id, created.id]);
});

it.each([["cloud", folder], ["Local", "/Users/someone/projects/app"]])("turns %s comments off for a surface that does not host review", async (_placement, target) => {
  f.available = true;
  const { codeReviewCache, codeReviewCacheKey } = await import("../review-cache");
  const { useCodeReview } = await import("../use-code-review");
  codeReviewCache.setData(codeReviewCacheKey(target, target), { workspaceId: target, threads: [thread], partial: false });
  const review = useCodeReview({ cwd: target, workspaceId: target, active: true, comments: false });
  for (const subscribe of f.subscriptions.splice(0)) cleanups.push(subscribe(() => {}));
  effects(); await review.refresh(); await review.loadMore?.();
  expect(review).toMatchObject({ commentsAvailable: false, workspaceCommentsAvailable: false, external: undefined, threads: [] });
  expect(f.list).not.toHaveBeenCalled();
});
