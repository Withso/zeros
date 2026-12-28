import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents } from "../agents";
import { CodexEventMapper } from "../drivers/codex/event-mapper";
import { SessionStore } from "../sessions/session-store";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { FakeDriver, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const clean of cleanups.splice(0)) await clean();
});

async function setup() {
  const { scope, state, root } = await repositoryFixture();
  const store = await SessionStore.open(state, scope.key);
  const driver = new FakeDriver();
  const frames: BridgeMessage[] = [];
  const client = { id: "fixture", send: async (frame: BridgeMessage) => { frames.push(frame); } };
  const agents = new Agents(store, scope, { codex: () => driver }, { ...config, workspace: scope.workspace, agentInteractions: 1 }, client.send, () => {});
  cleanups.push(async () => { await agents.dispose(); await store.flush(); });
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: root, workspaceId: scope.workspace.id }) as BridgeMessage);
  const created = frames.find(frame => frame.type === "AGENT_SESSION_CREATED")!;
  const sessionId = created.session.sessionId;
  const target = { agentId: "codex", chatId: "chat", sessionId, executionId: sessionId };
  await agents.handle(client, browserFrame("AGENT_PROMPT", { ...target, userMessageId: "opening",
    prompt: [{ type: "text", text: "run" }] }) as BridgeMessage);
  await expect.poll(() => driver.prompts.length).toBe(1);
  const events = () => agents.flush();
  const mapper = new CodexEventMapper({ sessionId, emit: event => driver.emit(event.update) });
  mapper.startTurn();
  const start = (id: string) => mapper.handle("item/started", { item: { type: "commandExecution", id, command: "build" } });
  const delta = (itemId: string, delta: string) => mapper.handle("item/commandExecution/outputDelta", { itemId, delta });
  const end = (id: string) => mapper.handle("item/completed", { item: { type: "commandExecution", id, command: "build", status: "completed", exitCode: 0 } });
  const updates = () => frames.flatMap(frame => frame.type === "AGENT_SESSION_UPDATE" ? [frame.notification.update] : []);
  const output = () => updates().flatMap(update => update.sessionUpdate === "tool_call_update" && typeof update.rawOutput === "string" ? [update.rawOutput] : []);
  const stop = () => agents.handle(client, browserFrame("AGENT_CANCEL", target) as BridgeMessage);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  return { driver, frames, events, start, delta, end, updates, output, stop, store, agents, scope, state, sessionId };
}

it.each([
  { workload: "steady", commands: 1, chunk: 1 },
  { workload: "burst", commands: 1, chunk: 50 },
  { workload: "concurrent", commands: 3, chunk: 1 },
])("bounds live frames for $workload output and preserves the final result", async ({ commands, chunk }) => {
  const f = await setup();
  const ids = Array.from({ length: commands }, (_, i) => "command-" + i);
  ids.forEach(f.start);
  const lines = Array.from({ length: 400 }, (_, i) => String(i).padEnd(49, ".") + "\n");
  for (let i = 0; i < lines.length; i += chunk) {
    for (const id of ids) f.delta(id, lines.slice(i, i + chunk).join(""));
    await f.events();
    if (chunk === 1) await vi.advanceTimersByTimeAsync(10);
  }
  ids.forEach(f.end);
  await f.events();
  const frames = f.frames.filter(frame => frame.type === "AGENT_SESSION_UPDATE" && frame.notification.update.sessionUpdate === "tool_call_update");
  const bytes = frames.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify({ t: "frame", clientId: "*", frame })), 0);

  const results = f.updates().flatMap(update => update.sessionUpdate === "tool_call_update" && update.status === "completed" ? [update.rawOutput] : []);
  expect(results).toEqual(ids.map(() => expect.objectContaining({ output: lines.join("") })));
  expect(bytes).toBeLessThan(250_000 * commands);
  expect(frames.length).toBeLessThanOrEqual((chunk === 1 ? 20 : 3) * commands);
});

it("sends the first piece immediately and keeps separate short and long deadlines", async () => {
  const f = await setup();
  f.start("a"); f.start("b");
  f.delta("a", "a"); f.delta("b", "b");
  await f.events();
  expect(f.output()).toEqual(["a", "b"]);
  f.delta("a", "1"); f.delta("b", "2");
  await f.events();
  await vi.advanceTimersByTimeAsync(99);
  const long = "x".repeat(4000);
  f.delta("b", long);
  await f.events();
  expect(f.output()).toEqual(["a", "b"]);
  await vi.advanceTimersByTimeAsync(1);
  await f.events();
  expect(f.output()).toEqual(["a", "b", "a1"]);
  await vi.advanceTimersByTimeAsync(399);
  expect(f.output()).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(1);
  await f.events();
  expect(f.output().at(-1)).toBe("b2" + long);
});

it.each(["text", "error", "question", "permission", "command", "turn", "failure", "stop", "outbox", "shutdown"])(
  "delivers held output in order before %s and saves it without a terminal result", async boundary => {
    const f = await setup();
    f.start("a"); f.start("b");
    f.delta("a", "a"); f.delta("b", "b"); f.delta("a", "1"); f.delta("b", "2"); f.delta("a", "3");
    await f.events();
    expect(f.output()).toEqual(["a", "b"]);
    const saved = () => f.store.history("chat").filter(row => row.kind === "tool").map(row => JSON.parse(row.payload).rawOutput);
    expect(saved()).toContain("a13");
    const before = f.frames.length;
    const sessionId = f.sessionId;
    switch (boundary) {
      case "text": f.driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "done" } }); break;
      case "error": f.driver.emit({ sessionUpdate: "error_notice", noticeId: "failure", message: "Failed", severity: "error" }); break;
      case "question": void f.driver.opened!.onQuestion!({ sessionId, questionId: "ask", nativeRequestId: "q", source: "native_rpc",
        blocking: true, questions: [{ id: "q", prompt: "Choose", options: [{ id: "yes", label: "Yes" }], allowOther: true }] }); break;
      case "permission": void f.driver.opened!.onPermission!({ sessionId, nativeRequestId: "p",
        toolCall: { toolCallId: "approval", title: "Run", kind: "execute" }, options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }] }); break;
      case "command": f.end("a"); break;
      case "turn": f.driver.complete(); await f.agents["routes"].get(sessionId)?.pumping; break;
      case "failure": f.driver.fail(); await f.agents["routes"].get(sessionId)?.pumping; break;
      case "stop": await Promise.all([f.stop(), f.stop()]); break;
      case "outbox": await f.agents.stopOutbox("chat", null); break;
      case "shutdown": await f.agents.dispose(); break;
    }
    await f.events();
    expect(f.frames.slice(before, before + 2).map(frame =>
      frame.type === "AGENT_SESSION_UPDATE" && frame.notification.update.sessionUpdate === "tool_call_update"
        ? frame.notification.update.rawOutput : undefined)).toEqual(["b2", "a13"]);
    const following = f.frames.slice(before + 2);
    if (boundary === "question") expect(following.some(frame => frame.type === "AGENT_QUESTION_REQUEST")).toBe(true);
    if (boundary === "permission") expect(following.some(frame => frame.type === "AGENT_PERMISSION_REQUEST")).toBe(true);
    if (boundary === "stop") {
      expect(f.driver.interrupts).toBe(1);
      expect(following.filter(frame => frame.type === "WORKSPACE_RESPONSE")).toHaveLength(2);
    }
    if (boundary === "failure" || boundary === "error")
      expect(following.some(frame => frame.type === "AGENT_SESSION_UPDATE" && frame.notification.update.sessionUpdate === "error_notice")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.output()).toEqual(["a", "b", "b2", "a13"]);
    if (boundary === "shutdown" || boundary === "stop") {
      await f.store.flush();
      const reloaded = await SessionStore.open(f.state, f.scope.key);
      expect(reloaded.history("chat").filter(row => row.kind === "tool").map(row => JSON.parse(row.payload).rawOutput))
        .toEqual(expect.arrayContaining(["a13", "b2"]));
    }
  },
);

it("bounds pending commands, drains the oldest and cancels every timer at a rich update", async () => {
  const f = await setup();
  const ids = Array.from({ length: 33 }, (_, i) => "tool-" + i);
  ids.forEach(f.start);
  for (const id of ids) {
    f.delta(id, id);
    f.delta(id, "!");
  }
  await f.events();
  expect(f.output()).toHaveLength(34);
  expect(f.output().slice(-2)).toEqual(["tool-0!", "tool-32"]);
  f.driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "different", status: "in_progress", rawOutput: "progress", title: "Running" });
  await f.events();
  expect(f.output()).toEqual([...ids.slice(0, 32), "tool-0!", "tool-32", ...ids.slice(1).map(id => id + "!"), "progress"]);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.output()).toHaveLength(67);
});

it.each(["stop", "shutdown"])("groups the queued burst already received when %s starts", async boundary => {
  const f = await setup();
  f.start("a");
  for (let i = 0; i < 100; i++) f.delta("a", "x");
  if (boundary === "stop") await f.stop();
  else await f.agents.dispose();
  expect(f.output()).toEqual(["x", "x".repeat(100)]);
  await f.store.flush();
  const reloaded = await SessionStore.open(f.state, f.scope.key);
  expect(reloaded.history("chat").some(row => row.kind === "tool" && JSON.parse(row.payload).rawOutput === "x".repeat(100))).toBe(true);
});
