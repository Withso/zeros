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
});
