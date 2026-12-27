import { afterEach, expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents } from "../agents";
import { SessionStore } from "../sessions/session-store";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { browserFrame, config, FakeDriver } from "./worker-fixtures";

class CompactingDriver extends FakeDriver {
  compactions = 0;
  private finish?: () => void;
  async compact(): Promise<{ settled: Promise<void> }> {
    this.compactions++;
    return { settled: new Promise<void>(resolve => { this.finish = resolve; }) };
  }
  settleCompaction(): void { this.finish?.(); this.finish = undefined; }
  override async interrupt(): Promise<void> { await super.interrupt(); this.settleCompaction(); }
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const task of cleanup.splice(0)) await task(); });

async function setup(options: { acting?: boolean; prompt?: boolean; compacts?: boolean } = {}) {
  const f = await repositoryFixture(), store = await SessionStore.open(f.state, f.scope.key), drivers: CompactingDriver[] = [];
  const broadcast: BridgeMessage[] = [], replies: BridgeMessage[] = [];
  const client = { id: "app", send: async (frame: BridgeMessage) => { replies.push(frame); } };
  const agents = new Agents(store, f.scope, { codex: () => { const driver = options.compacts === false ? new FakeDriver() as CompactingDriver : new CompactingDriver(); drivers.push(driver); return driver; } },
    { ...config, workspace: f.scope.workspace, ...(options.acting ? { actingUser: 1 as const } : {}) },
    async frame => { broadcast.push(frame); }, () => {});
  cleanup.push(async () => { await agents.dispose(); await store.flush(); });
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  const opened = replies.find(frame => frame.type === "AGENT_SESSION_CREATED");
  if (opened?.type !== "AGENT_SESSION_CREATED") throw new Error("Missing session");
  const executionId = opened.session.sessionId;
  const route = { agentId: "codex", sessionId: executionId, executionId };
  const prompt = async (id: string) => agents.handle(client, browserFrame("AGENT_PROMPT", { ...route, userMessageId: id, prompt: [{ type: "text", text: id }] }) as BridgeMessage);
  if (options.prompt !== false) {
    await prompt("first");
    await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
    drivers[0].complete();
    await expect.poll(() => replies.some(frame => frame.type === "AGENT_PROMPT_COMPLETE")).toBe(true);
    await agents.flush();
  }
  const compact = () => agents.handle(client, browserFrame("AGENT_COMPACT", route) as BridgeMessage);
  const errors = () => replies.flatMap(frame => frame.type === "AGENT_ERROR" ? [frame.message] : []);
  return { agents, store, drivers, broadcast, replies, client, route, prompt, compact, errors };
}

it.each([{ acting: true, expected: false }, { compacts: false, expected: false }, { expected: true }])(
  "advertises compact only to an opted-in idle session with an available driver (%j)", async options => {
    const f = await setup({ ...options, prompt: !options.acting });
    const load = async (opted: boolean) => {
      const request = browserFrame("AGENT_LOAD_SESSION", { ...f.route, chatId: "chat" });
      await f.agents.handle({ ...f.client, contextCompact: opted }, request as BridgeMessage);
      return f.replies.find(frame => "requestId" in frame && frame.requestId === request.id);
    };
    expect(await load(false)).not.toHaveProperty("canCompact");
    expect(await load(true)).toMatchObject({ type: "AGENT_SESSION_LOADED", canCompact: options.expected });
    if (options.expected) {
      await f.compact();
      expect(await load(true)).toMatchObject({ canCompact: false });
      f.drivers[0].settleCompaction();
    }
  });

it("does not offer compaction before the first message", async () => {
  const f = await setup({ prompt: false });
  const request = browserFrame("AGENT_LOAD_SESSION", { ...f.route, chatId: "chat" });
  await f.agents.handle({ ...f.client, contextCompact: true }, request as BridgeMessage);
  expect(f.replies.at(-1)).toMatchObject({ type: "AGENT_SESSION_LOADED", canCompact: false });
});

it("compacts a cloud chat between turns, keeps the machine awake and shows the row on every device", async () => {
  const f = await setup();
  expect(f.agents.busy).toBe(false);
  await f.compact();
  expect(f.errors()).toEqual([]);
  expect(f.drivers[0].compactions).toBe(1);
  expect(f.agents.busy).toBe(true);
  f.drivers[0].emit({ sessionUpdate: "tool_call", toolCallId: "compact-1", title: "Context compacted", kind: "compaction", status: "completed", rawInput: { trigger: "manual" } });
  await f.agents.flush();
  // The relay broadcast reaches every attached device, and the history keeps the row.
  expect(f.broadcast.some(frame => frame.type === "AGENT_SESSION_UPDATE" && frame.notification.update.sessionUpdate === "tool_call" &&
    frame.notification.update.toolCallId === "compact-1")).toBe(true);
  expect(JSON.stringify(f.store.history("chat"))).toContain("Context compacted");
  f.drivers[0].settleCompaction();
  await expect.poll(() => f.agents.busy).toBe(false);
});

it("holds a prompt sent during compaction until the compaction settles", async () => {
  const f = await setup();
  await f.compact();
  await f.prompt("second");
  await new Promise(resolve => setImmediate(resolve));
  expect(f.drivers[0].prompts).toHaveLength(1);
  f.drivers[0].settleCompaction();
  await expect.poll(() => f.drivers[0].prompts.length).toBe(2);
});

it("lets Stop end a running compaction", async () => {
  const f = await setup();
  await f.compact();
  await f.agents.handle(f.client, browserFrame("AGENT_CANCEL", f.route) as BridgeMessage);
  expect(f.drivers[0].interrupts).toBeGreaterThan(0);
  await expect.poll(() => f.agents.busy).toBe(false);
});

it("refuses compaction during a turn and before the chat has history", async () => {
  const empty = await setup({ prompt: false });
  await empty.compact();
  expect(empty.errors()).toEqual(["There is nothing to compact yet."]);
  const f = await setup();
  await f.prompt("running");
  await expect.poll(() => f.drivers[0].prompts.length).toBe(2);
  await f.compact();
  expect(f.errors()).toEqual(["Wait for this conversation to finish before compacting."]);
  expect(f.drivers[0].compactions).toBe(0);
});

it("refuses compaction in a shared workspace, where no driver exists between turns", async () => {
  const f = await setup({ acting: true, prompt: false });
  await f.compact();
  expect(f.errors()).toEqual(["Compact now is not available in shared cloud workspaces yet."]);
});

it("refuses compaction for an agent whose cloud driver has none", async () => {
  const f = await setup({ compacts: false });
  await f.compact();
  expect(f.errors()).toEqual(["This agent cannot compact its context in cloud workspaces."]);
  expect(f.agents.busy).toBe(false);
});
