import { afterEach, expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents } from "../agents";
import { SessionStore } from "../sessions/session-store";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { browserFrame, config, FakeDriver } from "./worker-fixtures";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const task of cleanup.splice(0)) await task(); });

async function open(instructions: () => Promise<string | undefined>, brief?: string) {
  const f = await repositoryFixture(), store = await SessionStore.open(f.state, f.scope.key), drivers: FakeDriver[] = [];
  const client = { id: "app", send: async () => {} };
  const agents = new Agents(store, f.scope, { codex: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } },
    { ...config, workspace: f.scope.workspace }, client.send, () => {}, undefined, undefined, undefined,
    async () => ({ servers: {}, review: false, brief, cancel: () => {}, revoke: () => {}, dispose: async () => {} }));
  cleanup.push(async () => { await agents.dispose(); await store.flush(); });
  agents.instructions = instructions;
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  await expect.poll(() => drivers[0]?.opened).toBeDefined();
  return drivers[0]!.opened!;
}

it("opens each driver with the workspace's first-turn instructions", async () => {
  expect((await open(async () => "The target branch for this workspace is origin/dev.")).instructions)
    .toBe("The target branch for this workspace is origin/dev.");
});

it("adds what the tools say of themselves, also where the workspace's instructions cannot be read", async () => {
  expect((await open(async () => "The target branch is origin/dev.", "To give work on, call the tools.")).instructions).toBe("The target branch is origin/dev.\n\nTo give work on, call the tools.");
  expect((await open(async () => { throw new Error("unreadable settings"); }, "To give work on, call the tools.")).instructions).toBe("To give work on, call the tools.");
});

it("still opens the driver when the instructions cannot be read", async () => {
  const opened = await open(async () => { throw new Error("unreadable settings"); });
  expect(opened).not.toHaveProperty("instructions");
});
