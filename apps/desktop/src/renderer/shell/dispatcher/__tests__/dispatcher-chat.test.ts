import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudDispatcherPayload, createDispatcherChat } from "../dispatcher-chat";
import { setDefaultPlanMode } from "../../../features/agent/new-chat-defaults";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { DispatcherCreatePayload } from "../dispatcher-composer";
import {
  useWorkspaceStore,
  selectActiveFolder,
} from "../../../state/workspace-store";
import type { Action } from "../../../state/store";

const folder = "/projects/Plain folder";
const payload: DispatcherCreatePayload = {
  selection: {
    agentId: "claude",
    agentName: "Claude Code",
    model: "claude-opus-4-6",
  },
  effort: "low",
  fast: true,
  permissionMode: "auto",
  lastModeId: "accept-edits",
  additionalDirectories: ["/projects/assets"],
  serialized: null,
};

describe("dispatcher chat destination", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    });
    vi.stubGlobal("window", {
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
    });
    useWorkspaceStore.setState({
      activePage: "create",
      chats: [],
      activeChatId: null,
      chatComposerDrafts: {},
      pendingAutoSend: {},
      parkedTurns: {},
      pendingWorkspaceValidationFolder: null,
    });
  });

  it("starts cloud Codex chats in Plan when Settings asks for it", () => {
    const cloudFolder = cloudWorkspaceKey({
      organizationId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
    });
    const codex: DispatcherCreatePayload = {
      ...payload,
      selection: { agentId: "codex", agentName: "Codex", model: "gpt-6.1-sol" },
      lastModeId: "auto-edit",
    };
    expect(cloudDispatcherPayload(codex, cloudFolder)).toBe(codex);
    setDefaultPlanMode(true);
    expect(cloudDispatcherPayload(codex, cloudFolder)).toMatchObject({
      permissionMode: "plan",
      lastModeId: "read-only",
    });
    expect(cloudDispatcherPayload(codex, folder)).toBe(codex);
  });

  it("opens empty chats in the existing folder with the exact selected configuration", () => {
    const dispatch = useWorkspaceStore.getState().dispatch;
    const first = createDispatcherChat({
      dispatch,
      repoRoot: folder,
      folder,
      payload,
    });
    const second = createDispatcherChat({
      dispatch,
      repoRoot: folder,
      folder,
      payload,
    });
    const state = useWorkspaceStore.getState();
    expect(first).not.toBe(second);
    expect(state.chats).toHaveLength(2);
    expect(state.chats[1]).toMatchObject({
      id: second,
      folder,
      ...payload.selection,
      effort: "low",
      fast: true,
      permissionMode: "auto",
      lastModeId: "accept-edits",
      additionalDirectories: ["/projects/assets"],
    });
    expect(state.activePage).toBe("workspace");
    expect(state.activeChatId).toBe(second);
    expect(selectActiveFolder(state)).toBe(folder);
    expect(state.pendingWorkspaceValidationFolder).toBeNull();
    expect(state.pendingAutoSend).toEqual({});
    expect(state.chatComposerDrafts).toEqual({});
  });

  it("seeds text and rich draft before publishing the chat, then queues one send for its exact id", () => {
    const actions: Action[] = [];
    const serialized: NonNullable<DispatcherCreatePayload["serialized"]> = {
      isEmpty: false,
      segments: [{ type: "text", text: "Create a page" }],
      displayText: "Create a page",
      attachments: [],
      json: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "Create a page" }],
          },
        ],
      },
    };
    const id = createDispatcherChat({
      dispatch: (action) => {
        actions.push(action);
        useWorkspaceStore.getState().dispatch(action);
      },
      repoRoot: folder,
      folder,
      payload: { ...payload, serialized },
    });
    expect(actions.map((action) => action.type)).toEqual([
      "SET_CHAT_DRAFT",
      "ADD_CHAT",
      "REQUEST_AUTO_SEND",
    ]);
    const state = useWorkspaceStore.getState();
    // Armed, the seeded prompt is the chat's parked turn: a queue row, not a draft.
    expect(state.parkedTurns[id]).toEqual([{
      id: expect.any(String),
      text: serialized.displayText,
      attachments: serialized.attachments,
      json: serialized.json,
    }]);
    expect(state.chatComposerDrafts[id]).toBeUndefined();
    expect(Object.keys(state.pendingAutoSend)).toEqual([id]);
    expect(state.chats[0].folder).toBe(folder);
  });

  it("leaves a held prompt unsent in the new chat's draft", () => {
    const actions: Action[] = [];
    const serialized: NonNullable<DispatcherCreatePayload["serialized"]> = {
      isEmpty: false,
      segments: [{ type: "text", text: "Create a page" }],
      displayText: "Create a page",
      attachments: [],
      json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Create a page" }] }] },
    };
    const id = createDispatcherChat({
      dispatch: (action) => {
        actions.push(action);
        useWorkspaceStore.getState().dispatch(action);
      },
      repoRoot: folder,
      folder,
      payload: { ...payload, serialized, holdPrompt: true },
    });
    expect(actions.map((action) => action.type)).toEqual(["SET_CHAT_DRAFT", "ADD_CHAT"]);
    const state = useWorkspaceStore.getState();
    expect(state.chatComposerDrafts[id]).toEqual({ text: "Create a page", attachments: [], json: serialized.json });
    expect(state.pendingAutoSend).toEqual({});
  });

  it("keeps prepared Git worktrees pending at their reserved path", () => {
    const path = `${folder}/.worktrees/task`;
    createDispatcherChat({
      dispatch: useWorkspaceStore.getState().dispatch,
      repoRoot: folder,
      folder: path,
      payload,
      validationPending: true,
    });
    const state = useWorkspaceStore.getState();
    expect(selectActiveFolder(state)).toBe(path);
    expect(state.pendingWorkspaceValidationFolder).toBe(path);
    expect(state.lastWorkspaceByRepoRoot[folder]).toBe(path);
  });
});
