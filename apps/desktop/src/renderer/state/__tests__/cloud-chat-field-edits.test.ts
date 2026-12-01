import { afterEach, expect, it, vi } from "vitest";
import { ChatEngineMirror } from "../chat-engine-mirror";
import { threadToRow } from "../chat-row-wire";
import { chatEditEntry, EDIT_RETRY_MS, type ChatEditOutcome, type ChatEditRequest } from "../cloud-chat-field-edits";
import type { ChatThread } from "../store";

afterEach(() => { vi.useRealTimers(); });

const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const id = `${folder}/chat`;
const worker = (fields: Partial<ChatThread> & { revision: number }): ChatThread => ({ id, folder, agentId: "codex", agentName: "Codex",
  model: "gpt", effort: "low", fast: false, permissionMode: "default", title: "Start", createdAt: 1, updatedAt: 500, pinned: false,
  archived: false, composerMode: "code", composerModeRevision: 0, additionalDirectories: [], ...fields } as ChatThread);
type Snapshot = Parameters<ChatEngineMirror["reconcile"]>[1];
const snapshot = (...rows: ChatThread[]): Snapshot => ({
  chats: rows.map(row => ({ ...threadToRow(row), ...(row.revision !== undefined ? { revision: row.revision } : {}) })),
  chatDeletions: [], confirmedCloudWorkspaces: [folder], confirmedLocalChats: true });
const applied = (revision: number) => async (requests: ChatEditRequest[]): Promise<ChatEditOutcome[]> =>
  requests.map(() => ({ status: "applied", revision }));
const flushed = () => new Promise(resolve => setTimeout(resolve, 0));

function harness(initial: ChatThread[] = []) {
  const sent: ChatEditRequest[][] = [], persisted: ChatThread[][] = [];
  let reply: (requests: ChatEditRequest[]) => Promise<ChatEditOutcome[]> = applied(100);
  let ids = 0, refreshes = 0;
  let shown: ChatThread[] = initial;
  /** The store's own normalization of hydrated rows (as migratePersistedChat does). */
  let normalize = (chat: ChatThread) => chat;
  const apply = (snap: Snapshot) => {
    const result = mirror.reconcile(shown, snap);
    shown = result.chats.map(chat => normalize(chat));
    mirror.hydrated(shown);
    mirror.push(result.rowsToPush);
    return shown;
  };
  const mirror: ChatEngineMirror = new ChatEngineMirror({
    persist: async rows => { persisted.push(rows); },
    edit: requests => { sent.push(requests); return reply(requests); },
    newId: () => `id-${++ids}`,
    refresh: () => { refreshes++; if (mirror.lastSnapshot) apply(mirror.lastSnapshot); },
    deleteChat: async () => {},
    hasPendingEdit: () => false,
    canSyncCloud: () => true,
    metrics: { pushed: () => {} },
    warn: () => {},
  });
  return {
    mirror, sent, persisted, refreshes: () => refreshes,
    setReply(next: typeof reply) { reply = next; },
    setNormalize(next: typeof normalize) { normalize = next; },
    /** The renderer applying a worker snapshot, as ChatsPersistence does. */
    apply: (...rows: ChatThread[]) => apply(snapshot(...rows)),
    /** A user edit in the renderer, then the persistence effect. */
    edit(updates: Partial<ChatThread>) { shown = shown.map(chat => chat.id === id ? { ...chat, ...updates } : chat); mirror.pushAhead(shown); },
    row: () => shown.find(chat => chat.id === id)!,
    entries: () => sent.flat().map(chatEditEntry),
  };
}

it("sends only the fields the user changed, even with a clock behind the worker row (finding 2)", () => {
  const h = harness();
  h.apply(worker({ revision: 1, updatedAt: 10_000 }));
  h.edit({ title: "Renamed", updatedAt: 50 });
  expect(h.entries()).toEqual([{ id, folder, writer: "id-1", sequence: 1, fields: ["title"], updatedAt: 10_000, title: "Renamed" }]);
  expect(h.persisted).toEqual([]);
});

it("never sends a boot cache or the store's normalization of a worker row (finding 1)", () => {
  // A cached row from before another Mac's rename, with a newer time.
  const h = harness([worker({ revision: 0, title: "Old", effort: "max", updatedAt: 9_000 })]);
  h.setNormalize(chat => ({ ...chat, model: chat.model ?? "legacy-model" }));
  expect(h.apply(worker({ revision: 3, title: "New", model: null }))[0]).toMatchObject({ title: "New", effort: "low", model: "legacy-model" });
  h.mirror.pushAhead([h.row()]);
  expect(h.sent).toEqual([]);
  expect(h.persisted).toEqual([]);
});

it("sends a Fast toggle alone, against the model shown, and a model pick with its configuration (finding 4)", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.setReply(applied(2));
  h.edit({ fast: true, updatedAt: 600 });
  expect(h.entries()[0]).toMatchObject({ fields: ["fast"], fast: true, expect: { agentId: "codex", model: "gpt" } });
  await flushed();
  h.apply(worker({ revision: 2, fast: true, updatedAt: 600 }));
  h.edit({ model: "gpt-2", effort: "high", fast: false, updatedAt: 700 });
  expect(h.entries()[1]).toMatchObject({ fields: ["model", "effort", "fast"], model: "gpt-2", effort: "high", fast: false, expect: { agentId: "codex" } });
  expect(h.entries()[1]!.expect).not.toHaveProperty("model");
});

it("shows what the worker refused as the worker has it, without waiting for a notice", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.setReply(async requests => requests.map(() => ({ status: "applied", revision: 1, refused: ["fast"] })));
  h.edit({ fast: true, updatedAt: 600 });
  await flushed();
  expect(h.refreshes()).toBe(1);
  expect(h.row().fast).toBe(false);
  h.mirror.pushAhead([h.row()]);
  expect(h.sent).toHaveLength(1);
});

it("keeps showing an accepted edit over a read that predates it, then follows the worker", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.edit({ title: "Mine", updatedAt: 600 });
  await flushed();
  expect(h.apply(worker({ revision: 1 }))[0]!.title).toBe("Mine");
  expect(h.apply(worker({ revision: 100, title: "Mine", updatedAt: 601 }))[0]!.title).toBe("Mine");
  // Another device renames it later: shown, and not sent back.
  expect(h.apply(worker({ revision: 101, title: "Theirs", updatedAt: 700 }))[0]!.title).toBe("Theirs");
  h.mirror.pushAhead([h.row()]);
  expect(h.sent).toHaveLength(1);
});

it("settles an accepted edit whose worker row arrived before the reply (finding 6)", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  let release!: () => void;
  h.setReply(requests => new Promise(resolve => { release = () => resolve(requests.map(() => ({ status: "applied", revision: 2 }))); }));
  h.edit({ title: "Mine", updatedAt: 600 });
  h.apply(worker({ revision: 3, title: "Theirs", updatedAt: 700 }));
  expect(h.row().title).toBe("Mine");
  release();
  await flushed();
  expect(h.row().title).toBe("Theirs");
  expect(h.sent).toHaveLength(1);
});

it("never shows an older read over a newer confirmed row", () => {
  const h = harness();
  h.apply(worker({ revision: 5, title: "New" }));
  expect(h.apply(worker({ revision: 4, title: "Old" }))[0]!.title).toBe("New");
});

it("retries an unanswered edit exactly as sent, on a paced timer, and sends a later edit after it (findings 2 and 3)", async () => {
  vi.useFakeTimers();
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.setReply(async requests => requests.map(() => ({ status: "failed" })));
  h.edit({ title: "Renamed", updatedAt: 600 });
  await vi.advanceTimersByTimeAsync(0);
  h.edit({ pinned: true, updatedAt: 601 });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(EDIT_RETRY_MS);
  expect(h.entries()).toHaveLength(2);
  expect(h.entries()[1]).toEqual(h.entries()[0]);
  h.setReply(applied(2));
  await vi.advanceTimersByTimeAsync(2 * EDIT_RETRY_MS);
  expect(h.entries()).toHaveLength(4);
  expect(h.entries()[2]).toEqual(h.entries()[0]);
  expect(h.entries()[3]).toMatchObject({ sequence: 2, fields: ["pinned"], pinned: true });
});

it("goes back to whole-row writes for a workspace whose worker predates field edits", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.setReply(async requests => requests.map(() => ({ status: "unsupported" })));
  h.edit({ title: "Renamed", updatedAt: 600 });
  await flushed();
  expect(h.persisted.flat().map(row => row.title)).toEqual(["Renamed"]);
  h.edit({ pinned: true, updatedAt: 700 });
  expect(h.sent).toHaveLength(1);
  expect(h.persisted).toHaveLength(2);
});

it("keeps whole-row writes for chats from workers that do not number rows", () => {
  const h = harness();
  h.apply({ ...worker({ revision: 0 }), revision: undefined });
  h.edit({ title: "Renamed", updatedAt: 600 });
  expect(h.persisted).toHaveLength(1);
  expect(h.sent).toEqual([]);
});
