import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SessionStore } from "../../sessions/session-store";
import { TurnService } from "../turns";
import { ChatService } from "../chat-service";
import { repositoryFixture } from "./repository-fixture";

async function setup() {
  const fixture = await repositoryFixture();
  const store = await SessionStore.open(fixture.state, fixture.scope.key);
  const turns = new TurnService(store, fixture.scope);
  const chats = new ChatService(store, fixture.scope, async () => {}, turns);
  await store.upsert({ id: "chat", folder: fixture.root, agentId: "codex", createdAt: 1 });
  const edit = async (turnId: string, path: string, contents: string | Buffer) => {
    const { entry } = await store.enqueue("chat", { requestId: turnId, userMessageId: turnId,
      prompt: [{ type: "text", text: "Edit the file" }], startedAt: Date.now() });
    await store.claim("chat"); await turns.begin("chat", entry, "codex");
    await writeFile(join(fixture.root, path), contents);
    await store.fold("chat", { sessionId: "execution", update: { sessionUpdate: "tool_call",
      toolCallId: `${turnId}-edit`, title: "Edit", kind: "edit", status: "completed", rawInput: { path } } });
    await store.finish("chat", turnId, { stopReason: "end_turn" });
    await turns.finish("chat", turnId, { status: "completed", stopReason: "end_turn" });
  };
  return { ...fixture, store, turns, chats, edit };
}

it("resets the authored turn span without changing another file, staging or transcript", async () => {
  const f = await setup();
  await f.edit("first", "readme.txt", "first\n");
  await f.edit("second", "second.txt", "second\n");
  await writeFile(join(f.root, "unrelated.txt"), "staged by another actor\n");
  await f.git("add", "unrelated.txt");
  const index = await f.git("diff", "--cached"), transcript = f.store.history("chat");
  const result = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "filesOnly" });
  expect(result).toMatchObject({ truncated: 0, conflicts: [], skipped: [] });
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("initial\n");
  await expect(readFile(join(f.root, "second.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await f.git("diff", "--cached")).toBe(index);
  expect(f.store.history("chat")).toEqual(transcript);
});

it("keeps an overlapping later edit and reports a reset conflict", async () => {
  const f = await setup();
  await f.edit("first", "readme.txt", "turn edit\n");
  await writeFile(join(f.root, "readme.txt"), "unrelated later edit\n");
  const result = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "filesOnly" });
  expect(result).toMatchObject({ conflicts: [{ path: "readme.txt", result: "conflict" }], applied: [] });
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("unrelated later edit\n");
});

it("can undo a file reset after the session store restarts", async () => {
  const f = await setup();
  await f.edit("first", "readme.txt", "turn edit\n");
  const reset = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "filesOnly" }) as { resetId: string };
  await f.store.flush();
  const reopened = await SessionStore.open(f.state, f.scope.key);
  const chats = new ChatService(reopened, f.scope, async () => {}, new TurnService(reopened, f.scope));
  const result = await chats.handle("turns.undoReset", { resetId: reset.resetId });
  expect(result).toMatchObject({ restored: [{ path: "readme.txt", result: "restored" }], transcriptRestored: false });
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("turn edit\n");
});

it("replaces the full transcript and provider context, then restores it on an unused undo after restart", async () => {
  const f = await setup();
  const chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first\n");
  await f.edit("second", "second.txt", "second\n");
  await f.store.bind("chat", "codex", "native-before-cut");
  const rows = f.store.history("chat"), records = f.store.turnRecords("chat");
  const reset = await chats.handle("turns.reset", { chatId: "chat", turnId: "first" }) as { resetId: string };
  expect(f.store.history("chat")).toEqual([]);
  expect(f.store.turnRecords("chat")).toEqual([]);
  expect(f.store.metadata("chat")).toMatchObject({ chat: { sessionId: null, providerBinding: null } });
  expect(f.store.metadata("chat")?.nativeSessionId).toBeUndefined();
  expect(f.store.receipt("chat", "first")?.state).toBe("completed");
  await f.store.importMessages("chat", [...rows]);
  expect(f.store.history("chat")).toEqual([]);
  await f.store.flush();
  const reopened = await SessionStore.open(f.state, f.scope.key);
  const restored = await new ChatService(reopened, f.scope, async () => {}, new TurnService(reopened, f.scope), { historyReplacement: () => true })
    .handle("turns.undoReset", { resetId: reset.resetId });
  expect(restored).toMatchObject({ transcriptRestored: true, messagesRestored: rows.length });
  expect(reopened.history("chat")).toEqual(rows);
  expect(reopened.turnRecords("chat")).toEqual(records);
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("first\n");
});

it("refuses Undo when a late row arrives before the replacement is claimed", async () => {
  const f = await setup();
  const chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("one", "readme.txt", "answer");
  const { resetId } = await chats.handle("turns.reset", { chatId: "chat", turnId: "one", edit: true }) as { resetId: string };
  await f.store.fold("chat", { sessionId: "execution", update: { sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "late output" } } });
  expect(f.store.history("chat")).toHaveLength(1);
  expect(await chats.handle("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: false });
});

it.each(["delivering", "queued"])("undoes an edit while its replacement is %s, preserving earlier rows", async stage => {
  const f = await setup();
  const chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true,
    mutate: async (id, _cut, action, guard) => {
      if (guard) expect(await f.store.prepareCut(id, guard)).toBe(true);
      return action();
    } });
  await f.edit("keep", "readme.txt", "keep");
  await f.edit("edit", "readme.txt", "edit");
  const original = f.store.history("chat");
  const { resetId, replacementId } = await chats.handle("turns.reset", { chatId: "chat", turnId: "edit", edit: true }) as { resetId: string; replacementId: string };
  if (stage === "queued") await f.store.enqueue("chat", { requestId: replacementId, userMessageId: replacementId, prompt: [{ type: "text", text: "changed" }], startedAt: Date.now() });
  expect(await chats.handle("turns.undoReset", { resetId, sequence: stage === "queued" ? "0" : "2" })).toMatchObject({ transcriptRestored: true });
  expect(f.store.history("chat")).toEqual(original);
  expect(await f.store.claim("chat")).toBeUndefined();
});

it.each(["pending", "tool", "other"])("guards both files and history during edit undo with %s", async kind => {
  const f = await setup(), close = vi.fn(async () => {});
  const chats = new ChatService(f.store, f.scope, close, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first\n");
  const original = f.store.history("chat");
  const { resetId, replacementId } = await chats.handle("turns.reset", { chatId: "chat", turnId: "first", edit: true }) as { resetId: string; replacementId: string };
  expect(replacementId).toBeTruthy();
  const id = kind === "other" ? "other" : replacementId;
  const { entry } = await f.store.enqueue("chat", { requestId: id, userMessageId: id, prompt: [{ type: "text", text: "changed" }], startedAt: Date.now() });
  await f.store.claim("chat");
  await f.turns.begin("chat", entry, "codex");
  if (kind === "tool") await f.store.fold("chat", { sessionId: "execution", update: { sessionUpdate: "tool_call",
    toolCallId: "new", title: "Edit", kind: "edit", status: "completed", rawInput: {} } });
  const current = f.store.history("chat");
  expect(await chats.handle("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: kind === "pending" });
  expect(f.store.history("chat")).toEqual(kind === "pending" ? original : current);
  expect(f.store.turnRecords("chat").map(turn => turn.turnId)).toEqual([kind === "pending" ? "first" : id]);
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe(kind === "pending" ? "first\n" : "initial\n");
  expect(close).toHaveBeenCalledTimes(kind === "pending" ? 2 : 1);
});

it("reports an unsuccessful file rollback when the edited history cannot be saved", async () => {
  const f = await setup(), chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first");
  const request = { chatId: "chat", turnId: "first", lastMsgId: "first" };
  const { replacementId } = await chats.handle("turns.reset", { ...request, files: true, mode: "prepareEdit" }) as { replacementId: string };
  vi.spyOn(f.store, "saveReset").mockImplementationOnce(async (_id, _reset, _from, apply) => {
    await apply?.();
    throw new Error("write failed");
  });
  vi.spyOn(f.turns, "undo").mockRejectedValueOnce(new Error("restore failed"));
  const decision = expect(chats.handle("turns.reset", { ...request, mode: "editResult", replacementId })).rejects.toThrow("Couldn’t undo the reset");
  await expect(chats.acceptEdit({ deliveryId: "delivery", payload: { chatId: "chat", userMessageId: replacementId, agentId: "codex",
    startedAt: 3, prompt: [{ type: "text", text: "new" }] }, receipt: { chatId: "chat", userMessageId: replacementId,
    workspaceId: f.scope.workspace.id, epoch: "0", sequence: "1", acceptedAt: new Date().toISOString(), workspaceState: "running" },
  })).rejects.toThrow("Couldn’t undo the reset");
  await decision;
  expect(f.store.history("chat")[0].msgId).toBe("first");
});

it.each(["finish", "fold", "late"])("allows Undo when a failed start was the only event after the edit via %s", async method => {
  const f = await setup(), chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first");
  const originalHistory = f.store.history("chat");
  const { resetId, replacementId: id } = await chats.handle("turns.reset", { chatId: "chat", turnId: "first", edit: true }) as { resetId: string; replacementId: string };
  await f.store.enqueue("chat", { requestId: id, userMessageId: id, prompt: [{ type: "text", text: "changed" }], startedAt: Date.now() });
  await f.store.claim("chat");
  const failure = { sessionId: "chat", update: { sessionUpdate: "error_notice", noticeId: "failure",
    message: "failed", severity: "error", at: 3, turnFailure: { turnId: id, kind: "unknown" } } } as const;
  if (method === "fold") await f.store.fold("chat", failure);
  await f.store.finish("chat", id, undefined, "failed", method === "finish" ? failure : undefined);
  if (method === "late") await f.store.fold("chat", failure);
  expect(await chats.handle("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: true });
  expect(f.store.history("chat")).toEqual(originalHistory);
});

it("edits an older cloud prompt with no turn without offering undo", async () => {
  const f = await setup(), chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.store.enqueue("chat", { requestId: "old", userMessageId: "old", prompt: [{ type: "text", text: "old" }], startedAt: 1 });
  await f.store.claim("chat");
  expect(await chats.handle("turns.reset", { chatId: "chat", turnId: "old", edit: true })).toMatchObject({ resetId: "", truncated: 1 });
  expect(f.store.history("chat")).toEqual([]);
});

it("keeps a continued transcript on undo while restoring files", async () => {
  const f = await setup(), chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first\n");
  const reset = await chats.handle("turns.reset", { chatId: "chat", turnId: "first" }) as { resetId: string };
  await f.store.enqueue("chat", { requestId: "after", userMessageId: "after", prompt: [{ type: "text", text: "Continue" }], startedAt: Date.now() });
  await f.store.claim("chat");
  const continued = f.store.history("chat");
  expect(await chats.handle("turns.undoReset", { resetId: reset.resetId })).toMatchObject({ transcriptRestored: false });
  expect(f.store.history("chat")).toEqual(continued);
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("first\n");
});

it("guards a reset before changing files and returns the same undo ID on a lost reply", async () => {
  const f = await setup();
  const chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first\n");
  const reset = (lastMsgId: string) => chats.handle("turns.reset", { chatId: "chat", turnId: "first",
    expectedHistory: { revision: 0, lastMsgId } });
  await expect(reset("stale")).rejects.toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("first\n");
  const last = f.store.history("chat").at(-1)!.msgId;
  const saved = await reset(last) as { resetId: string };
  expect(saved.resetId).toBeTruthy();
  await writeFile(join(f.root, "readme.txt"), "later");
  expect(await reset(last)).toMatchObject({ resetId: saved.resetId, truncated: 0 });
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("later");
});

it("replays each file outcome with the undo ID after restarting", async () => {
  const f = await setup();
  const options = { historyReplacement: () => true };
  const chats = new ChatService(f.store, f.scope, async () => {}, f.turns, options);
  await f.edit("first", "readme.txt", "first\n");
  const outcomes = { applied: [{ path: "a", result: "restored" }], conflicts: [{ path: "b", result: "conflict" }],
    skipped: [{ path: "c", result: "skipped", reason: "no snapshot available" }] } as const;
  vi.spyOn(f.turns, "reset").mockResolvedValue({ applied: [...outcomes.applied], conflicts: [...outcomes.conflicts],
    skipped: [...outcomes.skipped], preResetSnapshot: null, postResetSnapshot: null });
  const params = { chatId: "chat", turnId: "first", expectedHistory: { revision: 0, lastMsgId: f.store.history("chat").at(-1)!.msgId } };
  const first = await chats.handle("turns.reset", params) as { resetId: string };
  expect(first).toMatchObject(outcomes);
  const reopened = await SessionStore.open(f.state, f.scope.key);
  const retry = new ChatService(reopened, f.scope, async () => {}, undefined, options);
  expect(await retry.handle("turns.reset", params)).toEqual({ ...first, truncated: 0 });
});

it("refuses a transcript mutation on an older control plane before cancelling or editing files", async () => {
  const f = await setup();
  await f.edit("first", "readme.txt", "first\n");
  let cancelled = false;
  const chats = new ChatService(f.store, f.scope, async () => { cancelled = true; }, f.turns);
  const rows = f.store.history("chat");
  await expect(chats.handle("turns.reset", { chatId: "chat", turnId: "first" })).rejects.toMatchObject({ code: "CLOUD_V2_UNSUPPORTED" });
  expect(cancelled).toBe(false);
  expect(f.store.history("chat")).toEqual(rows);
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("first\n");
});

it("truncates from a message without changing files, and refuses stale transcript imports", async () => {
  const f = await setup(), chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first\n");
  await f.edit("second", "second.txt", "second\n");
  const rows = f.store.history("chat");
  const second = rows.findIndex(row => row.msgId === "second");
  expect(await chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "second" })).toEqual({ removed: rows.length - second });
  expect(f.store.history("chat")).toEqual(rows.slice(0, second));
  await f.store.importMessages("chat", [...rows]);
  expect(f.store.history("chat")).toEqual(rows.slice(0, second));
  expect(await readFile(join(f.root, "second.txt"), "utf8")).toBe("second\n");
});

it("skips a missing legacy snapshot object without treating its authored file as absent", async () => {
  const f = await setup();
  await f.edit("first", "readme.txt", "turn edit\n");
  const turn = f.store.turnRecord("chat", "first")!;
  await f.store.saveTurn({ ...turn, preSnapshot: "a".repeat(40) });
  expect(await f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "filesOnly" }))
    .toMatchObject({ applied: [], skipped: [{ path: "readme.txt", result: "skipped", reason: "no snapshot available" }] });
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("turn edit\n");
});

it("returns replacement state only to a negotiated worker history reader", async () => {
  const f = await setup();
  await f.edit("first", "readme.txt", "first\n");
  await f.store.stopOutbox("chat", "3"); await f.store.truncateMessages("chat", "first");
  const modern = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  expect(await modern.handle("messages.window", { chatId: "chat" })).toEqual({ messages: [], historyState: { revision: 1, beforeEpoch: "3" }, messageFeed: { epoch: expect.any(String), sequence: expect.any(Number) } });
  expect(await f.chats.handle("messages.window", { chatId: "chat" })).toEqual({ messages: [], messageFeed: { epoch: expect.any(String), sequence: expect.any(Number) } });
  expect(await modern.handle("messages.windowOlder", { chatId: "chat", beforeMsgId: "first" })).toMatchObject({ historyState: { revision: 1, beforeEpoch: "3" } });
});

it("returns the durable cut even if private-ref cleanup is unavailable", async () => {
  const f = await setup(), chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  await f.edit("first", "readme.txt", "first\n");
  vi.spyOn(f.turns, "prune").mockRejectedValueOnce(new Error("Git cleanup unavailable"));
  expect(await chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first" })).toMatchObject({ removed: expect.any(Number) });
  expect(f.store.history("chat")).toEqual([]);
});

it("keeps five undo records and their referenced turn trees through pruning and Git GC", async () => {
  const f = await setup(), chats = new ChatService(f.store, f.scope, async () => {}, f.turns, { historyReplacement: () => true });
  const resets: string[] = [];
  for (let index = 0; index < 6; index++) {
    await f.edit(`turn-${index}`, "readme.txt", `turn ${index}\n`);
    const reset = await chats.handle("turns.reset", { chatId: "chat", turnId: `turn-${index}` }) as { resetId: string };
    resets.push(reset.resetId);
  }
  expect(f.store.resetRecord(resets[0]!)).toBeUndefined();
  expect(f.store.snapshot("chat")?.resets).toHaveLength(5);
  await f.git("gc", "--prune=now");
  const retained = f.store.snapshot("chat")!.resets!;
  for (const reset of retained) for (const tree of [reset.snapshot, reset.postSnapshot, ...reset.turns.flatMap(turn => [turn.preSnapshot, turn.postSnapshot])])
    if (tree) expect((await f.git("cat-file", "-t", tree)).trim()).toBe("tree");
  expect(await chats.handle("turns.undoReset", { resetId: resets[5] })).toMatchObject({ transcriptRestored: true });
  expect(await readFile(join(f.root, "readme.txt"), "utf8")).toBe("turn 5\n");
});
