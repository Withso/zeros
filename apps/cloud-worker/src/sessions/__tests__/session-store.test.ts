import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { quietProviderNotice } from "@zeros/protocol/provider-notice-policy";
import type { CloudV2MessageRow } from "@zeros/protocol/cloud-v2-relay";
import { CloudV2HistoryFrameSchema } from "@zeros/protocol/cloud-v2-relay";
import type { TurnInfo } from "@zeros/protocol/turns";
import { recordUser, SessionStore } from "../session-store";

const workspace = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const directories: string[] = [];
const stores: SessionStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.flush()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "zeros-worker-store-"));
  directories.push(directory);
  const store = await SessionStore.open(directory, workspace);
  stores.push(store);
  await store.upsert({ id: "chat", folder: workspace, agentId: "codex", title: "Original", createdAt: 42 });
  return { directory, store };
}
const row = (id: string, role: "user" | "agent", extra: Partial<AgentTextMessage> = {}): CloudV2MessageRow => ({
  msgId: id, kind: "text", createdAt: 100,
  payload: JSON.stringify({ id, kind: "text", role, text: id, createdAt: 100, ...extra }),
});
const prompt = (id: string) => ({ requestId: id, userMessageId: `user-${id}`, prompt: [{ type: "text" as const, text: id }], startedAt: 100 });
const runningTurn = (): TurnInfo => ({ chatId: "chat", turnId: "user-one", folder: "/workspace",
  workspaceId: "22222222-2222-4222-8222-222222222222", agentId: "codex", ord: 1, summary: "one",
  startedAt: 100, endedAt: null, status: "running", stopReason: null, preSnapshot: "before", postSnapshot: null, files: [] });

describe("durable per-chat sessions", () => {
  it("reloads quiet notices without advancing the visible last activity time", async () => {
    const { directory, store } = await setup();
    await store.enqueue("chat", prompt("one"));
    await store.claim("chat");
    const previous = store.summariesForFolder(workspace)[0].lastMessageAt;
    const notification = { sessionId: "exec", update: quietProviderNotice("quiet", "Routine provider diagnostic.") };
    await store.fold("chat", notification);
    await store.flush();
    const reopened = await SessionStore.open(directory, workspace);
    stores.push(reopened);
    const quiet = reopened.snapshot("chat")?.messages.find(message => message.id === "notice-quiet");
    expect(quiet).toMatchObject({ display: "quiet", message: "Routine provider diagnostic." });
    expect(reopened.summariesForFolder(workspace)[0].lastMessageAt).toBe(previous);
  });

  it("keeps the newer chat row when two devices push their own copies (no write-back ping-pong)", async () => {
    const { store } = await setup();
    const changes: unknown[] = [];
    store.onChange(change => { if (change.chat) changes.push(change.chat); });
    await store.upsert({ id: "chat", folder: workspace, agentId: "codex", title: "Mac B title", effort: "low", updatedAt: 2_000 });
    // Mac A compared against a stale copy and pushes its older row: it must not replace the newer one.
    await store.upsert({ id: "chat", folder: workspace, agentId: "codex", title: "Mac A title", effort: "medium", updatedAt: 1_000 });
    expect(store.metadata("chat")?.chat).toMatchObject({ title: "Mac B title", effort: "low", updatedAt: 2_000 });
    expect(changes).toHaveLength(1);
    // A newer row still applies, and a same-time row still applies (older builds changed pickers without touching time).
    await store.upsert({ id: "chat", folder: workspace, agentId: "codex", title: "Mac A title", effort: "medium", updatedAt: 3_000 });
    await store.upsert({ id: "chat", folder: workspace, agentId: "codex", title: "Mac A title", effort: "high", updatedAt: 3_000 });
    expect(store.metadata("chat")?.chat).toMatchObject({ title: "Mac A title", effort: "high", updatedAt: 3_000 });
    expect(changes).toHaveLength(3);
  });

  it("mirrors wake-up status as a compatible text row and retains it through restart and repeated delivery", async () => {
    const { store, directory } = await setup();
    const notification = { sessionId: "exec", update: { sessionUpdate: "wakeup_notice" as const, noticeId: "native-wake", source: "schedule_wakeup" as const, reason: "Check deployment", scheduledFor: 1_800_000_017_000 } };
    await store.fold("chat", notification);
    const rows = store.window("chat").messages;
    expect(rows).toHaveLength(1);
    expect(CloudV2HistoryFrameSchema.safeParse({ t: "history", messages: { chatId: "chat", rows } }).success).toBe(true);
    expect(JSON.parse(rows[0].payload)).toMatchObject({ kind: "text", role: "agent", phase: "commentary", wakeupNotice: { source: "schedule_wakeup", scheduledFor: 1_800_000_017_000 } });
    await store.flush();
    const reopened = await SessionStore.open(directory, workspace);
    stores.push(reopened);
    await reopened.fold("chat", notification);
    expect(reopened.window("chat").messages).toEqual(rows);
  });

  it("advances mirrored summary stamps across same-clock completion, background edits and restart", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    const { directory, store } = await setup();
    await store.enqueue("chat", prompt("one"));
    await store.claim("chat");
    const running = await store.saveTurn(runningTurn());
    expect(running!.updatedAt).toBeGreaterThan(running!.createdAt);
    const completed: TurnInfo = { ...runningTurn(), status: "completed", endedAt: 100, stopReason: "end_turn",
      postSnapshot: "after", files: [{ path: "file.ts", status: "modified", additions: 2, deletions: 1 }] };
    const final = await store.saveTurn(completed);
    expect(final!.updatedAt).toBeGreaterThan(running!.updatedAt!);
    expect((await store.saveTurn(completed))!.updatedAt).toBe(final!.updatedAt);
    await store.finish("chat", "one", { stopReason: "end_turn" });
    const reopened = await SessionStore.open(directory, workspace);
    stores.push(reopened);
    expect(reopened.snapshot("chat")!.messages[0]).toEqual(JSON.parse(JSON.stringify(final)));
    clock.mockReturnValue(90);
    const background = await reopened.saveTurn({ ...completed, files: [{ path: "file.ts", status: "modified", additions: 3, deletions: 1 }] });
    expect(background!.updatedAt).toBeGreaterThan(final!.updatedAt!);
    expect(JSON.parse(reopened.history("chat")[0].payload)).toMatchObject({ updatedAt: background!.updatedAt,
      turnSummary: { files: [{ path: "file.ts", status: "modified", additions: 3, deletions: 1 }] } });
  });

  it("preserves worker summary freshness through repeated prompt recording", async () => {
    const { store } = await setup();
    await store.enqueue("chat", prompt("one"));
    await store.claim("chat");
    const saved = await store.saveTurn(runningTurn());
    const draft = store.snapshot("chat")!;
    // Also covers legacy worker rows without a stamp: replay must not invent one.
    for (const updatedAt of [saved!.updatedAt, 101, undefined]) {
      (draft.messages[0] as AgentTextMessage).updatedAt = updatedAt;
      recordUser(draft, prompt("one"));
      expect((draft.messages[0] as AgentTextMessage).updatedAt).toBe(updatedAt);
      expect(JSON.parse(draft.rows[0].payload).updatedAt).toBe(updatedAt);
      expect(draft.messages[0]).toMatchObject({ turnSummary: saved!.turnSummary });
    }
  });

  it("keeps worker-owned summary stamps when older or newer imported prompts replace their content", async () => {
    const { store } = await setup();
    await store.enqueue("chat", prompt("one"));
    await store.claim("chat");
    const saved = await store.saveTurn(runningTurn());
    for (const updatedAt of [1, Date.now() + 60_000, undefined]) {
      await store.importMessages("chat", [row("user-one", "user", { updatedAt, text: "Imported prompt" })]);
      const opening = store.snapshot("chat")!.messages[0] as AgentTextMessage;
      expect(opening.updatedAt).toBe(saved!.updatedAt);
      expect(opening.turnSummary).toEqual(saved!.turnSummary);
      expect(opening.text).toBe("Imported prompt");
      expect(JSON.parse(store.history("chat")[0].payload).updatedAt).toBe(saved!.updatedAt);
    }
  });

  it.each(["invalid JSON", "invalid outbox", "invalid row envelope", "invalid pending interaction", "foreign workspace"])("isolates a chat file with %s while preserving its bytes and loading its siblings", async damage => {
    const { directory, store } = await setup();
    await store.enqueue("chat", prompt("one"));
    const healthy = { id: "healthy", folder: workspace, agentId: "codex", title: "Healthy chat", createdAt: 43 };
    await store.upsert(healthy);
    await store.importMessages("healthy", [row("answer", "agent")]);
    const path = join(directory, `${createHash("sha256").update("chat").digest("hex")}.json`);
    const saved = JSON.parse(await readFile(path, "utf8"));
    if (damage === "invalid outbox")
      saved.inbox[0].outbox = { deliveryId: "11111111-1111-4111-8111-111111111111", epoch: "-1", sequence: "1", acknowledged: true };
    if (damage === "invalid row envelope") saved.rows.push(null);
    if (damage === "invalid pending interaction")
      saved.pendingInteractions = [{ id: "permission", expiresAt: 100, kind: "permission", request: {} }];
    if (damage === "foreign workspace") saved.workspaceKey = "another-workspace";
    const corrupt = damage === "invalid JSON" ? "{damaged" : JSON.stringify(saved);
    await writeFile(path, corrupt);

    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.list().chats.map(chat => chat.id)).toEqual(["healthy"]);
    expect(reopened.list().chatDeletions).toEqual([]);
    expect(reopened.window("healthy").messages).toEqual([row("answer", "agent")]);
    expect(() => reopened.window("chat")).toThrow("unreadable persisted chat");
    expect(reopened.hasPendingInput("chat")).toBe(false);
    await expect(reopened.upsert({ ...healthy, id: "chat" })).rejects.toThrow("persisted chat");
    expect(await readFile(path, "utf8")).toBe(corrupt);
  });

  it("serves a damaged message unchanged without breaking title seeds or healthy messages", async () => {
    const { directory, store } = await setup();
    const damaged = row("damaged", "agent");
    damaged.payload = JSON.stringify({ ...JSON.parse(damaged.payload), text: { fixture: "damaged body" } });
    const messages = [row("prompt", "user"), damaged, row("answer", "agent")];
    await store.importMessages("chat", messages);

    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.window("chat").messages).toEqual(messages);
    expect(reopened.titleSeeds(["chat"])).toEqual([
      { chatId: "chat", messageId: "prompt", prompt: "prompt", answered: true },
    ]);
  });

  it("preserves damaged rows through parent updates, retractions and restart", async () => {
    const { store, directory } = await setup();
    const parent = { msgId: "parent", kind: "tool", createdAt: 100, payload: JSON.stringify({
      id: "parent", kind: "tool", toolCallId: "parent", title: "Task", status: "completed", createdAt: 100,
    }) };
    const child = row("broken", "agent", { parentToolId: "parent" });
    child.payload = JSON.stringify({ ...JSON.parse(child.payload), text: {} });
    await store.importMessages("chat", [row("u", "user"), parent, child]);
    expect(store.messagesForTurn("chat", "u")).toContainEqual(expect.objectContaining({
      id: "broken", kind: "unknown", parentToolId: "parent",
    }));
    await store.fold("chat", { sessionId: "", update: {
      sessionUpdate: "message_parent_update", messageIds: ["broken"], parentToolId: "other",
    } });
    await store.fold("chat", { sessionId: "", update: {
      sessionUpdate: "message_retraction", messageIds: ["parent"],
    } });
    await store.flush();
    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.window("chat").messages).toContainEqual(child);
    expect(reopened.window("chat").messages.some(message => message.kind === "unknown")).toBe(false);
  });

  it("stops turn reads at a damaged prompt and saves its summary without replacing the row", async () => {
    const { store, directory } = await setup();
    const broken = row("user-one", "user");
    broken.payload = JSON.stringify({ ...JSON.parse(broken.payload), text: {} });
    const steer = row("steer", "user", { steeredTurnId: "earlier" });
    steer.payload = JSON.stringify({ ...JSON.parse(steer.payload), text: {} });
    await store.importMessages("chat", [row("earlier", "user"), steer, row("answer", "agent"), broken, row("next", "agent")]);
    expect(store.messagesForTurn("chat", "earlier").map(message => message.id)).toEqual(["steer", "answer"]);
    expect(store.messagesForTurn("chat", "user-one").map(message => message.id)).toEqual(["next"]);
    const turn = runningTurn();
    expect(await store.saveTurn(turn)).toBeUndefined();
    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.window("chat").messages).toContainEqual(broken);
    expect(reopened.turnRecord("chat", "user-one")).toEqual(turn);
  });

  it("archives an unreadable file when deleting and publishes a durable tombstone", async () => {
    const { directory } = await setup();
    const filename = `${createHash("sha256").update("chat").digest("hex")}.json`;
    const damaged = "{damaged";
    await writeFile(join(directory, filename), damaged);
    const store = await SessionStore.open(directory, workspace);
    const changes: unknown[] = [];
    store.onChange(change => changes.push(change));
    await store.delete("chat");
    expect(changes).toContainEqual(expect.objectContaining({ chatId: "chat", deleted: true }));
    const archive = (await readdir(directory)).find(name => name.startsWith(`${filename}.unreadable`));
    expect(archive).toBeDefined();
    expect(await readFile(join(directory, archive!), "utf8")).toBe(damaged);
    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.list().chatDeletions).toEqual(["chat"]);
    expect(reopened.window("chat").messages).toEqual([]);
    await expect(reopened.upsert({ id: "chat", folder: workspace, agentId: "codex", createdAt: 42 })).rejects.toThrow("was deleted");
  });
  it("keeps native identity, creation time and rich rows across restart and stale metadata writes", async () => {
    const { store, directory } = await setup();
    await store.bind("chat", "codex", "native-thread");
    await store.upsert({ id: "chat", folder: workspace, agentId: "codex", title: "Renamed", createdAt: 0, providerBinding: null });
    await store.importMessages("chat", [row("u", "user", { retryText: "Expanded source", autoAction: "commit" })]);
    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.snapshot("chat")).toMatchObject({ nativeSessionId: "native-thread", chat: { title: "Renamed", createdAt: 42, providerBinding: { resumeId: "native-thread" } } });
    expect(reopened.window("chat").messages).toEqual([row("u", "user", { retryText: "Expanded source", autoAction: "commit" })]);
    const files = await readdir(directory);
    expect(files.filter((file) => file.endsWith(".json"))).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(directory, files[0]), "utf8"));
    expect(Object.keys(saved)).not.toContain("agents");
    expect(Object.keys(saved)).not.toContain("env");
    await expect(SessionStore.open(directory, "cloud://foreign/owner")).rejects.toThrow("workspace");
  });

  it("folds complete native updates and authoritative corrections through shared applyUpdate", async () => {
    vi.spyOn(Date, "now").mockReturnValue(100);
    const { store } = await setup();
    await store.enqueue("chat", { ...prompt("first"), bubble: { displayText: "@source", retryText: "expanded" } });
    await store.claim("chat");
    await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "user_message_chunk", messageId: "native-user", content: { type: "text", text: "expanded" } } });
    await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "Working draft" } } });
    await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call", toolCallId: "tool", title: "Read file", kind: "read", status: "in_progress" } });
    await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "agent_message_chunk", messageId: "answer", textMode: "replace", content: { type: "text", text: "Final" }, phase: "final_answer" } });
    await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed" } });
    const rows = store.window("chat").messages;
    expect(rows.map((entry) => JSON.parse(entry.payload))).toMatchObject([
      { id: "user-first", text: "@source", retryText: "expanded", messageId: "native-user" },
      { text: "Final", messageId: "answer", phase: "final_answer" },
      { toolCallId: "tool", status: "completed" },
    ]);
    expect(rows).toHaveLength(3);
  });

  it("selects newest by ordinal, snaps to the turn opening, and pages chronologically", async () => {
    const { store } = await setup();
    await store.importMessages("chat", [row("u1", "user"), row("a1", "agent"), row("u2", "user"), row("a2", "agent"), row("steer", "user", { steeredTurnId: "u2" }), row("a3", "agent")]);
    await store.importMessages("chat", [row("a1", "agent", { text: "late correction", createdAt: 900 })]);
    expect(store.window("chat", 1).messages.map((entry) => entry.msgId)).toEqual(["u2", "a2", "steer", "a3"]);
    expect(store.window("chat", 2, 5).messages.map((entry) => entry.msgId)).toEqual(["u2", "a2"]);
    expect(store.older("chat", "u2", 1).messages.map((entry) => entry.msgId)).toEqual(["a1"]);
    expect(store.older("chat", "missing").messages).toEqual([]);
  });

  it("returns a separate opening when one turn exceeds the 1000-row budget without hiding the gap", async () => {
    const { store } = await setup();
    await store.importMessages("chat", [row("opening", "user"), ...Array.from({ length: 1200 }, (_, i) => row(`a${i}`, "agent"))]);
    const page = store.window("chat", 200);
    expect(page.messages).toHaveLength(200);
    expect(page.turnOpening?.msgId).toBe("opening");
    expect(page.messages[0].msgId).toBe("a1000");
    expect(store.older("chat", page.messages[0].msgId, 200).messages.at(-1)?.msgId).toBe("a999");
    expect(store.window("chat", 1e9).messages).toHaveLength(1000);
    expect(store.window("chat", 0).messages).toEqual([]);
    expect(store.window("chat", -1).messages).toHaveLength(1000);
  });

  it("serializes writes, deduplicates prompt deliveries and keeps completed receipts", async () => {
    const { store } = await setup();
    const delivered = await Promise.all([store.enqueue("chat", prompt("one")), store.enqueue("chat", prompt("one"))]);
    expect(delivered.map((result) => result.duplicate)).toEqual([false, true]);
    expect((await store.claim("chat"))?.requestId).toBe("one");
    expect(await store.claim("chat")).toBeUndefined();
    await store.finish("chat", "one", { stopReason: "end_turn" });
    const retry = await store.enqueue("chat", { ...prompt("one"), requestId: "new-envelope" });
    expect(retry).toMatchObject({ duplicate: true, entry: { state: "completed", response: { stopReason: "end_turn" } } });
    expect(await store.claim("chat")).toBeUndefined();
    await expect(store.enqueue("chat", { ...prompt("one"), prompt: [{ type: "text", text: "different instruction" }] })).rejects.toThrow("different");
  });

  it("retains queued messages on Stop; a new explicit send runs before the retained FIFO", async () => {
    const { store } = await setup();
    await store.enqueue("chat", prompt("a"));
    await store.claim("chat");
    await store.enqueue("chat", prompt("b"));
    await store.enqueue("chat", prompt("c"));
    await store.stop("chat");
    await store.finish("chat", "a", { stopReason: "cancelled" });
    expect(await store.claim("chat")).toBeUndefined();
    expect(store.snapshot("chat")?.inbox.filter((entry) => entry.state === "queued").map((entry) => entry.requestId)).toEqual(["b", "c"]);
    await store.enqueue("chat", prompt("d"));
    expect((await store.claim("chat"))?.requestId).toBe("d");
    await store.finish("chat", "d", { stopReason: "end_turn" });
    expect((await store.claim("chat"))?.requestId).toBe("b");
  });

  it("never replays a prompt whose native delivery was interrupted by a worker restart", async () => {
    const { store, directory } = await setup();
    await store.enqueue("chat", prompt("uncertain"));
    await store.claim("chat");
    await store.enqueue("chat", prompt("pending"));
    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.snapshot("chat")).toMatchObject({ paused: true, inbox: [{ state: "interrupted" }, { state: "queued" }] });
    expect(await reopened.claim("chat")).toBeUndefined();
    expect((await reopened.enqueue("chat", prompt("uncertain"))).duplicate).toBe(true);
    expect(await reopened.claim("chat")).toBeUndefined();
    expect(reopened.window("chat").messages[0].msgId).toBe("user-uncertain");
  });

  // R13-9: the turn's own record (and the prompt row's mirrored summary every device caches) ends with the turn, so no
  // copy keeps saying running after a restart interrupted it.
  it("ends a turn's record and mirrored summary when a worker restart interrupts it", async () => {
    const { store, directory } = await setup();
    await store.enqueue("chat", prompt("one"));
    await store.claim("chat");
    const running = await store.saveTurn(runningTurn());
    await store.flush();
    const reopened = await SessionStore.open(directory, workspace);
    stores.push(reopened);
    expect(reopened.snapshot("chat")).toMatchObject({ inbox: [{ state: "interrupted" }] });
    const turn = reopened.turnRecord("chat", "user-one")!;
    expect(turn).toMatchObject({ status: "failed", stopReason: null });
    expect(turn.endedAt).toEqual(expect.any(Number));
    expect(turn.endedAt!).toBeGreaterThanOrEqual(turn.startedAt);
    const mirrored = JSON.parse(reopened.history("chat")[0].payload) as AgentTextMessage;
    expect(mirrored.turnSummary).toMatchObject({ status: "failed", endedAt: turn.endedAt, stopReason: null });
    expect(mirrored.updatedAt).toBeGreaterThan(running!.updatedAt!);
    expect(reopened.snapshot("chat")!.messages[0]).toMatchObject({ turnSummary: { status: "failed", endedAt: turn.endedAt } });
  });

  // A silent or idle stop reopens the store at the next wake, maybe hours later: the turn ends at its last saved write.
  it("ends an interrupted turn at its last saved write, not when the worker reopens", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      const { store, directory } = await setup();
      await store.enqueue("chat", prompt("one"));
      await store.claim("chat");
      await store.saveTurn(runningTurn());
      vi.setSystemTime(1_060_000);
      await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "agent_message_chunk", messageId: "reply", content: { type: "text", text: "partial" } } });
      await store.flush();
      const lastWrite = Math.max(...store.snapshot("chat")!.messages.map(message =>
        Math.max(message.createdAt, "updatedAt" in message && typeof message.updatedAt === "number" ? message.updatedAt : 0)));
      vi.setSystemTime(1_060_000 + 9 * 60 * 60 * 1000);
      const reopened = await SessionStore.open(directory, workspace);
      stores.push(reopened);
      const turn = reopened.turnRecord("chat", "user-one")!;
      expect(turn.status).toBe("failed");
      expect(turn.endedAt).toBe(lastWrite);
      expect(turn.endedAt!).toBeGreaterThanOrEqual(1_060_000);
      const mirrored = JSON.parse(reopened.history("chat")[0].payload) as AgentTextMessage;
      expect(mirrored.turnSummary).toMatchObject({ endedAt: lastWrite });
      expect(mirrored.updatedAt).toBe(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists deletion tombstones and refuses stale upserts or late stream writes", async () => {
    const { store, directory } = await setup();
    await store.delete("chat");
    const reopened = await SessionStore.open(directory, workspace);
    expect(reopened.list()).toEqual({ chats: [], chatDeletions: ["chat"] });
    await expect(reopened.upsert({ id: "chat", folder: workspace })).rejects.toThrow("deleted");
    await expect(reopened.importMessages("chat", [row("late", "agent")])).rejects.toThrow("deleted");
  });

  it("bounds imports, skips malformed rows and preserves update order", async () => {
    const { store } = await setup();
    expect(await store.importMessages("chat", [row("a", "agent"), { ...row("bad", "agent"), payload: "{" }, row("a", "agent", { text: "replacement" })])).toBe(2);
    expect(store.window("chat").messages).toHaveLength(1);
    expect(JSON.parse(store.window("chat").messages[0].payload).text).toBe("replacement");
    await expect(store.importMessages("chat", Array(5001).fill(row("a", "agent")))).rejects.toThrow("5000");
    await expect(store.importMessages("unknown", [row("a", "agent")])).rejects.toThrow("Unknown chat");
  });

  it("coalesces a 5000-row chat's stream at 500 ms and flushes immediately at turn end", async () => {
    const { store, directory } = await setup();
    await store.enqueue("chat", prompt("large"));
    await store.claim("chat");
    await store.importMessages("chat", Array.from({ length: 5000 }, (_, i) => row(`large-${i}`, "agent", { text: "x".repeat(1024) })));
    const save = vi.spyOn(store as unknown as { save(data: unknown): Promise<void> }, "save");
    const stringify = vi.spyOn(JSON, "stringify");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const chunk = () => store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "agent_message_chunk", messageId: "stream", content: { type: "text", text: "delta" } } });
      await chunk();
      expect(save.mock.calls.length).toBe(0);
      for (let i = 0; i < 99; i++) await chunk();
      // Neither an unchanged history nor its payload strings are reserialized
      // per token. Only the growing row is folded and encoded during a burst.
      expect(stringify.mock.calls.some(([value]) => value && typeof value === "object" && "rows" in value)).toBe(false);
      await vi.advanceTimersByTimeAsync(499);
      expect(save.mock.calls.length).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await store.flush();
      expect(save).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 10; i++) await chunk();
      await store.finish("chat", "large", { stopReason: "end_turn" });
      expect(save).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(save).toHaveBeenCalledTimes(2);
      const reopened = await SessionStore.open(directory, workspace);
      expect(reopened.snapshot("chat")?.rows).toHaveLength(5002);
      expect(JSON.parse(reopened.window("chat", 1).messages.at(-1)!.payload).text).toBe("delta".repeat(110));
    } finally { vi.useRealTimers(); }
  });
});

it("answers chat changes only for numbers it still remembers, and never numbers message-only changes", async () => {
  const { store } = await setup();
  const start = store.chatFeed();
  const sequences: number[] = [];
  store.onChange(change => { if (change.chatSequence) sequences.push(change.chatSequence); });
  await store.importMessages("chat", [{ msgId: "m", kind: "text", createdAt: 1, payload: JSON.stringify({ id: "m", kind: "text", role: "user", text: "hi", createdAt: 1 }) }]);
  expect(store.chatFeed()).toEqual(start);
  for (let index = 1; index <= 513; index++) await store.upsert({ id: "chat", folder: workspace, agentId: "codex", title: `T${index}`, createdAt: 42, updatedAt: index });
  expect(sequences).toEqual(Array.from({ length: 513 }, (_, index) => start.sequence + index + 1));
  const end = store.chatFeed().sequence;
  expect(store.chatChangesSince(start.epoch, end - 512)).toMatchObject({ chats: [{ id: "chat", title: "T513" }], chatDeletions: [] });
  expect(store.chatChangesSince(start.epoch, end - 513)).toMatchObject({ reset: true });
});

it("bounds remembered transcript changes across chats, keeps streaming to one entry, and treats deletion as a removal", async () => {
  const { store } = await setup();
  await store.upsert({ id: "other", folder: workspace, agentId: "codex", title: "Other", createdAt: 43 });
  const message = (id: string) => ({ msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text: id, createdAt: 1 }) });
  const since = (chatId: string, after: number) => store.messageChangesSince(chatId, store.messageFeed(chatId).epoch, after);
  const start = store.messageFeed("chat").sequence;
  // The same streamed row edited many times is one remembered change.
  for (let index = 0; index < 600; index++)
    await store.fold("chat", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "streamed", content: { type: "text", text: "x" } } });
  expect(since("chat", start)).toMatchObject({ ids: [expect.any(String)], messages: [expect.objectContaining({ kind: "text" })] });
  // One change touching more rows than are kept per change is not remembered: an earlier number reads the whole window.
  const beforeImport = store.messageFeed("chat").sequence;
  await store.importMessages("chat", Array.from({ length: 1025 }, (_, index) => message(`bulk${index}`)));
  expect(since("chat", beforeImport)).toMatchObject({ reset: true });
  // Another chat's changes past the global bound evict this chat's oldest ones.
  const kept = store.messageFeed("chat").sequence;
  await store.importMessages("chat", [message("late")]);
  expect(since("chat", kept)).toMatchObject({ ids: expect.arrayContaining(["late"]) });
  for (let batch = 0; batch < 9; batch++)
    await store.importMessages("other", Array.from({ length: 1000 }, (_, index) => message(`o${batch}-${index}`)));
  expect(since("chat", kept)).toMatchObject({ reset: true });
  await store.delete("chat");
  expect(since("chat", 0)).toMatchObject({ reset: true });
});

describe("transcript change log memory", () => {
  const message = (id: string, text = id) => ({ msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text, createdAt: 1 }) });
  type Internals = { messageLogs: Map<string, unknown>; messageChangeOrder: Array<{ change: { ids: string[] } }> };
  const reachableIds = (store: SessionStore) => (store as unknown as Internals).messageChangeOrder.reduce((total, item) => total + item.change.ids.length, 0);

  it("holds no IDs or logs for deleted chats, including one cut to empty first", async () => {
    const { store } = await setup();
    for (let index = 0; index < 12; index++) {
      const id = `bulk-${index}`;
      await store.upsert({ id, folder: workspace, agentId: "codex", title: id, createdAt: 1 });
      await store.importMessages(id, Array.from({ length: 1000 }, (_, row) => message(`${id}-${row}`)));
      await store.delete(id);
    }
    for (let index = 0; index < 16; index++) {
      const id = `cut-${index}`;
      await store.upsert({ id, folder: workspace, agentId: "codex", title: id, createdAt: 1 });
      await store.importMessages(id, [message(`${id}-only`)]);
      await store.truncateMessages(id, `${id}-only`);
      await store.delete(id);
    }
    expect(reachableIds(store)).toBe(0);
    expect([...(store as unknown as Internals).messageLogs.keys()].filter(id => id.startsWith("bulk-") || id.startsWith("cut-"))).toEqual([]);
  });

  it("evicts the oldest change, not a stream that was just edited again", async () => {
    const { store } = await setup();
    const stream = (text: string) => store.fold("chat", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "live", content: { type: "text", text } } });
    await stream("one");
    await store.upsert({ id: "other", folder: workspace, agentId: "codex", title: "Other", createdAt: 1 });
    for (let batch = 0; batch < 8; batch++) await store.importMessages("other", Array.from({ length: 1000 }, (_, row) => message(`o${batch}-${row}`)));
    await store.importMessages("other", Array.from({ length: 191 }, (_, row) => message(`tail-${row}`)));
    const behind = store.messageFeed("chat");
    await stream(" two"); // the same row again: now the newest change
    await store.upsert({ id: "third", folder: workspace, agentId: "codex", title: "Third", createdAt: 1 });
    await store.importMessages("third", [message("pushes-past-the-bound")]);
    expect(store.messageChangesSince("chat", behind.epoch, behind.sequence)).toMatchObject({ ids: expect.any(Array) });
  });

  it("answers reset rather than send a delta past the byte budget", async () => {
    const { store } = await setup();
    const stream = (text: string) => store.fold("chat", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "big", content: { type: "text", text } } });
    await stream("x");
    const before = store.messageFeed("chat");
    // Counted as encoded: 6 million CJK characters are 18 MB of UTF-8, though under 16 million code units.
    await stream("字".repeat(6 * 1024 * 1024));
    expect(store.messageChangesSince("chat", before.epoch, before.sequence)).toMatchObject({ reset: true });
  });

  it("counts JSON escaping, and sends a large delta that fits a frame", async () => {
    const { store } = await setup();
    const stream = (messageId: string, text: string) => store.fold("chat", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } });
    await stream("quoted", "x");
    let before = store.messageFeed("chat");
    // 5 million quotes are 5 MB raw but escape to over 16 MB inside the encoded row: it cannot fit.
    await stream("quoted", '"'.repeat(5 * 1024 * 1024));
    expect(store.messageChangesSince("chat", before.epoch, before.sequence)).toMatchObject({ reset: true });
    await store.fold("chat", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "plain", content: { type: "text", text: "y" } } });
    before = store.messageFeed("chat");
    // 10 MB of plain text fits a 16 MiB frame: sent, not reset.
    await stream("plain", "y".repeat(10 * 1024 * 1024));
    expect(store.messageChangesSince("chat", before.epoch, before.sequence)).toMatchObject({ ids: expect.any(Array) });
  });
});
