import { describe, expect, it, vi } from "vitest";
import { WorkspaceRuntimeClient } from "../workspace-runtime-client";
import { cloudScopedId, cloudWorkspaceKey } from "../cloud-workspace-key";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const chat = (id: string, historyCache?: unknown) => ({ id, folder: "/home/user/Owner/repo", title: id, ...(historyCache ? { historyCache } : {}) });

// Only a list snapshot that proved access can supply a cached revision for the transcript.
describe("mirror transcript reads carry the chats.list revision", () => {
  it("passes historyCache for a listed chat, and nothing for an unlisted chat, an older page or an N-1 row", async () => {
    const readHistory = vi.fn(async (_target: unknown, op: string, _params?: Record<string, unknown>, _options?: unknown) => op === "chats.list"
      ? { chats: [chat("fresh", { revision: 7, messageCount: 12 }), chat("legacy"), chat("bad", { revision: -1, messageCount: 1 })] }
      : { messages: [] });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    const window = (chatId: string, extra: Record<string, unknown> = {}) => client.request({ type: "WORKSPACE_REQUEST", op: "messages.window",
      params: { chatId: cloudScopedId(target, chatId), limit: 200, ...extra } });
    try {
      await client.request({ type: "WORKSPACE_REQUEST", op: "chats.list", params: { folder: cloudWorkspaceKey(target) } });
      await client.warmHistoryWorkspace(target);
      for (const id of ["fresh", "legacy", "bad", "unlisted"]) await window(id);
      await window("fresh", { before: 3 });
      const options = (id: string, before?: number) => readHistory.mock.calls.find(([, op, params]) => op === "messages.window" &&
        (params as { chatId: string }).chatId === id && (params as { before?: number }).before === before)?.[3];
      expect(options("fresh")).toEqual({ known: { revision: 7, messageCount: 12 } });
      for (const id of ["legacy", "bad", "unlisted"]) expect(options(id)).toBeUndefined();
      expect(options("fresh", 3)).toBeUndefined();
    } finally { client.dispose(); }
  });

  it("restored transcripts read before any chats.list join one list read for their workspace", async () => {
    let release!: () => void, admitted!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const listAdmitted = new Promise<void>(resolve => { admitted = resolve; });
    const readHistory = vi.fn(async (_target: unknown, op: string, _params?: Record<string, unknown>, _options?: unknown) => {
      if (op !== "chats.list") return { messages: [] };
      admitted();
      await held;
      return { chats: ["a", "b", "c"].map(id => chat(id, { revision: 1, messageCount: 1 })) };
    });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    try {
      const reads = ["a", "b", "c"].map(id => client.request({ type: "WORKSPACE_REQUEST", op: "messages.window",
        params: { chatId: cloudScopedId(target, id), limit: 200 } }));
      // The race window is open: the one list read is held and no transcript read has started.
      await listAdmitted;
      expect(readHistory.mock.calls.filter(([, op]) => op === "chats.list")).toHaveLength(1);
      expect(readHistory.mock.calls.filter(([, op]) => op === "messages.window")).toEqual([]);
      release(); await Promise.all(reads);
      expect(readHistory.mock.calls.filter(([, op]) => op === "chats.list")).toHaveLength(1);
      expect(readHistory.mock.calls.filter(([, op]) => op === "messages.window").map(call => call[3]))
        .toEqual(Array(3).fill({ known: { revision: 1, messageCount: 1 } }));
    } finally { client.dispose(); }
  });

  it("an invalidated chats.list never supplies the revision: it is re-read first, and a failed re-read supplies none", async () => {
    let revision = 7, failList = false;
    const readHistory = vi.fn(async (_target: unknown, op: string, _params?: Record<string, unknown>, _options?: unknown) => {
      if (op !== "chats.list") return { messages: [] };
      if (failList) throw new Error("offline");
      return { chats: [chat("a", { revision, messageCount: revision })] };
    });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    const window = (limit: number) => client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(target, "a"), limit } });
    const lastKnown = () => readHistory.mock.calls.filter(([, op]) => op === "messages.window").at(-1)?.[3];
    try {
      await window(200);
      expect(lastKnown()).toEqual({ known: { revision: 7, messageCount: 7 } });
      revision = 8; client.refreshHistoryWorkspace(target);
      await window(199);
      expect(lastKnown()).toEqual({ known: { revision: 8, messageCount: 8 } });
      revision = 9; client.refreshHistoryWorkspace(target); failList = true;
      await window(198);
      expect(lastKnown()).toBeUndefined();
    } finally { client.dispose(); }
  });

  it("invalidations of uncached workspaces never evict a cached list's unconfirmed marker", async () => {
    let revision = 7;
    const readHistory = vi.fn(async (_target: unknown, op: string, _params?: Record<string, unknown>, _options?: unknown) =>
      op === "chats.list" ? { chats: [chat("a", { revision, messageCount: revision })] } : { messages: [] });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    const lastKnown = () => readHistory.mock.calls.filter(([, op]) => op === "messages.window").at(-1)?.[3];
    try {
      await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(target, "a"), limit: 200 } });
      revision = 8; client.refreshHistoryWorkspace(target);
      for (let i = 0; i < 70; i++)
        client.refreshHistoryWorkspace({ ...target, workspaceId: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}` });
      await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(target, "a"), limit: 199 } });
      expect(lastKnown()).toEqual({ known: { revision: 8, messageCount: 8 } });
    } finally { client.dispose(); }
  });

  it("a first list read in flight across an invalidation does not confirm its result", async () => {
    let release!: () => void, admitted!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { admitted = resolve; });
    let calls = 0;
    const readHistory = vi.fn(async (_target: unknown, op: string, _params?: Record<string, unknown>, _options?: unknown) => {
      if (op !== "chats.list") return { messages: [] };
      if (++calls === 1) { admitted(); await held; return { chats: [chat("a", { revision: 7, messageCount: 7 })] }; }
      return { chats: [chat("a", { revision: 8, messageCount: 8 })] };
    });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    try {
      const warm = client.warmHistoryWorkspace(target);
      await started;
      client.refreshHistoryWorkspace(target);
      release(); await warm.catch(() => {});
      await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(target, "a"), limit: 200 } });
      expect(readHistory.mock.calls.filter(([, op]) => op === "messages.window").at(-1)?.[3]).toEqual({ known: { revision: 8, messageCount: 8 } });
    } finally { client.dispose(); }
  });

  it("stops supplying a chat's cached revision once its transcript changes, until a later mirror list covers it", async () => {
    let revision = 7;
    const readHistory = vi.fn(async (_target: unknown, op: string) => op === "chats.list"
      ? { chats: [chat("a", { revision, messageCount: revision }), chat("b", { revision: 3, messageCount: 3 })] } : { messages: [] });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    try {
      await client.warmHistoryWorkspace(target);
      expect(await client.chatHistoryRevision(cloudScopedId(target, "a"))).toEqual({ revision: 7, messageCount: 7 });
      // A worker notice names A's transcript: the list's revision no longer proves it. B is unaffected.
      (client as unknown as { invalidateHistory(target: unknown, scope: unknown): void })
        .invalidateHistory(target, { kinds: ["messages"], chatIds: [cloudScopedId(target, "a")] });
      revision = 8;
      expect(await client.chatHistoryRevision(cloudScopedId(target, "a"))).toBeUndefined();
      expect(await client.chatHistoryRevision(cloudScopedId(target, "b"))).toEqual({ revision: 3, messageCount: 3 });
      // A mirror list read after the change covers A again.
      await new Promise(resolve => setTimeout(resolve, 1_100));
      await client.request({ type: "WORKSPACE_REQUEST", op: "chats.list", params: { folder: cloudWorkspaceKey(target) } });
      await client.warmHistoryWorkspace(target);
      expect(await client.chatHistoryRevision(cloudScopedId(target, "a"))).toEqual({ revision: 8, messageCount: 8 });
    } finally { client.dispose(); }
  });

  it("keeps a changed chat's revision unproven until the fresh mirror list is published, not merely fetched", async () => {
    let revision = 7, release: (() => void) | undefined;
    const readHistory = vi.fn(async (_target: unknown, op: string) => {
      if (op !== "chats.list") return { messages: [] };
      if (revision === 8) await new Promise<void>(resolve => { release = resolve; });
      return { chats: [chat("a", { revision, messageCount: revision })] };
    });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    try {
      await client.warmHistoryWorkspace(target);
      (client as unknown as { invalidateHistory(target: unknown, scope: unknown): void })
        .invalidateHistory(target, { kinds: ["messages"], chatIds: [cloudScopedId(target, "a")] });
      revision = 8;
      await new Promise(resolve => setTimeout(resolve, 1_100));
      const listed = client.request({ type: "WORKSPACE_REQUEST", op: "chats.list", params: { folder: cloudWorkspaceKey(target) } });
      await vi.waitFor(() => expect(release).toBeDefined());
      const known = () => (client as unknown as { knownHistory(target: unknown, op: string, params: unknown): { known: { revision: number } } | undefined })
        .knownHistory(target, "messages.window", { chatId: cloudScopedId(target, "a") })?.known.revision;
      release!();
      // At every turn between the reply and its publication the old list may still be shown: it never proves 7.
      const seen: (number | undefined)[] = [];
      for (let turn = 0; turn < 50; turn++) { seen.push(known()); await Promise.resolve(); }
      expect(seen).not.toContain(7);
      await listed;
      expect(await client.chatHistoryRevision(cloudScopedId(target, "a"))).toEqual({ revision: 8, messageCount: 8 });
    } finally { client.dispose(); }
  });
  it("an account stream notice re-reads the chat at least at its revision, and the hint goes once the stream stops following", async () => {
    const readHistory = vi.fn(async (_target: unknown, op: string, _params?: Record<string, unknown>, _options?: unknown) => op === "chats.list"
      ? { chats: [chat("a", { revision: 7, messageCount: 7 }), chat("b", { revision: 2, messageCount: 2 })] }
      : { messages: [] });
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => "/home/user/Owner/repo", workspaces: () => [] });
    const window = (id: string) => client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(target, id), limit: 200 } });
    const reads = (id: string) => readHistory.mock.calls.filter(([, op, params]) => op === "messages.window" && (params as { chatId: string }).chatId === id);
    try {
      await window("a"); await window("b");
      // The stream names the chat by its workspace-local ID.
      client.historyNotice(target, "a", 9);
      client.historyNotice(target, "a", 8);
      await window("a"); await window("b");
      expect(reads("a").map(call => call[3])).toEqual([{ known: { revision: 7, messageCount: 7 } }, { atLeast: 9 }]);
      expect(reads("b")).toHaveLength(1);
      client.historyNotice(target, "a", 10);
      client.retainStreamRevisions(() => false);
      await window("a");
      expect(reads("a").at(-1)?.[3]).toBeUndefined();
    } finally { client.dispose(); }
  });
});
