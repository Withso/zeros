import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ghPrGet,
  ghPrMergeDefault,
  preservePrMergeCapabilities,
  gitDiff,
  gitFetch,
  gitStage,
  gitStatus,
  listWorkspaceFiles,
  listWorkspaceMentionPaths,
  workspaceList,
  type PR,
  type Workspace,
} from "../git";
import { readWorkspaceFile, writeWorkspaceFile } from "../files";
import { turnDiff, turnsList } from "../turns";
import { ptyTerminals } from "../pty";
import { setActiveBridge } from "../bridge/active-bridge";
import type { RuntimeClient } from "../bridge/ws-client";
import {
  clearChat,
  dbChatSnapshot,
  dbHead,
  dbReplaceAllChats,
  windowMessages,
} from "../../features/agent/agent-history-client";

afterEach(() => setActiveBridge(null));

describe("engine-backed native façades", () => {
  it.each([
    { path: "Dashboard", holdsPr: false, allowedMergeMethods: ["rebase"] as const, method: "rebase" },
    { path: "PR bar", holdsPr: true, allowedMergeMethods: ["merge"] as const, method: "merge" },
    { path: "Dashboard", holdsPr: false, allowedMergeMethods: undefined, method: "squash" },
    { path: "PR bar", holdsPr: true, allowedMergeMethods: undefined, method: "squash" },
  ])("passes $method from the Local $path merge path", async ({ holdsPr, allowedMergeMethods, method }) => {
    const args = { workspaceId: "local-worktree", prNumber: 42 };
    const pr = { canMerge: true, allowedMergeMethods: allowedMergeMethods && [...allowedMergeMethods] };
    const request = vi.fn();
    if (!holdsPr) request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: pr });
    request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: { sha: "merged" } });
    setActiveBridge({ request } as unknown as RuntimeClient);

    await expect(ghPrMergeDefault(args, holdsPr ? pr : undefined)).resolves.toEqual({ sha: "merged" });
    expect(request.mock.calls.map(([call]) => call.op)).toEqual(
      holdsPr ? ["gh.prMerge"] : ["gh.prGet", "gh.prMerge"],
    );
    expect(request.mock.lastCall?.[0].params).toEqual({ ...args, method });
  });

  it("keeps merge metadata across a Ready for review response", () => {
    const url = "https://github.com/example/repo/pull/42";
    const previous = { url, number: 42, canMerge: false, allowedMergeMethods: ["rebase"], baseRepositoryPrivate: true } as PR;
    const response = { url, number: 42, state: "ready" } as PR;
    expect(preservePrMergeCapabilities(response, previous)).toMatchObject({
      state: "ready", canMerge: false, allowedMergeMethods: ["rebase"], baseRepositoryPrivate: true,
    });
    expect(preservePrMergeCapabilities({ ...response, url: "other" }, previous).canMerge).toBeUndefined();
  });
  it("preserves ordinary Local fetch and forwards explicit cloud history recovery with its guard result", async () => {
    const request = vi.fn().mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { summary: "" } });
    setActiveBridge({ request } as unknown as RuntimeClient);
    expect(await gitFetch({ workspaceId: "local-worktree" })).toEqual({ summary: "" });
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ op: "git.fetch", params: { workspaceId: "local-worktree" } }), 60_000);
    request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: { summary: "", historyLimited: true } });
    expect(await gitFetch({ workspaceId: "cloud-workspace", unshallow: true })).toEqual({ summary: "", historyLimited: true });
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ op: "git.fetch", params: { workspaceId: "cloud-workspace", unshallow: true } }), 90_000);
  });

  it("preserves the Local Git status payload and response without cloud fields", async () => {
    const result = { staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null, ahead: null, behind: null, upstream: null };
    const request = vi.fn().mockResolvedValue({ type: "WORKSPACE_RESPONSE", result });
    setActiveBridge({ request } as unknown as RuntimeClient);
    expect(await gitStatus("local-worktree")).toEqual(result);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "git.status", params: { workspaceId: "local-worktree" } }), expect.any(Number));
  });

  it("rejects transport absence instead of publishing synthetic empty data", async () => {
    setActiveBridge(null);

    await expect(gitStatus("workspace-a")).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
    await expect(
      gitDiff({ workspaceId: "workspace-a", mode: "worktree-vs-head" }),
    ).rejects.toThrow(/not connected to the Zeros engine/i);
    await expect(workspaceList()).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
    await expect(turnsList("workspace-a")).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
    await expect(
      turnDiff({ chatId: "chat-a", turnId: "turn-a" }),
    ).rejects.toThrow(/not connected to the Zeros engine/i);
    await expect(
      ghPrGet({ workspaceId: "workspace-a", prNumber: 42 }),
    ).rejects.toThrow(/not connected to the Zeros engine/i);
    await expect(listWorkspaceFiles("/worktree-a")).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
    await expect(
      listWorkspaceMentionPaths("/worktree-a", "rollout"),
    ).rejects.toThrow(/not connected to the Zeros engine/i);
    await expect(
      readWorkspaceFile("/worktree-a", "src/app.ts"),
    ).rejects.toThrow(/not connected to the Zeros engine/i);
    await expect(windowMessages("chat-a", 100)).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
    await expect(dbChatSnapshot()).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
    await expect(dbHead()).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
  });

  it("never reports a disconnected mutation as successful", async () => {
    setActiveBridge(null);
    await expect(
      gitStage({ workspaceId: "workspace-a", paths: ["src/app.ts"] }),
    ).rejects.toThrow(/not connected to the Zeros engine/i);
    await expect(
      writeWorkspaceFile("/worktree-a", "src/app.ts", "updated"),
    ).rejects.toThrow(/not connected to the Zeros engine/i);
    await expect(clearChat("chat-a")).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
    await expect(dbReplaceAllChats([])).rejects.toThrow(
      /not connected to the Zeros engine/i,
    );
  });

  it("requests inclusive, query-filtered mentions over the local bridge", async () => {
    const request = vi.fn().mockImplementation(async (message) => ({
      type: "WORKSPACE_RESPONSE",
      result:
        message.op === "workspace.list"
          ? { workspaces: [] }
          : {
              files: [".context/rollout.jsonl", ".empty/"],
            },
    }));
    setActiveBridge({ request } as unknown as RuntimeClient);
    expect(
      await listWorkspaceMentionPaths(
        "/mention-local",
        "rollout",
        "mention-revision",
      ),
    ).toEqual([".context/rollout.jsonl", ".empty/"]);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        op: "file.tree",
        params: {
          workspaceId: "/mention-local",
          limit: 64,
          query: "rollout",
          includeIgnored: true,
          mentionRevision: "mention-revision",
        },
      }),
      expect.any(Number),
    );
  });

  it("keeps ordinary mentions available when a remote engine refuses ignored-path access", async () => {
    const request = vi.fn().mockImplementation(async (message) => {
      if (message.params?.includeIgnored)
        return {
          type: "WORKSPACE_ERROR",
          op: "file.tree",
          code: "REMOTE_RESTRICTED",
          message: "local only",
        };
      return {
        type: "WORKSPACE_RESPONSE",
        result:
          message.op === "workspace.list"
            ? { workspaces: [] }
            : { files: ["src/remote.ts"] },
      };
    });
    setActiveBridge({ request } as unknown as RuntimeClient);
    expect(
      await listWorkspaceMentionPaths("/mention-remote", "remote"),
    ).toEqual(["src/remote.ts"]);
  });

  it("does not turn a failed terminal registry read into zero terminals", async () => {
    const request = vi.fn().mockRejectedValue(new Error("engine reconnecting"));
    setActiveBridge({ request } as unknown as RuntimeClient);

    await expect(ptyTerminals("workspace-a")).resolves.toBeNull();
    expect(request).toHaveBeenCalledOnce();
  });

  it("makes generic workspace lists code-only unless a Design surface opts in", async () => {
    const code = {
      id: "code",
      kind: "code",
      repoSlug: "zeros",
    } as Workspace;
    const design = {
      id: "design",
      kind: "design",
      repoSlug: "zeros",
    } as Workspace;
    const request = vi.fn().mockResolvedValue({
      type: "WORKSPACE_RESPONSE",
      op: "workspace.list",
      result: { workspaces: [code, design] },
    });
    setActiveBridge({ request } as unknown as RuntimeClient);

    await expect(workspaceList()).resolves.toEqual([code]);
    await expect(workspaceList({ includeDesign: true })).resolves.toEqual([
      code,
      design,
    ]);
    expect(request.mock.calls[1]?.[0]?.params).not.toHaveProperty(
      "includeDesign",
    );
  });
});
