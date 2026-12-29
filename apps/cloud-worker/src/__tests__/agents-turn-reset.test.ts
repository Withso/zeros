import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import type { CloudV2PromptDelivery } from "@zeros/protocol/cloud-v2-prompts";
import { PromptInbox } from "../prompt-inbox";
import { Agents } from "../agents";
import { recordUser, SessionStore } from "../sessions/session-store";
import { ChatService } from "../workspace/chat-service";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { browserFrame, config, FakeDriver } from "./worker-fixtures";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const task of cleanup.splice(0)) await task(); });
function gate() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { release, promise }; }
async function setup(provider: "codex" | "claude" = "codex", interactions = false) {
  const f = await repositoryFixture(), store = await SessionStore.open(f.state, f.scope.key), drivers: FakeDriver[] = [];
  const frames: BridgeMessage[] = [], client = { id: "app", send: async (frame: BridgeMessage) => { frames.push(frame); } };
  const agents = new Agents(store, f.scope, { [provider]: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } },
    { ...config, agents: { ...config.agents, claude: { oauthToken: "offline-review-placeholder" } }, workspace: f.scope.workspace,
      ...(interactions ? { agentInteractions: 1 as const } : {}) }, client.send, () => {});
  const chats = new ChatService(store, f.scope, id => agents.closeChat(id), agents.turns,
    { historyReplacement: () => true, mutate: agents.mutateChat.bind(agents) });
  cleanup.push(async () => { await agents.dispose(); await store.flush(); });
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: provider, chatId: "chat", cwd: f.root }) as BridgeMessage);
  const opened = frames.find(frame => frame.type === "AGENT_SESSION_CREATED");
  if (opened?.type !== "AGENT_SESSION_CREATED") throw new Error("Missing session");
  await agents.handle(client, browserFrame("AGENT_PROMPT", { agentId: provider, sessionId: opened.session.sessionId,
    userMessageId: "first", prompt: [{ type: "text", text: "first" }] }) as BridgeMessage);
  await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
  return { ...f, store, agents, chats, drivers, frames, client, executionId: opened.session.sessionId };
}
function delivery(workspaceId: string, id: string, epoch = "1"): CloudV2PromptDelivery {
  return { deliveryId: randomUUID(), payload: { chatId: "chat", userMessageId: id, agentId: "codex", startedAt: Date.now(), prompt: [{ type: "text", text: id }] },
    receipt: { chatId: "chat", userMessageId: id, workspaceId, epoch, sequence: "2", acceptedAt: new Date().toISOString(), workspaceState: "running" } };
}

it.each(["claude", "codex"] as const)("sends only retained text to the %s driver after Reset and restored text after Undo", async provider => {
  const f = await setup(provider);
  const send = async (id: string, index: number) => {
    await f.agents.handle(f.client, browserFrame("AGENT_NEW_SESSION", { agentId: provider, chatId: "chat", cwd: f.root }) as BridgeMessage);
    const opened = f.frames.filter(frame => frame.type === "AGENT_SESSION_CREATED").at(-1)!;
    await f.agents.handle(f.client, browserFrame("AGENT_PROMPT", { agentId: provider, sessionId: opened.session.sessionId,
      userMessageId: id, prompt: [{ type: "text", text: id }] }) as BridgeMessage);
    await expect.poll(() => f.drivers[index]?.prompts.length).toBe(index ? 1 : 2);
    return f.drivers[index].prompts[0];
  };
  f.drivers[0].complete();
  await expect.poll(() => !!f.store.running("chat")).toBe(false);
  await send("discard", 0);
  await expect.poll(() => f.drivers[0].prompts.length).toBe(2);
  const result = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "discard", edit: true, mode: "transcriptOnly" }) as { resetId: string; replacementId: string };
  const content = await send(result.replacementId, 1);
  expect(JSON.stringify(content)).toContain("<user>first</user>");
  expect(JSON.stringify(content)).not.toContain("discard");
  await f.chats.handle("turns.undoReset", { resetId: result.resetId });
  expect(JSON.stringify(await send("next", 2))).toContain("<user>discard</user>");
});

it.each(["timeout", "restart", "no receipt"] as const)("refuses a late edit on %s without retiring the current turn", async reason => {
  const f = await setup();
  const request = { chatId: "chat", turnId: "first", lastMsgId: "first", files: true };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { replacementId } = await f.chats.handle("turns.reset", { ...request, mode: "prepareEdit" }) as { replacementId: string };
    let worker = f.chats;
    if (reason === "restart") {
      const store = await SessionStore.open(f.state, f.scope.key);
      worker = new ChatService(store, f.scope, async () => {}, undefined, { historyReplacement: () => true });
    } else {
      const result = reason === "timeout" && f.chats.handle("turns.reset", { ...request, mode: "editResult", replacementId });
      await vi.advanceTimersByTimeAsync(16_000);
      if (result) expect(await result).toEqual({});
    }
    vi.useRealTimers();
    await expect(worker.acceptEdit(delivery(f.scope.workspace.id, replacementId))).rejects.toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
    expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first"]);
    expect(f.drivers[0].disposed).toBe(false);
  } finally { vi.useRealTimers(); }
});

it.each(["rejection", "refusal"])("replays retained context after a driver %s of the first prompt", async kind => {
  const f = await setup();
  f.drivers[0].complete();
  await expect.poll(() => !!f.store.running("chat")).toBe(false);
  await f.agents.flush();
  const send = async (id: string, sessionId: string) => {
    await f.agents.handle(f.client, browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: id,
      prompt: [{ type: "text", text: id }] }) as BridgeMessage);
  };
  await send("discard", f.executionId);
  await expect.poll(() => f.drivers[0].prompts.length).toBe(2);
  await f.chats.handle("turns.reset", { chatId: "chat", turnId: "discard", mode: "transcriptOnly" });
  await f.agents.handle(f.client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  const id = f.frames.filter(frame => frame.type === "AGENT_SESSION_CREATED").at(-1)!.session.sessionId;
  await send("refused", id);
  await expect.poll(() => f.drivers[1]?.prompts.length).toBe(1);
  if (kind === "rejection") f.drivers[1].fail();
  else f.drivers[1].complete({ stopReason: "refusal" });
  await expect.poll(() => !!f.store.running("chat")).toBe(false);
  await f.agents.flush();
  await send("retry", id);
  await expect.poll(() => f.drivers[1]?.prompts.length).toBe(2);
  expect(JSON.stringify(f.drivers[1].prompts[1])).toContain("<user>first</user>");
  expect(JSON.stringify(f.drivers[1].prompts[1])).not.toContain("refused");
  expect(JSON.stringify(f.drivers[1].prompts[1])).not.toContain("discard");
});

it("reports the worker decision when the HTTP receipt arrives before the edit", async () => {
  const f = await setup();
  const params = { chatId: "chat", turnId: "first", lastMsgId: "first" };
  const { replacementId } = await f.chats.handle("turns.reset", { ...params, mode: "prepareEdit" }) as { replacementId: string };
  const result = f.chats.handle("turns.reset", { ...params, mode: "editResult", replacementId });
  f.agents.acceptEdit = item => f.chats.acceptEdit(item);
  await f.agents.receiveOutbox(delivery(f.scope.workspace.id, replacementId));
  expect(await result).toMatchObject({ replacementId, resetId: expect.stringMatching(/^reset-/) });
});

it.each([true, false])("dispatches an accepted edit once with a saved turn = %s", async saved => {
  const f = await setup();
  f.drivers[0].complete();
  await expect.poll(() => !!f.store.running("chat")).toBe(false);
  // running() clears before the terminal Git capture writes its turn back.
  await f.agents.flush();
  if (!saved) await f.store.update("chat", draft => { draft.turns = []; });
  expect(!!f.store.turnRecord("chat", "first")).toBe(saved);
  const check = vi.fn(async () => "0"), commit = vi.fn(async () => "1");
  f.agents.setOutboxDispatch(async () => true, check, commit);
  f.agents.acceptEdit = item => f.chats.acceptEdit(item);
  const request = { chatId: "chat", turnId: "first", lastMsgId: "first" };
  const { replacementId } = await f.chats.handle("turns.reset", { ...request, mode: "prepareEdit" }) as { replacementId: string };
  const incoming = f.agents.receiveOutbox(delivery(f.scope.workspace.id, replacementId));
  await Promise.resolve();
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first"]);
  const decision = f.chats.handle("turns.reset", { ...request, mode: "editResult", replacementId });
  const entry = await incoming;
  await f.store.acknowledgeOutbox("chat", entry.requestId, "inboxed");
  f.agents.resumeOutbox("chat");
  await expect.poll(() => f.drivers[1]?.prompts.length).toBe(1);
  expect(f.store.history("chat").map(row => row.msgId)).toEqual([replacementId]);
  expect(check).toHaveBeenCalledWith("chat", "0", false, "2");
  const { resetId } = await decision as { resetId: string };
  if (saved) {
    expect(await f.chats.handle("turns.undoReset", { resetId, sequence: "2" })).toMatchObject({ transcriptRestored: true });
    expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first"]);
  } else expect(resetId).toBe("");
  expect(commit).not.toHaveBeenCalled();
});

it("rejects a prepared edit if a second window sent meanwhile", async () => {
  const f = await setup();
  const { replacementId } = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "prepareEdit", lastMsgId: "first" }) as { replacementId: string };
  await f.store.update("chat", draft => recordUser(draft, { requestId: "next", userMessageId: "next", prompt: [{ type: "text", text: "newer" }], startedAt: 1 }));
  f.agents.acceptEdit = item => f.chats.acceptEdit(item);
  const decision = expect(f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "editResult", replacementId }))
    .rejects.toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
  await expect(f.agents.receiveOutbox(delivery(f.scope.workspace.id, replacementId))).rejects.toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
  await decision;
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first", "next"]);
  expect(f.drivers[0].disposed).toBe(false);
});

it("keeps waiting prompts across an edit and Undo and cuts only on delivery", async () => {
  const f = await setup();
  await f.store.enqueue("chat", { requestId: "waiting", userMessageId: "waiting", prompt: [{ type: "text", text: "later" }], startedAt: 1 });
  const edit = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "prepareEdit", lastMsgId: "first" }) as { replacementId: string };
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first"]);
  expect(f.drivers[0].disposed).toBe(false);
  f.agents.acceptEdit = item => f.chats.acceptEdit(item);
  const decision = f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "editResult", replacementId: edit.replacementId });
  const entry = await f.agents.receiveOutbox(delivery(f.scope.workspace.id, edit.replacementId));
  expect(entry.userMessageId).toBe(edit.replacementId);
  expect(f.store.history("chat").map(row => row.msgId)).toEqual([edit.replacementId]);
  const { resetId } = await decision as { resetId: string };
  expect(await f.chats.handle("turns.undoReset", { resetId, sequence: "2" })).toMatchObject({ transcriptRestored: true });
  expect(f.store.receipt("chat", "waiting")?.state).toBe("queued");
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first"]);
});

it.each(["messages.truncateFrom", "turns.reset"])("checks accepted sends before retiring the turn for %s", async op => {
  const f = await setup();
  const stops: unknown[] = [];
  new PromptInbox(f.store, f.agents, async (_op, body) => {
    stops.push(body);
    return { chatId: "chat", epoch: "0", historyChanged: true };
  });
  const result = await f.chats.handle(op, { chatId: "chat", fromMsgId: "first", turnId: "first", mode: "transcriptOnly",
    expectedHistory: { revision: 0, lastMsgId: "first" } }).catch(error => error);
  expect(f.drivers[0].disposed).toBe(false);
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first"]);
  expect(stops).toEqual([{ chatId: "chat", throughEpoch: "0", expectedSequence: "0", checkOnly: true }]);
  expect(result).toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
});

it("undoes a resubmission before delivery with a conditional Stop for its receipt", async () => {
  const f = await setup(), stops: unknown[] = [];
  const { resetId } = await f.chats.handle("turns.reset", {
    chatId: "chat", turnId: "first", mode: "transcriptOnly", edit: true,
  }) as { resetId: string };
  expect(f.drivers[0].disposed).toBe(true);
  new PromptInbox(f.store, f.agents, async (_op, body) => {
    stops.push(body);
    return { chatId: "chat", epoch: stops.length === 1 ? "0" : "1" };
  });
  await expect(f.chats.handle("turns.undoReset", { resetId, sequence: "2" })).resolves.toMatchObject({ transcriptRestored: true });
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(["first"]);
  expect(stops).toEqual([{ chatId: "chat", throughEpoch: "0", expectedSequence: "2", checkOnly: true },
    { chatId: "chat", throughEpoch: "0", expectedSequence: "2" }]);
});

it("passes the last observed sequence to Stop and lets a later delivery survive a guarded cut", async () => {
  const f = await setup(), hold = gate(), entered = gate();
  const stops: unknown[] = [];
  new PromptInbox(f.store, f.agents, async (_op, body) => {
    stops.push(body);
    if (stops.length === 1) return { chatId: "chat", epoch: "0" };
    entered.release();
    await hold.promise;
    return { chatId: "chat", epoch: "1" };
  });
  const params = { chatId: "chat", fromMsgId: "first", expectedHistory: { revision: 0, lastMsgId: "first", sequence: "1" } };
  const cut = f.chats.handle("messages.truncateFrom", params);
  await entered.promise;
  const later = f.agents.receiveOutbox(delivery(f.scope.workspace.id, "next"));
  try {
    expect(f.drivers[0].disposed).toBe(false);
    expect(stops[0]).toEqual({ chatId: "chat", throughEpoch: "0", expectedSequence: "1", checkOnly: true });
  } finally { hold.release(); }
  await expect(cut).resolves.toEqual({ removed: 1 });
  await expect(later).resolves.toMatchObject({ state: "queued" });
  await expect(f.chats.handle("messages.truncateFrom", params)).resolves.toEqual({ removed: 0 });
  expect(stops).toHaveLength(2);
  expect(stops[1]).toEqual({ chatId: "chat", throughEpoch: "0", expectedSequence: "1" });
});

it.each(["messages.truncateFrom", "turns.reset"])("allows %s after tool and answer rows arrive during a running turn", async op => {
  const f = await setup(), driver = f.drivers[0];
  const dispose = vi.spyOn(driver, "dispose");
  const window = await f.chats.handle("messages.window", { chatId: "chat" }, { cutRevision: true }) as {
    messages: { msgId: string }[]; historyState: { revision: number }; userRevision: number };
  const expectedHistory = { revision: window.historyState.revision, userRevision: window.userRevision, lastMsgId: window.messages.at(-1)!.msgId };
  driver.emit({ sessionUpdate: "tool_call", toolCallId: "read", title: "Read", kind: "read", status: "completed" });
  driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "New answer" } });
  await f.agents.flush();
  expect(f.store.history("chat").map(row => row.kind)).toEqual(["text", "tool", "text"]);
  expect(f.store.running("chat")).toBe(true);
  const result = await f.chats.handle(op, { chatId: "chat", fromMsgId: "first", turnId: "first", mode: "transcriptOnly", expectedHistory });
  expect(result).toMatchObject(op === "turns.reset" ? { truncated: 3 } : { removed: 3 });
  expect(f.store.history("chat")).toEqual([]);
  expect(f.store.running("chat")).toBeFalsy();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it.each(["messages.truncateFrom", "turns.reset"])("keeps answering when a person joins the turn while %s waits for Stop", async op => {
  const f = await setup(), hold = gate(), entered = gate();
  const stop = vi.fn(async () => {
    entered.release();
    await hold.promise;
    return { chatId: "chat", epoch: "0" };
  });
  new PromptInbox(f.store, f.agents, stop);
  const attempt = f.chats.handle(op, { chatId: "chat", fromMsgId: "first", turnId: "first", mode: "transcriptOnly",
    expectedHistory: { revision: 0, lastMsgId: "first" } });
  await entered.promise;
  const chunk = (text: string) => f.drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "answer",
    content: { type: "text", text } });
  try {
    await f.store.update("chat", draft => recordUser(draft, { requestId: "another", userMessageId: "steer",
      prompt: [{ type: "text", text: "Please also check this" }], startedAt: Date.now() }, "first"));
    chunk("New row");
    await expect.poll(() => f.store.history("chat").length).toBe(3);
  } finally { hold.release(); }
  await expect(attempt).rejects.toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
  expect(f.drivers[0].disposed).toBe(false);
  expect(f.store.running("chat")).toBe(true);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(f.store.history("chat")[1].msgId).toBe("steer");
  chunk(" still running");
  await expect.poll(() => f.store.history("chat").at(-1)?.payload).toContain("New row still running");
});

it("leaves the answer running when the reset target is a row without a turn", async () => {
  const f = await setup();
  f.drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "Still here" } });
  await expect.poll(() => f.store.history("chat").length).toBe(2);
  const turnId = f.store.history("chat").at(-1)!.msgId;
  await expect(f.chats.handle("turns.reset", { chatId: "chat", turnId, mode: "transcriptOnly",
    expectedHistory: { revision: 0, lastMsgId: turnId } })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  expect(f.drivers[0].disposed).toBe(false);
  expect(f.store.running("chat")).toBe(true);
});

it("keeps output received while the final Stop refuses a newer send", async () => {
  const f = await setup(), entered = gate(), hold = gate();
  new PromptInbox(f.store, f.agents, async (_op, body) => {
    if ((body as { checkOnly?: boolean }).checkOnly) return { chatId: "chat", epoch: "0" };
    entered.release();
    await hold.promise;
    return { chatId: "chat", epoch: "0", historyChanged: true };
  });
  const attempt = f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first",
    expectedHistory: { revision: 0, lastMsgId: "first" } });
  await entered.promise;
  f.drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "late", content: { type: "text", text: "Kept" } });
  hold.release();
  await expect(attempt).rejects.toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
  await f.agents.flush();
  expect(f.store.history("chat").at(-1)?.payload).toContain("Kept");
  expect(f.drivers[0].disposed).toBe(false);
});

it("returns the saved reset to a duplicate already waiting for Stop", async () => {
  const f = await setup(), hold = gate(), entered = gate();
  const stop = vi.fn(async () => { entered.release(); await hold.promise; return "1"; });
  f.agents.setOutboxDispatch(async () => true, stop);
  const reset = () => f.chats.handle("turns.reset", { chatId: "chat", turnId: "first", mode: "transcriptOnly",
    expectedHistory: { revision: 0, lastMsgId: "first" } });
  const first = reset();
  await entered.promise;
  const second = reset();
  hold.release();
  const [saved, replay] = await Promise.all([first, second]);
  expect(saved).toMatchObject({ resetId: expect.any(String), truncated: 1 });
  expect(replay).toEqual({ ...(saved as object), truncated: 0 });
  expect(stop).toHaveBeenCalledTimes(1);
});

it("keeps an unseen local queued send and its running predecessor", async () => {
  const f = await setup();
  await f.store.enqueue("chat", { requestId: "next", userMessageId: "next", prompt: [{ type: "text", text: "Next" }], startedAt: 4 });
  const result = await f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first",
    expectedHistory: { revision: 0, lastMsgId: "first" } }).catch(error => error);
  expect(f.store.receipt("chat", "next")?.state).toBe("queued");
  expect(f.drivers[0].disposed).toBe(false);
  expect(result).toMatchObject({ code: "CHAT_HISTORY_CHANGED" });
});

it("retires native execution before a held HTTP Stop and cuts only after its final receipt", async () => {
  const f = await setup(), hold = gate(), entered = gate();
  f.agents.setOutboxDispatch(async () => true, async () => { entered.release(); await hold.promise; return "1"; });
  const reset = f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first" });
  try {
    await entered.promise;
    expect(f.drivers[0].disposed).toBe(true);
    expect(f.store.history("chat").length).toBeGreaterThan(0);
  } finally { hold.release(); await reset; }
  f.drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "stale", content: { type: "text", text: "late" } });
  await f.agents.flush();
  expect(f.store.history("chat")).toEqual([]);
  expect(f.store.metadata("chat")?.nativeSessionId).toBeUndefined();
});

it("holds a newer HTTP successor outside the cut and dispatches it with fresh native context", async () => {
  const f = await setup(), hold = gate(), entered = gate();
  f.agents.setOutboxDispatch(async () => true, async () => { entered.release(); await hold.promise; return "1"; });
  const reset = f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first" });
  await entered.promise;
  let received = false;
  const successor = f.agents.receiveOutbox(delivery(f.scope.workspace.id, "next")).then(value => { received = true; return value; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(received).toBe(false);
    expect(f.drivers).toHaveLength(1);
  } finally { hold.release(); await reset; }
  const entry = await successor;
  await f.store.acknowledgeOutbox("chat", entry.requestId, "inboxed"); f.agents.resumeOutbox("chat");
  await expect.poll(() => f.drivers[1]?.prompts.length).toBe(1);
  expect(f.drivers[1].opened?.nativeSessionId).toBeUndefined();
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(["next"]);
});

it("fails a cut closed when its HTTP Stop cannot be acknowledged", async () => {
  const f = await setup(), original = f.store.history("chat");
  f.agents.setOutboxDispatch(async () => true, async () => { throw new Error("Unavailable"); });
  await expect(f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first" })).rejects.toThrow("Unavailable");
  expect(f.store.history("chat").map(row => row.msgId)).toEqual(original.map(row => row.msgId));
  expect(f.drivers[0].disposed).toBe(true);
});

it.each<[string, boolean, (f: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]>([
  ["a person's Stop", true, f => f.agents.handle(f.client, browserFrame("AGENT_CANCEL", { agentId: "codex", chatId: "chat", sessionId: f.executionId }) as BridgeMessage)],
  ["a person's Stop while the chat closes", true, f => f.agents.handle(f.client, browserFrame("AGENT_CLOSE_SESSION", { agentId: "codex", sessionId: f.executionId, userStop: true }) as BridgeMessage)],
  ["a cut", false, f => f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first" })],
  ["a stop of its own", false, f => f.agents.closeChat("chat")],
])("tells the control plane whether a person stopped the chat: %s", async (_, byPerson, act) => {
  const f = await setup(), stop = vi.fn(async (_chatId: string, _throughEpoch: string, _byPerson: boolean) => "1");
  f.agents.setOutboxDispatch(async () => true, stop);
  await act(f);
  expect(stop.mock.calls).toEqual([["chat", "0", byPerson]]);
});

it("cancels an old delivery whose inbox acknowledgement arrives after the cut", async () => {
  const f = await setup(), hold = gate(), entered = gate();
  f.agents.setOutboxDispatch(async () => true, async () => "1");
  const old = await f.agents.receiveOutbox(delivery(f.scope.workspace.id, "old-queued", "0"));
  const acknowledge = f.store.acknowledgeOutbox.bind(f.store);
  vi.spyOn(f.store, "acknowledgeOutbox").mockImplementation(async (...args) => { entered.release(); await hold.promise; await acknowledge(...args); });
  const ack = f.store.acknowledgeOutbox("chat", old.requestId, "inboxed").then(() => f.agents.resumeOutbox("chat"));
  await entered.promise;
  try { await f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first" }); }
  finally { hold.release(); await ack; }
  await f.agents.flush();
  expect(f.store.receipt("chat", old.requestId)?.state).toBe("cancelled");
  expect(f.store.history("chat")).toEqual([]);
  expect(f.drivers).toHaveLength(1);
});

it.each(["clearing", "closing"] as const)("opens no new session when %s a chat ends its question while a message waits", async kind => {
  const f = await setup("claude", true);
  f.agents.setOutboxDispatch(async () => true, kind === "clearing" ? async () => "2" : undefined);
  const asked = f.drivers[0].opened!.onPermission!({ sessionId: f.executionId, nativeRequestId: "card", toolCall: { toolCallId: "card", title: "Run", kind: "execute", status: "pending" },
    options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] });
  await expect.poll(() => f.frames.some(frame => frame.type === "AGENT_PERMISSION_REQUEST")).toBe(true);
  const waiting = delivery(f.scope.workspace.id, "waiting");
  const entry = await f.agents.receiveOutbox({ ...waiting, payload: { ...waiting.payload, agentId: "claude", mode: "steer" } });
  await f.store.acknowledgeOutbox("chat", entry.requestId, "inboxed"); f.agents.resumeOutbox("chat");
  if (kind === "clearing") await f.chats.handle("messages.truncateFrom", { chatId: "chat", fromMsgId: "first" });
  else await f.agents.closeChat("chat");
  await expect(asked).resolves.toMatchObject({ outcome: { outcome: "cancelled" } });
  await new Promise(resolve => setTimeout(resolve, 100)); await f.agents.flush();
  expect(f.drivers).toHaveLength(1); expect(f.drivers[0].steers).toHaveLength(0);
  expect(f.store.metadata("chat")).toBeDefined(); expect(f.store.metadata("chat")!.executionId).toBeUndefined();
});

it("keeps native continuation usable after a files-only mutation", async () => {
  const f = await setup();
  f.agents.setOutboxDispatch(async () => true, async () => "1");
  const native = f.store.metadata("chat")!.nativeSessionId;
  expect(native).toBeTruthy();
  await f.agents.mutateChat("chat", false, async () => {});
  expect(f.store.metadata("chat")).toMatchObject({ executionId: f.executionId, nativeSessionId: native });
  const entry = await f.agents.receiveOutbox(delivery(f.scope.workspace.id, "next"));
  await f.store.acknowledgeOutbox("chat", entry.requestId, "inboxed"); f.agents.resumeOutbox("chat");
  await expect.poll(() => f.drivers[1]?.prompts.length).toBe(1);
  expect(f.drivers[1].opened?.nativeSessionId).toBe(native);
});

it("serializes consecutive mutations and drains them before shutdown completes", async () => {
  const f = await setup(), first = gate(), entered = gate(), order: string[] = [];
  const a = f.agents.mutateChat("chat", true, async () => { order.push("first"); entered.release(); await first.promise; order.push("saved"); });
  await entered.promise;
  const b = f.agents.mutateChat("chat", true, async () => { order.push("second"); });
  const result = b.then(() => undefined, error => error);
  let stopped = false;
  const stop = f.agents.dispose().then(() => { stopped = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(stopped).toBe(false); expect(order).toEqual(["first"]);
  first.release(); await Promise.all([a, stop]);
  expect(await result).toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
  expect(order).toEqual(["first", "saved"]);
  expect(stopped).toBe(true);
});

it.each(["bridge", "HTTP"] as const)("does not reopen a queued native session after a newer %s Stop during reset", async mode => {
  const f = await setup(), action = gate(), entered = gate();
  const reset = f.agents.mutateChat("chat", false, async () => { entered.release(); await action.promise; });
  await entered.promise;
  const message = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage;
  const waiting = vi.spyOn(f.agents as unknown as { afterMutation(chatId: string): Promise<void> }, "afterMutation");
  const opening = f.agents.handle(f.client, message);
  expect(waiting.mock.calls.some(([chatId]) => chatId === "chat")).toBe(true);
  try {
    if (mode === "HTTP") await f.agents.stopOutbox("chat", "1");
    else await f.agents.handle(f.client, browserFrame("AGENT_CLOSE_SESSION", { agentId: "codex", chatId: "chat", userStop: true }) as BridgeMessage);
  } finally { action.release(); await Promise.all([reset, opening]); }
  expect(f.frames.find(frame => "requestId" in frame && frame.requestId === message.id)?.type).toBe("AGENT_ERROR");
  expect(f.drivers).toHaveLength(1);
  await f.agents.handle(f.client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  expect(f.drivers).toHaveLength(2);
});

it.each(["inbox", "worker"] as const)("cancels admission behind a held mutation when the %s stops", async boundary => {
  const f = await setup(), held = gate(), entered = gate(), controller = new AbortController();
  const mutation = f.agents.mutateChat("chat", false, async () => { entered.release(); await held.promise; });
  await entered.promise;
  let outcome: unknown, stopped = false;
  const pending = f.agents.receiveOutbox(delivery(f.scope.workspace.id, "waiting"), controller.signal)
    .then(value => { outcome = value; }, error => { outcome = error; });
  const shutdown = boundary === "worker" ? f.agents.dispose().then(() => { stopped = true; }) : undefined;
  if (boundary === "inbox") controller.abort();
  try {
    await expect.poll(() => outcome).toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
    expect(stopped).toBe(false);
    expect(f.store.receipt("chat", "waiting")).toBeUndefined();
  } finally { held.release(); await Promise.allSettled([mutation, pending, shutdown]); }
  expect(f.store.receipt("chat", "waiting")).toBeUndefined();
  if (boundary === "inbox") {
    const next = await f.agents.receiveOutbox(delivery(f.scope.workspace.id, "fresh"));
    expect(next.userMessageId).toBe("fresh");
  } else expect(stopped).toBe(true);
});
