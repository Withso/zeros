import { afterEach, beforeEach, expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents, idleCodexDriver } from "../agents";
import { SessionStore } from "../sessions/session-store";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { browserFrame, config, FakeDriver } from "./worker-fixtures";

const cleanup: (() => Promise<void>)[] = [];
const defaults = { ...idleCodexDriver };
beforeEach(() => { idleCodexDriver.closeAfterMs = 150; idleCodexDriver.sweepMs = 25; });
afterEach(async () => { Object.assign(idleCodexDriver, defaults); for (const task of cleanup.splice(0)) await task(); });

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function setup(options: { acting?: boolean } = {}) {
  const f = await repositoryFixture(), store = await SessionStore.open(f.state, f.scope.key), drivers: FakeDriver[] = [];
  const replies: BridgeMessage[] = [];
  const client = { id: "app", send: async (frame: BridgeMessage) => { replies.push(frame); } };
  const workerConfig = { ...config, workspace: f.scope.workspace, ...(options.acting ? { actingUser: 1 as const } : {}) };
  const agents = new Agents(store, f.scope, { codex: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } },
    workerConfig, async () => {}, () => {});
  cleanup.push(async () => { await agents.dispose(); await store.flush(); });
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  const created = replies.find(frame => frame.type === "AGENT_SESSION_CREATED");
  if (created?.type !== "AGENT_SESSION_CREATED") throw new Error("Missing session");
  const route = { agentId: "codex", sessionId: created.session.sessionId, executionId: created.session.sessionId };
  const prompt = (id: string) => agents.handle(client, browserFrame("AGENT_PROMPT", { ...route, userMessageId: id, prompt: [{ type: "text", text: id }] }) as BridgeMessage);
  const completed = () => replies.filter(frame => frame.type === "AGENT_PROMPT_COMPLETE").length;
  const errors = () => replies.flatMap(frame => frame.type === "AGENT_ERROR" || frame.type === "AGENT_PROMPT_FAILED" ? [frame.type] : []);
  return { agents, drivers, client, route, prompt, completed, errors, workerConfig };
}

// An idle Codex app-server refreshes its model list through the proxy by itself, so a login that needs reconnecting
// answered every refresh 401 for as long as the worker lived (Run 13, R13-11).
it("closes an idle Codex app-server, and the next turn reopens it with the current login", async () => {
  const f = await setup();
  expect(f.drivers).toHaveLength(1);
  await expect.poll(() => f.drivers[0].disposed).toBe(true);

  // The person reconnects Codex: a new login revision and proxy token reach the worker without a restart.
  f.agents.configure({ ...f.workerConfig, loginRevision: "1", agents: { codex: { ...config.agents.codex!, token: "reconnected-proxy-token" } } });
  await f.prompt("after-idle");
  await expect.poll(() => f.drivers[1]?.prompts.length).toBe(1);
  expect(f.drivers[1].opened?.proxy?.token).toBe("reconnected-proxy-token");
  f.drivers[1].complete();
  await expect.poll(() => f.completed()).toBe(1);
  expect(f.errors()).toEqual([]);
});

it("keeps a Codex app-server open while its turn runs, then closes it once idle", async () => {
  idleCodexDriver.closeAfterMs = 400;
  const f = await setup();
  await f.prompt("long");
  await expect.poll(() => f.drivers[0].prompts.length).toBe(1);
  await pause(idleCodexDriver.closeAfterMs * 2.5);
  expect(f.drivers[0].disposed).toBe(false);
  f.drivers[0].complete();
  await expect.poll(() => f.completed()).toBe(1);
  // Measured from the turn's end, not from the open.
  expect(f.drivers[0].disposed).toBe(false);
  await expect.poll(() => f.drivers[0].disposed).toBe(true);
  expect(f.drivers).toHaveLength(1);
});

it("reopens a closed idle app-server for a settings change that needs one", async () => {
  const f = await setup();
  await expect.poll(() => f.drivers[0].disposed).toBe(true);
  await f.agents.handle(f.client, browserFrame("AGENT_SET_MODEL", { ...f.route, model: "gpt-next" }) as BridgeMessage);
  expect(f.errors()).toEqual([]);
  expect(f.drivers[1]?.model).toBe("gpt-next");
  // Selections sent while no app-server runs apply at the next open.
  await expect.poll(() => f.drivers[1].disposed).toBe(true);
  await f.agents.handle(f.client, browserFrame("AGENT_UPDATE_CONFIG", { ...f.route, env: { OPENAI_MODEL: "gpt-later", ZEROS_THINKING_EFFORT: "high" } }) as BridgeMessage);
  expect(f.errors()).toEqual([]);
  await f.prompt("next");
  await expect.poll(() => f.drivers[2]?.prompts.length).toBe(1);
  expect(f.drivers[2].opened).toMatchObject({ model: "gpt-later", effort: "high" });
});

// A send that arrives while an idle app-server is closing must not resume the same native thread on a second
// app-server before the first has exited (Codex holds the thread and its home until then).
it("opens the next app-server only after the idle one has exited", async () => {
  const timeline: string[] = [];
  class SlowClose extends FakeDriver {
    constructor(readonly n: number) { super(); }
    override async open(input: Parameters<FakeDriver["open"]>[0]) { timeline.push(`open ${this.n}`); return super.open(input); }
    override async dispose() {
      if (this.disposed) return;
      timeline.push(`dispose-start ${this.n}`); await pause(300); timeline.push(`dispose-end ${this.n}`); return super.dispose();
    }
  }
  const f = await repositoryFixture(), store = await SessionStore.open(f.state, f.scope.key), drivers: SlowClose[] = [];
  const replies: BridgeMessage[] = [];
  const client = { id: "app", send: async (frame: BridgeMessage) => { replies.push(frame); } };
  const agents = new Agents(store, f.scope, { codex: () => { const driver = new SlowClose(drivers.length); drivers.push(driver); return driver; } },
    { ...config, workspace: f.scope.workspace }, async () => {}, () => {});
  cleanup.push(async () => { await agents.dispose(); await store.flush(); });
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  const created = replies.find(frame => frame.type === "AGENT_SESSION_CREATED");
  if (created?.type !== "AGENT_SESSION_CREATED") throw new Error("Missing session");
  const route = { agentId: "codex", sessionId: created.session.sessionId, executionId: created.session.sessionId };
  await expect.poll(() => timeline).toContain("dispose-start 0");
  await agents.handle(client, browserFrame("AGENT_PROMPT", { ...route, userMessageId: "during-close", prompt: [{ type: "text", text: "x" }] }) as BridgeMessage);
  await expect.poll(() => drivers[1]?.prompts.length).toBe(1);
  expect(timeline.slice(0, 4)).toEqual(["open 0", "dispose-start 0", "dispose-end 0", "open 1"]);
  drivers[1]!.complete();
  await expect.poll(() => replies.filter(frame => frame.type === "AGENT_PROMPT_COMPLETE").length).toBe(1);
});

