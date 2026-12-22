import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import type { AgentMessage, AgentTextMessage, AgentToolMessage } from "@zeros/protocol/agent-messages";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { threadToRow } from "../../../state/chat-row-wire";
import { bindAccountPresentationOwner, isolateAccountPresentationStorageForTests } from "../../../platform/account-presentation-cache";
import { chatEnvDriftKey, envForChat } from "../model-catalog";
import { BLANK, useSessionsStore } from "../sessions-store";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { toolPresentationReady } from "../renderers/tool-readiness";
import { advertisedSessionModels, changeSessionConfigOption, isSessionPlanMode, PendingSessionConfigSnapshots,
  PERMISSION_POSTURE_OPTION, sessionComposerOptions, sessionOptionCategory, sessionOptionsBlockSend } from "../session-config-options";
import type { RuntimeClient } from "../../../platform/bridge/runtime-client";
import { createChatRenderSnapshot } from "../local-live-text";
import { partitionTurn } from "../turn-partition";

vi.mock("../../../state/persist-composer-drafts", async (original) => ({
  ...(await original<object>()), schedulePersistDrafts: () => {},
}));

const chatId = "chat";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const options = (currentValue: string) => [{
  id: "native:model", name: "Model", category: "model", type: "select" as const,
  currentValue, options: [{ value: "a/one", name: "One" }, { value: "a/two", name: "Two" }],
}];
const update = (executionId: string, configRevision: number, value: string): SessionNotification => ({
  ...{ chatId }, executionId, sessionId: executionId,
  update: { sessionUpdate: "session_config_options_update", configRevision, configOptions: options(value) },
});

afterEach(() => useSessionsStore.getState().clearAll());

describe("ACP chat state", () => {
  it("recognizes provider permission aliases and reasoning tiers as reserved composer categories", () => {
    const base = options("a/one")[0];
    expect(sessionOptionCategory({ ...base, id: "native.permission_mode", category: "mode" })).toBe("permission");
    expect(sessionOptionCategory({ ...base, id: "native-thought", category: "thought_level" })).toBe("effort");
    expect(sessionOptionCategory({ ...base, id: "native-reasoning", category: "reasoning" })).toBe("effort");
  });

  it("reserves one standard composer control per role and keeps native permission duplicates out of Options", () => {
    const model = options("a/one")[0];
    const mode = { ...model, id: "native-mode", category: "mode", currentValue: "native-plan", options: [{ value: "native-plan", name: "Plan" }] };
    const effort = { ...model, id: "native-effort", category: "thought_level" };
    const posture = { ...model, id: PERMISSION_POSTURE_OPTION, category: "permission" };
    const suggestions = { id: "suggestions", name: "Suggestions", type: "boolean" as const, currentValue: true };
    const controls = sessionComposerOptions([
      { ...model, id: "tool.permission_mode", category: "mode" },
      { ...suggestions, id: "alwaysAllow", category: "approval_policy" },
      { ...effort, id: "empty-effort", options: [] },
      effort, { ...effort, id: "extra-effort", category: "reasoning-effort" },
      model, { ...model, id: "backup-model" },
      mode, { ...mode, id: "secondary-mode" },
      posture, { ...posture, id: "provider-permission", category: "permissions" },
      suggestions,
    ]);
    expect(controls).toEqual({ modelOption: model, modeOption: mode, effortOption: effort, permissionOption: posture, otherOptions: [suggestions] });
    expect(isSessionPlanMode(controls.modeOption)).toBe(true);
    expect(sessionComposerOptions([{ ...posture, id: "provider-permission" }]).permissionOption).toBeUndefined();
  });
  it.each(["/personal/workspace", "/former-org-local/workspace"])("retains the newest confirmed session options in %s", cwd => {
    const store = useSessionsStore.getState();
    store.setSession(chatId, { ...BLANK, cwd, agentId: "fixture", sessionId: "execution", configRevision: 1, configOptions: options("a/one") });
    store.applyBridgeUpdate(update("execution", 3, "a/two"));
    const latest = useSessionsStore.getState().sessions[chatId];
    store.applyBridgeUpdate(update("execution", 2, "a/one"));
    store.applyBridgeUpdate(update("execution", 3, "a/two"));
    store.applyBridgeUpdate(update("retired", 4, "a/one"));
    expect(useSessionsStore.getState().sessions[chatId]).toBe(latest);
    expect(latest.configOptions?.[0].currentValue).toBe("a/two");
    expect(latest.configRevision).toBe(3);

    store.patchSession(chatId, { executionId: "replacement" });
    const replacement = useSessionsStore.getState().sessions[chatId];
    expect(replacement.configOptions).toBeUndefined();
    expect(replacement.configRevision).toBeUndefined();
  });

  it("keeps a cloud slot outside the Local session options flow", () => {
    const store = useSessionsStore.getState();
    store.setSession(chatId, { ...BLANK, cwd: cloud, agentId: "claude", sessionId: "execution" });
    const original = useSessionsStore.getState().sessions[chatId];
    store.applyBridgeUpdate(update("execution", 1, "a/one"));
    expect(useSessionsStore.getState().sessions[chatId]).toBe(original);
  });

  it("selects a push that preceded binding only for its exact chat, execution and agent", () => {
    const pending = new PendingSessionConfigSnapshots();
    const initial = { configOptions: options("a/one"), configRevision: 1 };
    const newer = { configOptions: options("a/two"), configRevision: 3 };
    pending.remember(chatId, "execution", "fixture", newer);
    pending.remember(chatId, "execution", "fixture", initial);
    expect(pending.bind("other-chat", "execution", "fixture", initial)).toEqual(initial);
    expect(pending.bind(chatId, "replacement", "fixture", initial)).toEqual(initial);
    expect(pending.bind(chatId, "execution", "other-agent", initial)).toEqual(initial);
    expect(pending.bind(chatId, "execution", "fixture", initial)).toEqual(newer);
  });

  it("keeps a late answer and its wake notice with their original prompt", () => {
    const first: AgentTextMessage = { id: "first", kind: "text", role: "user", text: "First prompt", createdAt: 1 };
    const second: AgentTextMessage = { ...first, id: "second", text: "Second prompt", createdAt: 2 };
    const wake: AgentMessage & AgentTextMessage = { ...first, id: "wake", role: "agent", text: "Agent resumed", createdAt: 3,
      turnId: first.id, wakeupNotice: { source: "provider_activity", turnId: first.id } };
    const answer: AgentMessage & AgentTextMessage = { ...first, id: "answer", role: "agent", text: "Late result", createdAt: 4, turnId: first.id };
    const nextAnswer: AgentMessage & AgentTextMessage = { ...answer, id: "next-answer", text: "Next result", turnId: second.id, createdAt: 5 };
    const turns = groupMessagesIntoTurns([first, second, wake, answer, nextAnswer]);
    expect(turns.map(turn => [turn.userPrompt?.id, turn.events.map(event => event.id)])).toEqual([
      [first.id, [wake.id, answer.id]], [second.id, [nextAnswer.id]],
    ]);
    const partial = groupMessagesIntoTurns([second, wake, answer, nextAnswer]);
    expect(partial.map(turn => [turn.recordedTurnId, turn.events.map(event => event.id)])).toEqual([
      [first.id, [wake.id, answer.id]], [second.id, [nextAnswer.id]],
    ]);
  });

  it("exposes a verified child with sparse input while waiting for provisional records", () => {
    const tool: AgentToolMessage = {
      id: "row", kind: "tool", toolCallId: "call", title: "Agent", toolKind: "subagent", status: "in_progress", createdAt: 1, updatedAt: 1,
    };
    expect(toolPresentationReady(tool)).toBe(false);
    expect(toolPresentationReady({ ...tool, childSessionId: "verified" })).toBe(true);
    expect(toolPresentationReady({ ...tool, rawInput: { childSessionId: "unverified" } })).toBe(false);
  });

  it("publishes additional chunks for a settled turn while the next turn is streaming", () => {
    const late: AgentMessage = { id: "late", kind: "text", role: "agent", text: "Late output", createdAt: 1, turnId: "first" };
    const before = { ...BLANK, cwd: "/personal/local", transcriptState: "resident" as const, status: "streaming" as const,
      foregroundTurnId: "second", messages: [late] };
    const after = { ...before, messages: [{ ...late, text: "Late output continued" }] };
    const snapshot = createChatRenderSnapshot();
    expect(snapshot(before)).toBe(before);
    expect(snapshot(after)).toBe(after);
  });

  it("shows a provider wake notice when any new output belongs to the child rather than the parent", () => {
    const answer: AgentTextMessage = { id: "answer", kind: "text", role: "agent", text: "Original answer", createdAt: 1 };
    const wake: AgentTextMessage = { ...answer, id: "wake", text: "Agent resumed", createdAt: 2,
      wakeupNotice: { source: "provider_activity" } };
    expect(partitionTurn([answer, wake], { live: false })).toEqual({ working: [wake], finalOutput: [answer] });
  });

  describe("remembers a confirmed model on the chat that will reopen", () => {
    const getStore = useSessionsStore.getState;
    const previous = useWorkspaceStore.getState().chats;
    const saved = (id = chatId) => useWorkspaceStore.getState().chats.find(chat => chat.id === id)!;
    const stamp = () => getStore().sessions[chatId].appliedChatEnvKey;
    const open = (agentId: string, model: string | null = "a/one") => {
      const folder = "/personal/local";
      const chat = { id: chatId, folder, agentId, agentName: agentId, model,
        title: "Untitled", permissionMode: "auto" as const, effort: "high" as const, createdAt: 1, updatedAt: 1 };
      useWorkspaceStore.setState({ chats: [chat, { ...chat, id: "other" }] });
      getStore().setSession(chatId, { ...BLANK, cwd: folder, agentId, status: "ready", sessionId: "execution",
        configOptions: options("a/one"), configRevision: 2, appliedChatEnvKey: chatEnvDriftKey(envForChat(chat)) });
    };
    const change = (reply: (agentId: string) => unknown, configId = "native:model") => changeSessionConfigOption({
      request: vi.fn(async () => reply(getStore().sessions[chatId].agentId!)) as unknown as RuntimeClient["request"],
    }, getStore, chatId, configId, "a/two");
    const confirmed = (agentId: string) => ({ type: "AGENT_SESSION_UPDATE", agentId, requestId: "config-request",
      notification: update("execution", 3, "a/two") });
    afterEach(() => useWorkspaceStore.setState({ chats: previous }));

    it.each(["opencode", "antigravity"])("for %s, without a session restart at the next send", async agentId => {
      open(agentId);
      await change(confirmed);
      expect(getStore().sessions[chatId].configOptions?.[0].currentValue).toBe("a/two");
      expect(threadToRow(saved()).model).toBe("a/two");
      expect(saved("other").model).toBe("a/one");
      expect(stamp()).toBe(chatEnvDriftKey(envForChat(saved())));
    });

    it("but still restarts for another setting the session never received", async () => {
      open("opencode");
      useWorkspaceStore.getState().dispatch({ type: "UPDATE_CHAT_SETTINGS", id: chatId, updates: { additionalDirectories: ["/extra"] } });
      await change(confirmed);
      expect(saved().model).toBe("a/two");
      expect(stamp()).not.toBe(chatEnvDriftKey(envForChat(saved())));
    });

    it.each<[string, (agentId: string) => unknown]>([
      ["a refusal", () => ({ type: "AGENT_ERROR", message: "Unavailable" })],
      ["another model than the one chosen", agentId => ({ ...confirmed(agentId), notification: update("execution", 3, "a/one") })],
      ["a restarted session", agentId => { getStore().patchSession(chatId, { executionId: "replacement" }); return confirmed(agentId); }],
      ["another agent", agentId => { getStore().patchSession(chatId, { agentId: "claude" }); return confirmed(agentId); }],
      ["another account", agentId => { bindAccountPresentationOwner("someone-else"); return confirmed(agentId); }],
    ])("not after %s", async (_name, reply) => {
      isolateAccountPresentationStorageForTests();
      open("opencode");
      const before = saved();
      await change(reply).catch(() => {});
      expect(saved()).toBe(before);
    });

    it("not when a different option is confirmed", async () => {
      open("opencode");
      const effort = (value: string) => ({ ...options(value)[0], id: "native:effort", category: "thought_level" });
      getStore().patchSession(chatId, { configOptions: [...options("a/one"), effort("a/one")] });
      const before = saved();
      await change(agentId => ({ ...confirmed(agentId), notification: { ...update("execution", 3, "a/one"),
        update: { sessionUpdate: "session_config_options_update", configRevision: 3, configOptions: [...options("a/one"), effort("a/two")] } } }), "native:effort");
      expect(saved()).toBe(before);
    });
  });

  it("writes the observed revision and commits the full confirmed option snapshot", async () => {
    const getStore = useSessionsStore.getState;
    getStore().setSession(chatId, { ...BLANK, cwd: "/org/local", agentId: "fixture", status: "ready",
      sessionId: "execution", configOptions: options("a/one"), configRevision: 2 });
    const response = {
      type: "AGENT_SESSION_UPDATE", agentId: "fixture", executionId: "execution", requestId: "config-request",
      notification: { ...update("execution", 3, "a/two"), update: {
        sessionUpdate: "session_config_options_update", configRevision: 3,
        configOptions: [...options("a/two"), { id: "native:reason", name: "Reasoning", type: "boolean", currentValue: true }],
      } },
    };
    let acknowledge!: (value: unknown) => void;
    const request = vi.fn(() => new Promise(resolve => { acknowledge = resolve; }));
    const work = changeSessionConfigOption({ request } as Pick<RuntimeClient, "request">, getStore, chatId, "native:model", "a/two");
    expect(request).toHaveBeenCalledWith({ type: "AGENT_UPDATE_CONFIG", agentId: "fixture", executionId: "execution",
      sessionId: "execution", option: { configId: "native:model", value: "a/two", revision: 2 }, env: {} }, 30_000);
    expect(sessionOptionsBlockSend(getStore().sessions[chatId])).toBe(true);
    expect(getStore().sessions[chatId].configOptions?.[0].currentValue).toBe("a/one");
    acknowledge(response);
    await work;
    expect(getStore().sessions[chatId]).toMatchObject({ configRevision: 3, configOptions: response.notification.update.configOptions });
    expect(sessionOptionsBlockSend(getStore().sessions[chatId])).toBe(false);
  });

  it.each(["missing correlation", "retired execution", "stale revision", "rejected value"])("keeps draft admission blocked after %s", async fault => {
    const getStore = useSessionsStore.getState;
    getStore().setSession(chatId, { ...BLANK, cwd: "/personal/local", agentId: "fixture", status: "ready",
      sessionId: "execution", configOptions: options("a/one"), configRevision: 2 });
    const request = vi.fn(async () => ({ type: "AGENT_SESSION_UPDATE", agentId: "fixture",
      requestId: fault === "missing correlation" ? undefined : "config-request",
      notification: update(fault === "retired execution" ? "old" : "execution", fault === "stale revision" ? 1 : 3,
        fault === "rejected value" ? "a/one" : "a/two"),
    })) as unknown as RuntimeClient["request"];
    await expect(changeSessionConfigOption({ request }, getStore, chatId, "native:model", "a/two")).rejects.toThrow(/did not confirm|rejected/);
    expect(sessionOptionsBlockSend(getStore().sessions[chatId])).toBe(true);
    expect(getStore().sessions[chatId].configOptions?.[0].currentValue).toBe("a/one");
    await changeSessionConfigOption({ request }, getStore, chatId, "native:model", "a/one");
    expect(sessionOptionsBlockSend(getStore().sessions[chatId])).toBe(false);
  });

  it("intersects selection with live choices and retains the current model outside the selection", () => {
    expect(advertisedSessionModels(options("a/one")[0], ["a/retired", "a/two"])).toMatchObject([
      { value: "a/one", label: "One", selectable: false },
      { value: "a/two", label: "Two", selectable: true },
    ]);
    expect(advertisedSessionModels(options("a/removed")[0], [])).toMatchObject([
      { value: "a/removed", selectable: false },
    ]);
  });
});
