import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRuntimeClient } from "../../../platform/bridge/workspace-runtime-client";
import { useSendToActiveChat } from "../use-send-to-active-chat";
import { getLiveChatDraft, setLiveChatDraft } from "../../../features/agent/composer-live-drafts";
import { registerPrActionDraftOwner } from "../../../features/agent/pr-action-draft";
import { textToDoc } from "../../../features/agent/composer-editor/serialize";

const folder =
  "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const fixture = vi.hoisted(() => ({
  cloudComputerV2: false,
  prepareForSend: vi.fn<() => Promise<void> | null>(() => null),
  bridge: null as unknown as WorkspaceRuntimeClient,
  chats: [] as unknown[],
  sendPrompt: vi.fn(async (..._args: unknown[]) => {}),
  dispatch: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../../../features/team/cloud-workspace-account-access", () => ({ useCloudWorkspaceAccountAccess: () => fixture.cloudComputerV2 }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({
  useBridge: () => fixture.bridge,
}));
vi.mock("../../../features/agent/sessions-hooks", () => {
  const sessions = () => ({
    getSession: () => ({
      agentId: "codex",
      sessionId: "execution",
      transcriptState: "resident",
    }),
    sendPrompt: fixture.sendPrompt,
    prepareForSend: fixture.prepareForSend,
  });
  return { useAgentSessions: sessions, useOptionalAgentSessions: sessions };
});
vi.mock("../../../state/store", () => ({
  useActiveChatId: () => "chat",
  useWorkspaceStore: { getState: () => ({ chats: fixture.chats, chatComposerDrafts: {}, dispatch: fixture.dispatch }) },
  recordWorkspaceActivity: () => {},
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({
  toast: { error: fixture.error },
}));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.sendPrompt.mockReset();
  setLiveChatDraft("chat", null);
  setLiveChatDraft("preview-chat", null);
  fixture.cloudComputerV2 = false;
  fixture.prepareForSend.mockReturnValue(null);
  fixture.chats = [{ id: "chat", folder, agentId: "codex", kind: "chat" }];
  fixture.bridge = Object.create(WorkspaceRuntimeClient.prototype, {
    status: { value: "disconnected", writable: true },
    statusForWorkspace: { value: vi.fn(() => "connected"), writable: true },
  });
});
describe("PR action connection ownership", () => {
  it("sends a repository's action to the project's chat, one folder above it", async () => {
    // A workspace of several repositories: the chat works in the project folder, the row is one repository.
    const send = useSendToActiveChat(`${folder}/web`);
    expect(send({ text: "Commit and push all changes", displayText: "Commit & Push", autoAction: "commit-and-push" })).toBe(true);
    await vi.waitFor(() => expect(fixture.sendPrompt).toHaveBeenCalledOnce());
    expect(fixture.error).not.toHaveBeenCalled();
    // The agent stands above every repository, so "all changes" has to say whose.
    expect(fixture.sendPrompt.mock.calls[0]!.slice(0, 3)).toEqual(["chat",
      "This is about the repository in `web/` only. Leave the other repositories as they are.\n\nCommit and push all changes", "Commit & Push in web"]);
    fixture.chats = [{ id: "chat", folder: folder.replace(/2$/, "3"), agentId: "codex", kind: "chat" }];
    expect(send({ text: "Create a pull request", autoAction: "create-pr" })).toBe(false);
    expect(fixture.error).toHaveBeenCalledWith("Couldn't send to agent", { description: "Open or start a chat in this workspace first." });
  });

  it("sends the same words as ever where the workspace is one repository", async () => {
    expect(useSendToActiveChat(folder)({ text: "Commit and push all changes", displayText: "Commit & Push", autoAction: "commit-and-push" })).toBe(true);
    await vi.waitFor(() => expect(fixture.sendPrompt).toHaveBeenCalledOnce());
    expect(fixture.sendPrompt.mock.calls[0]!.slice(0, 3)).toEqual(["chat", "Commit and push all changes", "Commit & Push"]);
  });

  it("clears the Cloud draft when the FIFO accepts without an outbox commit", async () => {
    fixture.cloudComputerV2 = true;
    const draft = { text: "Draft forwarded to the Cloud FIFO", attachments: [] };
    setLiveChatDraft("chat", draft);
    fixture.sendPrompt.mockImplementationOnce(async (...args) => {
      expect(getLiveChatDraft("chat")).toBe(draft);
      expect(args[1]).toContain(draft.text);
      const accept = args[7] as (() => void) | undefined;
      accept?.();
    });
    const finished = vi.fn();
    expect(useSendToActiveChat(folder)({
      text: "Create a pull request", autoAction: "create-pr", onSettled: finished,
    })).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce());
    expect(fixture.sendPrompt).toHaveBeenCalledOnce();
    expect(getLiveChatDraft("chat")).toBeNull();
  });

  it.each(["/local/personal", "/local/organization", folder])("clears the exact %s draft at the placement's queue-ownership event", async target => {
    fixture.cloudComputerV2 = target === folder;
    fixture.chats = [
      { id: "chat", folder: "/selected-workspace", agentId: "codex", kind: "chat" },
      { id: "preview-chat", folder: target, agentId: "codex", kind: "chat" },
    ];
    const draft = { text: "PR title\n\nPR description", attachments: [] };
    const selected = { text: "Different chat", attachments: [] };
    setLiveChatDraft("preview-chat", draft);
    setLiveChatDraft("chat", selected);
    fixture.sendPrompt.mockImplementationOnce(async (...args) => {
      expect(getLiveChatDraft("preview-chat")).toBe(draft);
      const accept = args[7] as (() => void) | undefined;
      const saved = args[11] as (() => void) | undefined;
      if (target === folder) {
        saved?.();
        expect(getLiveChatDraft("preview-chat")).toBeNull();
        setLiveChatDraft("preview-chat", selected);
      }
      accept?.();
    });
    const finished = vi.fn();
    expect(useSendToActiveChat(target, "preview-chat")({
      text: "Create a pull request", displayText: "Create a PR", autoAction: "create-pr", onSettled: finished,
    })).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce());
    expect(fixture.sendPrompt).toHaveBeenCalledOnce();
    expect(fixture.sendPrompt.mock.calls[0]?.slice(0, 7)).toEqual([
      "preview-chat", expect.stringContaining(draft.text), "Create a PR", undefined, undefined,
      [{ type: "text", text: draft.text }], "create-pr",
    ]);
    expect(getLiveChatDraft("preview-chat")).toBe(target === folder ? selected : null);
    expect(getLiveChatDraft("chat")).toBe(selected);
  });

  it("keeps the draft on rejection and preserves text edited before a later acceptance", async () => {
    const draft = { text: "Original", attachments: [] };
    const edited = { text: "Newer draft", attachments: [] };
    setLiveChatDraft("chat", draft);
    fixture.sendPrompt.mockRejectedValueOnce(new Error("refused"));
    const onSettled = vi.fn();
    const send = useSendToActiveChat(folder);
    const action = { text: "Action instructions", autoAction: "create-pr", onSettled } as const;
    send(action);
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(getLiveChatDraft("chat")).toBe(draft);
    fixture.sendPrompt.mockImplementationOnce(async (...args) => {
      setLiveChatDraft("chat", edited);
      (args[7] as () => void)();
    });
    send(action);
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(2));
    expect(getLiveChatDraft("chat")).toBe(edited);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  describe.each(["/local/personal", "/local/organization", folder])("pending PR send from %s", target => {
    it.each(["submitted", "cleared", "edited"] as const)("sends only the action when the draft was %s during preparation", async change => {
      fixture.cloudComputerV2 = target === folder;
      fixture.chats = [{ id: "chat", folder: target, agentId: "codex", kind: "chat" }];
      let finishPreparation!: () => void;
      fixture.prepareForSend.mockReturnValue(new Promise<void>(resolve => { finishPreparation = resolve; }));
      const draft = { text: "Draft before click", attachments: [] };
      const edited = { text: "Edited during preparation", attachments: [] };
      setLiveChatDraft("chat", draft);
      const onSettled = vi.fn();
      expect(useSendToActiveChat(target)({ text: "Action text", autoAction: "create-pr", onSettled })).toBe(true);
      expect(fixture.prepareForSend).toHaveBeenCalledOnce();
      expect(fixture.sendPrompt).not.toHaveBeenCalled();

      if (change === "submitted") await fixture.sendPrompt("chat", draft.text);
      const live = change === "edited" ? edited : { text: "", attachments: [] };
      setLiveChatDraft("chat", live);
      finishPreparation();

      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
      expect(fixture.sendPrompt.mock.calls.map(args => args[1])).toEqual(
        change === "submitted" ? [draft.text, "Action text"] : ["Action text"],
      );
      expect(fixture.sendPrompt.mock.lastCall?.[7]).toBeUndefined();
      expect(getLiveChatDraft("chat")).toBe(live);
    });
  });

  it("forwards the draft text and drops the legacy pinned Design frame for Resolve", async () => {
    const target = "/local/personal";
    fixture.chats = [{ id: "chat", folder: target, agentId: "codex", kind: "chat" }];
    const designFrame = { workspaceId: "ws", directoryId: "design", frame: "home.html", intent: "code" as const };
    const draft = { text: "Describe the changes", attachments: [], designFrame };
    const snapshot = { isEmpty: false, json: textToDoc(draft.text), displayText: draft.text, segments: [{ type: "text" as const, text: draft.text }], attachments: [] };
    const clear = vi.fn(() => true);
    const unregister = registerPrActionDraftOwner("chat", { read: () => snapshot, clear });
    setLiveChatDraft("chat", draft);
    try {
      fixture.sendPrompt.mockImplementationOnce(async (...args) => {
        expect(getLiveChatDraft("chat")).toBe(draft);
        (args[7] as () => void)();
      });
      const onSettled = vi.fn();
      expect(useSendToActiveChat(target)({ text: "Action text", autoAction: "resolve", onSettled })).toBe(true);
      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
      expect(fixture.sendPrompt.mock.lastCall?.slice(1, 7)).toEqual([
        expect.stringContaining(draft.text), "Action text", undefined, undefined,
        [{ type: "text", text: draft.text }], "resolve",
      ]);
      expect(clear).toHaveBeenCalledExactlyOnceWith(snapshot, null);
      expect(getLiveChatDraft("chat")).toBeNull();
      expect(fixture.dispatch).toHaveBeenCalledWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
    } finally {
      unregister();
    }
  });

  it("clears the mounted editor through its registered owner after acceptance", async () => {
    const draft = { text: "Original", attachments: [] };
    const snapshot = { isEmpty: false, json: {}, displayText: draft.text, segments: [{ type: "text", text: draft.text }] as const, attachments: [] };
    setLiveChatDraft("chat", draft);
    const clear = vi.fn(() => true);
    const unregister = registerPrActionDraftOwner("chat", { read: () => ({ ...snapshot, segments: [...snapshot.segments] }), clear });
    try {
      fixture.sendPrompt.mockImplementationOnce(async (...args) => {
        expect(clear).not.toHaveBeenCalled();
        (args[7] as () => void)();
      });
      const onSettled = vi.fn();
      useSendToActiveChat(folder)({ text: "Action text", autoAction: "create-pr", onSettled });
      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
      expect(clear).toHaveBeenCalledExactlyOnceWith(snapshot, null);
      expect(getLiveChatDraft("chat")).toBeNull();
    } finally {
      unregister();
    }
  });

  it.each(["/local/personal", "/local/organization", folder])("pins a preview action to its %s chat while another workspace is selected", async target => {
    fixture.chats = [
      { id: "chat", folder: "/selected-workspace", agentId: "codex", kind: "chat" },
      { id: "preview-chat", folder: target, agentId: "codex", kind: "chat" },
    ];
    expect(useSendToActiveChat(target, "preview-chat")({ text: "Create a PR" })).toBe(true);
    await vi.waitFor(() => expect(fixture.sendPrompt).toHaveBeenCalledOnce());
    expect(fixture.prepareForSend).toHaveBeenCalledExactlyOnceWith("preview-chat");
    expect(fixture.sendPrompt.mock.calls[0]).toEqual(expect.arrayContaining(["preview-chat"]));
    expect(fixture.error).not.toHaveBeenCalled();
  });

  it("never falls back to the selected chat when a preview has no chat", () => {
    expect(useSendToActiveChat(folder, null)({ text: "Create a PR" })).toBe(false);
    expect(fixture.prepareForSend).not.toHaveBeenCalled();
    expect(fixture.sendPrompt).not.toHaveBeenCalled();
  });

  it.each(["personal", "organization"])("does not add a cloud intent to a %s Local PR action", async owner => {
    const local = `/local/${owner}`;
    fixture.cloudComputerV2 = true;
    fixture.chats = [{ id: "chat", folder: local, agentId: "codex", kind: "chat" }];
    expect(useSendToActiveChat(local)({ text: "Create a PR" })).toBe(true);
    await vi.waitFor(() => expect(fixture.sendPrompt).toHaveBeenCalledOnce());
    expect(fixture.prepareForSend).toHaveBeenCalledExactlyOnceWith("chat");
    expect(fixture.sendPrompt).toHaveBeenCalledExactlyOnceWith("chat", "Create a PR", undefined, undefined, undefined, undefined, undefined);
  });
  it("retains the PR action's wake identity when its prepared message enters the cloud queue", async () => {
    fixture.cloudComputerV2 = true;
    expect(useSendToActiveChat(folder)({ text: "Create a PR" })).toBe(true);
    await vi.waitFor(() => expect(fixture.sendPrompt).toHaveBeenCalledOnce());
    const prepared = fixture.prepareForSend.mock.calls[0] as unknown[];
    const sent = fixture.sendPrompt.mock.calls[0] as unknown[];
    expect(prepared[1]).toEqual({ id: expect.any(String) });
    expect(sent[9]).toBe(prepared[1]);
  });
  it("prepares an explicitly submitted cloud message before requiring its runtime connection", async () => {
    fixture.cloudComputerV2 = true;
    vi.mocked(fixture.bridge.statusForWorkspace).mockReturnValue("disconnected");
    let ready!: () => void;
    fixture.prepareForSend.mockReturnValue(new Promise<void>(resolve => { ready = resolve; }));
    expect(useSendToActiveChat(folder)({ text: "Create a PR" })).toBe(true);
    expect(fixture.prepareForSend).toHaveBeenCalledExactlyOnceWith("chat", { id: expect.any(String) });
    expect(fixture.sendPrompt).not.toHaveBeenCalled();
    vi.mocked(fixture.bridge.statusForWorkspace).mockReturnValue("connected");
    ready();
    await vi.waitFor(() => expect(fixture.sendPrompt).toHaveBeenCalledOnce());
    expect(fixture.error).not.toHaveBeenCalled();
  });
  it("sends through a connected cloud workspace while the local engine is disconnected", async () => {
    expect(useSendToActiveChat(folder)({ text: "Create a PR" })).toBe(true);
    await vi.waitFor(() => expect(fixture.sendPrompt).toHaveBeenCalledOnce());
    expect(fixture.bridge.statusForWorkspace).toHaveBeenCalledWith(folder);
    expect(fixture.error).not.toHaveBeenCalled();
  });
  it("refuses a disconnected cloud destination even when the local engine is connected", () => {
    Object.defineProperty(fixture.bridge, "status", { value: "connected" });
    vi.mocked(fixture.bridge.statusForWorkspace).mockReturnValue(
      "disconnected",
    );
    expect(useSendToActiveChat(folder)({ text: "Create a PR" })).toBe(false);
    expect(fixture.sendPrompt).not.toHaveBeenCalled();
    expect(fixture.error).toHaveBeenCalledOnce();
  });
});

it("Create PR consumes only the taken-back message and restores the older draft", async () => {
  const before = { text: "Save for later", attachments: [], json: textToDoc("Save for later") };
  const draft = { text: "Describe this change", attachments: [], beforeTakeBack: before };
  setLiveChatDraft("chat", draft);
  const unregister = registerPrActionDraftOwner("chat", {
    read: () => ({ isEmpty: false, json: textToDoc(draft.text), displayText: draft.text, segments: [{ type: "text", text: draft.text }], attachments: [] }),
    clear: () => true,
  });
  try {
    fixture.sendPrompt.mockImplementationOnce(async (...args) => { (args[7] as () => void)(); });
    const onSettled = vi.fn();
    useSendToActiveChat(folder)({ text: "Action text", autoAction: "create-pr", onSettled });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(fixture.sendPrompt.mock.calls[0][1]).toContain(draft.text);
    expect(fixture.sendPrompt.mock.calls[0][1]).not.toContain(before.text);
    expect(getLiveChatDraft("chat")).toEqual(before);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: before });
  } finally { unregister(); setLiveChatDraft("chat", null); }
});
