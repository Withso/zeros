// Quit asks first while Local agents work; the count names how many. Cloud
// turns keep running on their VM after the Mac app quits, so they never count.

import { beforeEach, expect, it } from "vitest";

import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { BLANK, countLocalAgentsWithActiveWork, useSessionsStore } from "../sessions-store";

const LOCAL_CWD = "/Users/dev/zeros/workspaces/Todoist/Independence";
const CLOUD_CWD = cloudWorkspaceKey({
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
});

const store = () => useSessionsStore.getState();
const count = () => countLocalAgentsWithActiveWork(store());

beforeEach(() => store().clearAll());

it("counts each Local chat with an open turn once", () => {
  store().setSession("chat-a", { ...BLANK, agentId: "claude", cwd: LOCAL_CWD, status: "streaming" });
  store().setSession("chat-b", { ...BLANK, agentId: "codex", cwd: "/workspaces/organization/project", status: "streaming" });
  store().setSession("chat-idle", { ...BLANK, agentId: "codex", cwd: LOCAL_CWD, status: "ready" });
  expect(count()).toBe(2);
});

it("ignores warming sessions and cloud turns", () => {
  store().setSession("chat-warming", { ...BLANK, agentId: "codex", cwd: LOCAL_CWD, status: "warming" });
  store().setSession("chat-cloud", { ...BLANK, agentId: "claude", cwd: CLOUD_CWD, status: "streaming" });
  expect(count()).toBe(0);
});

it("counts a Local send still in flight without double counting its chat", () => {
  store().setSession("chat-a", { ...BLANK, agentId: "claude", cwd: LOCAL_CWD, status: "streaming" });
  useSessionsStore.setState({ pendingLocalTurns: { "chat-a": "turn-1", "chat-reseeding": "turn-2" } });
  expect(count()).toBe(2);
});
