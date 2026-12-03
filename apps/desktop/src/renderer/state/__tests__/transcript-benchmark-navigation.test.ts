import { describe, expect, it } from "vitest";
import type { Workspace as GitWorkspace } from "../../platform/git";
import type { WorkspaceState } from "../store";
import { getTranscriptBenchmarkNavigationState, useWorkspaceStore } from "../workspace-store";

describe("transcript benchmark navigation state", () => {
  const workspaces = [
    { id: "ws-local", path: "/workspace/local" },
    { id: "ws-cloud", path: "cloud://owner/workspace" },
  ] as unknown as GitWorkspace[];

  it("maps a terminal chat to its Local workspace without reading transcript state", () => {
    const state = {
      ...useWorkspaceStore.getState(),
      activeChatId: "chat-terminal",
      chats: [{ id: "chat-terminal", folder: "/workspace/local", kind: "terminal" }],
    } as unknown as WorkspaceState;

    expect(getTranscriptBenchmarkNavigationState(state, workspaces)).toEqual({
      workspaceId: "ws-local",
      chatId: "chat-terminal",
    });
  });

  it("maps an organization Cloud chat through its active folder", () => {
    const state = {
      ...useWorkspaceStore.getState(),
      activeChatId: "chat-cloud",
      chats: [{ id: "chat-cloud", folder: "cloud://owner/workspace" }],
    } as unknown as WorkspaceState;

    expect(getTranscriptBenchmarkNavigationState(state, workspaces)).toEqual({
      workspaceId: "ws-cloud",
      chatId: "chat-cloud",
    });
  });

  it("maps a subdirectory chat to its most-specific workspace owner", () => {
    const workspaces = [
      { id: "ws-parent", path: "/workspace/local" },
      { id: "ws-nested", path: "/workspace/local/packages" },
    ] as unknown as GitWorkspace[];
    const nestedState = {
      ...useWorkspaceStore.getState(),
      activeChatId: "chat-nested",
      chats: [
        { id: "chat-nested", folder: "/workspace/local/packages/app" },
      ],
    } as unknown as WorkspaceState;

    expect(
      getTranscriptBenchmarkNavigationState(nestedState, workspaces),
    ).toEqual({
      workspaceId: "ws-nested",
      chatId: "chat-nested",
    });

    const siblingState = {
      ...nestedState,
      chats: [
        { id: "chat-nested", folder: "/workspace/local/packages-extra/app" },
      ],
    } as unknown as WorkspaceState;
    expect(
      getTranscriptBenchmarkNavigationState(siblingState, workspaces),
    ).toEqual({
      workspaceId: "ws-parent",
      chatId: "chat-nested",
    });
  });
});
