import { afterEach, expect, it, vi } from "vitest";
import { ChatEngineMirror, WHOLE_ROW_RETRY_MS } from "../chat-engine-mirror";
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
  let sequence = 0, refreshes = 0, now = 1_000;
  let held: { title?: string; archived?: boolean } | undefined;
  let shown: ChatThread[] = initial;
  /** The store's own normalization of hydrated rows (as migratePersistedChat does). */
  let normalize = (chat: ChatThread) => chat;
  const apply = (snap: Snapshot) => {
    const result = mirror.reconcile(shown, snap);
    shown = result.chats.map(chat => normalize(chat));
    mirror.push(result.rowsToPush);
    return shown;
  };
  const mirror: ChatEngineMirror = new ChatEngineMirror({
    persist: async rows => { persisted.push(rows); },
    edit: requests => { sent.push(requests); return reply(requests); },
    writer: () => "mac-a",
    nextSequence: () => ++sequence,
    refresh: () => { refreshes++; if (mirror.lastSnapshot) apply(mirror.lastSnapshot); },
    deleteChat: async () => {},
    hasPendingEdit: () => held !== undefined,
    pendingEditValues: () => held,
    canSyncCloud: () => true,
    metrics: { pushed: () => {} },
    warn: () => {},
    now: () => now,
  });
  return {
    mirror, sent, persisted, refreshes: () => refreshes,
    setReply(next: typeof reply) { reply = next; },
    setNormalize(next: typeof normalize) { normalize = next; },
    hold(values: typeof held) { held = values; },
    advance(ms: number) { now += ms; },
    /** The renderer applying a worker snapshot, as ChatsPersistence does. */
    apply: (...rows: ChatThread[]) => apply(snapshot(...rows)),
    /** A user's action: the store reports it, then React's persistence effect runs. */
    edit(updates: Partial<ChatThread>, carried: ("title" | "archived")[] = []) {
      const before = shown.find(chat => chat.id === id)!, after = { ...before, ...updates };
      shown = shown.map(chat => chat.id === id ? after : chat);
      mirror.recordEdit(before, after, carried);
      mirror.pushAhead(shown);
    },
    row: () => shown.find(chat => chat.id === id)!,
    entries: () => sent.flat().map(chatEditEntry) as (Record<string, unknown> & { fields: string[]; expect?: Record<string, unknown> })[],
  };
}

it("sends only the fields the user changed, even with a clock behind the worker row (finding 2)", () => {
  const h = harness();
  h.apply(worker({ revision: 1, updatedAt: 10_000 }));
  h.edit({ title: "Renamed", updatedAt: 50 });
  expect(h.entries()).toEqual([{ id, folder, writer: "mac-a", sequence: 1, fields: ["title"], updatedAt: 10_000, title: "Renamed" }]);
  expect(h.persisted).toEqual([]);
});

it("never sends a boot cache, a snapshot or the store's normalization of one (finding 1)", () => {
  // A cached row from before another Mac's rename, with a newer time.
  const h = harness([worker({ revision: 0, title: "Old", effort: "max", updatedAt: 9_000 })]);
  h.setNormalize(chat => ({ ...chat, model: chat.model ?? "legacy-model" }));
  expect(h.apply(worker({ revision: 3, title: "New", model: null }))[0]).toMatchObject({ title: "New", effort: "low", model: "legacy-model" });
  h.mirror.pushAhead([{ ...h.row(), title: "Stale render", updatedAt: 99_999 }]);
  expect(h.sent).toEqual([]);
  expect(h.persisted).toEqual([]);
});

it("sends an effort change on a legacy chat against the worker's own model, not the displayed fallback", () => {
  const h = harness();
  h.setNormalize(chat => ({ ...chat, model: chat.model ?? "legacy-model" }));
  h.apply(worker({ revision: 1, model: null }));
  h.edit({ effort: "max", updatedAt: 600 });
  expect(h.entries()[0]).toMatchObject({ fields: ["effort"], effort: "max", expect: { agentId: "codex", model: null } });
});

it("sends a Fast toggle alone against the model shown, and a model pick with its configuration (finding 4)", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.setReply(applied(2));
  h.edit({ fast: true, updatedAt: 600 });
  expect(h.entries()[0]).toMatchObject({ fields: ["fast"], fast: true, expect: { agentId: "codex", model: "gpt" } });
  await flushed();
  h.apply(worker({ revision: 2, fast: true, updatedAt: 600 }));
  h.edit({ model: "gpt-2", effort: "high", fast: false, updatedAt: 700 });
  expect(h.entries()[1]).toMatchObject({ model: "gpt-2", effort: "high", fast: false, expect: { agentId: "codex" } });
  expect(h.entries()[1]!.fields).toEqual(expect.arrayContaining(["model", "effort", "fast"]));
  expect(h.entries()[1]!.expect).not.toHaveProperty("model");
});

it("sends a provider switch with the posture it set, so the worker refuses them together", () => {
  const h = harness();
  h.apply(worker({ revision: 1, permissionMode: "plan" }));
  h.edit({ agentId: "claude", agentName: "Claude", model: "opus", permissionMode: "auto", lastModeId: "default", updatedAt: 600 });
  expect(h.entries()[0]!.fields.toSorted()).toEqual(["agentId", "agentName", "effort", "fast", "lastModeId", "model", "permissionMode"]);
  expect(h.entries()[0]!.expect).toEqual({ agentId: "codex" });
});

it("leaves a rename the control plane carries to it, showing it while held (finding 1)", () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.hold({ title: "Held" });
  h.edit({ title: "Held", pinned: true, updatedAt: 600 }, ["title", "archived"]);
  expect(h.entries()).toEqual([expect.objectContaining({ fields: ["pinned"], pinned: true })]);
  expect(h.apply(worker({ revision: 1 }))[0]).toMatchObject({ title: "Held", pinned: true });
  h.hold(undefined);
  // Another Mac's later rename stands; nothing sends this Mac's title.
  expect(h.apply(worker({ revision: 3, title: "Theirs", pinned: true }))[0]!.title).toBe("Theirs");
  expect(h.entries().filter(entry => entry.fields.includes("title"))).toEqual([]);
});

it("shows what the worker refused as the worker has it, without waiting for a notice", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.setReply(async requests => requests.map(() => ({ status: "applied", revision: 1, refused: ["fast"] })));
  h.edit({ fast: true, updatedAt: 600 });
  await flushed();
  expect(h.refreshes()).toBe(1);
  expect(h.row().fast).toBe(false);
  expect(h.sent).toHaveLength(1);
});

it("keeps showing an accepted edit over a read that predates it, then follows the worker", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.edit({ title: "Mine", updatedAt: 600 });
  await flushed();
  expect(h.apply(worker({ revision: 1 }))[0]!.title).toBe("Mine");
  expect(h.apply(worker({ revision: 100, title: "Mine", updatedAt: 601 }))[0]!.title).toBe("Mine");
  expect(h.apply(worker({ revision: 101, title: "Theirs", updatedAt: 700 }))[0]!.title).toBe("Theirs");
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

it("retries an unanswered edit exactly as sent, on a paced timer, and sends a later edit after it", async () => {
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

it("records an edit made before its workspace confirmed and sends it once it does", () => {
  const h = harness([worker({ revision: 0 })]);
  h.edit({ title: "Early", updatedAt: 600 });
  expect(h.sent).toEqual([]);
  expect(h.apply(worker({ revision: 4 }))[0]!.title).toBe("Early");
  expect(h.entries()).toEqual([expect.objectContaining({ fields: ["title"], title: "Early" })]);
});

it("writes whole rows for a while after a worker answers it predates field edits, then tries again", async () => {
  const h = harness();
  h.apply(worker({ revision: 1 }));
  h.setReply(async requests => requests.map(() => ({ status: "unsupported" })));
  h.edit({ title: "Renamed", updatedAt: 600 });
  await flushed();
  expect(h.persisted.flat().map(row => row.title)).toEqual(["Renamed"]);
  h.setReply(applied(3));
  h.advance(WHOLE_ROW_RETRY_MS);
  h.apply(worker({ revision: 2, title: "Renamed", updatedAt: 600 }));
  h.edit({ pinned: true, updatedAt: 700 });
  expect(h.entries().at(-1)).toMatchObject({ fields: ["pinned"] });
});

it("keeps whole-row writes for chats from workers that do not number rows", () => {
  const h = harness();
  h.apply({ ...worker({ revision: 0 }), revision: undefined });
  h.edit({ title: "Renamed", updatedAt: 600 });
  expect(h.persisted).toHaveLength(1);
  expect(h.sent).toEqual([]);
});
