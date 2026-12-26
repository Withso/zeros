import { beforeEach, describe, expect, it, vi } from "vitest";

const git = vi.hoisted(() => ({
  gitCreateBranchFrom: vi.fn(),
  gitFetch: vi.fn(),
  gitListBranches: vi.fn(),
  gitListRemoteBranches: vi.fn(),
  workspaceContinueOnNewBranch: vi.fn(),
}));
const deliver = vi.hoisted(() => vi.fn());
vi.mock(import("../../../platform/git"), async (importOriginal) => ({ ...(await importOriginal()), ...git }));
vi.mock("../../../features/agent/composer-text-attachment-delivery", () => ({
  deliverTextAttachmentToChat: deliver,
}));

import type { ChatThread } from "../../../state/store";
import {
  buildContinueNote,
  canContinueOnNewBranch,
  continueWorkspaceOnNewBranch,
  nextContinueBranchName,
  pickContinueNoteChat,
  stageContinueNote,
} from "../continue-on-new-branch";

const CLOUD = "cloud://org-1/ws-1";
const chat = (over: Partial<ChatThread>): ChatThread =>
  ({ id: "c", folder: "/repo/.zeros/a", kind: "chat", agentId: "claude", createdAt: 1, updatedAt: 1, ...over }) as ChatThread;

beforeEach(() => {
  for (const fn of Object.values(git)) fn.mockReset();
  deliver.mockReset();
});

describe("buildContinueNote", () => {
  it("names the merged PR, the new branch and its start commit", () => {
    const note = buildContinueNote({
      previousBranch: "zeros/a", branch: "zeros/a-2", baseBranch: "main", mergedPr: 42,
      startCommit: "0123456789abcdef0123456789abcdef01234567", conflicts: [],
    });
    expect(note).toContain("PR #42 was merged into main.");
    expect(note).toContain("Now on zeros/a-2, started from main at 0123456.");
    expect(note).toContain("zeros/a is kept");
    expect(note).not.toContain("conflict");
  });

  it("lists conflicted files and omits a PR that is not known", () => {
    const note = buildContinueNote({
      previousBranch: "a", branch: "a-2", baseBranch: "main", conflicts: ["src/x.ts", "README.md"],
    });
    expect(note).not.toContain("PR #");
    expect(note).toContain("Now on a-2, started from main.");
    expect(note).toContain("conflict in: src/x.ts, README.md");
  });
});

describe("pickContinueNoteChat", () => {
  const root = "/repo/.zeros/a";
  it("prefers the active chat when it belongs to the workspace", () => {
    const chats = [chat({ id: "old", updatedAt: 1 }), chat({ id: "new", updatedAt: 9 })];
    expect(pickContinueNoteChat(chats, "old", root)).toBe("old");
  });

  it("falls back to the workspace's latest agent chat", () => {
    const chats = [
      chat({ id: "other", folder: "/repo/.zeros/b", updatedAt: 99 }),
      chat({ id: "term", kind: "terminal", updatedAt: 50 }),
      chat({ id: "gone", archived: true, updatedAt: 40 }),
      chat({ id: "mine", updatedAt: 5 }),
    ];
    expect(pickContinueNoteChat(chats, "other", root)).toBe("mine");
    expect(pickContinueNoteChat([], null, root)).toBeNull();
  });

  it("finds the project's chat for one repository of a workspace of several", () => {
    const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const chats = [chat({ id: "project", folder: project }), chat({ id: "other", folder: project.replace(/2$/, "3"), updatedAt: 9 })];
    expect(pickContinueNoteChat(chats, null, `${project}/web`)).toBe("project");
  });
});

describe("stageContinueNote", () => {
  it("delivers one keyed pill to the workspace's chat, and skips without a chat", () => {
    const state = { chats: [chat({ id: "c1" })], activeChatId: null };
    const input = { previousBranch: "a", branch: "a-2", baseBranch: "main", conflicts: [] };
    expect(stageContinueNote({ id: "w1", path: "/repo/.zeros/a" }, input, state)).toBe(true);
    expect(deliver).toHaveBeenCalledWith("c1", expect.objectContaining({ sourceKey: "continue-note:w1", label: "On a-2" }));
    expect(stageContinueNote({ id: "w2", path: "/repo/.zeros/z" }, input, state)).toBe(false);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("names the repository that moved in a workspace of several", () => {
    const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const moved = { previousBranch: "zeros/a", branch: "zeros/a-2", baseBranch: "main", conflicts: [] };
    const state = { chats: [chat({ id: "project", folder: project })], activeChatId: null };
    const first = (path: string) => { deliver.mockClear(); stageContinueNote({ id: path, path }, moved, state); return deliver.mock.calls[0]![1].text.split("\n")[0]; };
    expect(first(`${project}/web`)).toBe("The repository in `web/` moved to a new branch.");
    expect(first(project)).toBe("This workspace moved to a new branch.");
  });
});

describe("nextContinueBranchName", () => {
  it("numbers from the branch stem past taken names", () => {
    expect(nextContinueBranchName("zeros/fix-abc12345", [])).toBe("zeros/fix-abc12345-2");
    expect(nextContinueBranchName("zeros/w-4", ["zeros/w-4"])).toBe("zeros/w-4-2");
    expect(nextContinueBranchName("zeros/w-4-2", ["zeros/w-4", "zeros/w-4-2", "zeros/w-4-3"])).toBe("zeros/w-4-4");
  });
});

describe("continueWorkspaceOnNewBranch", () => {
  it("uses the engine operation for a Local workspace", async () => {
    git.workspaceContinueOnNewBranch.mockResolvedValue({ branch: "zeros/b", startCommit: "abc" });
    const res = await continueWorkspaceOnNewBranch(
      { id: "w", path: "/repo/.zeros/a", branch: "zeros/a", baseBranch: "main" },
      { mergedSha: "f".repeat(40) },
    );
    expect(git.workspaceContinueOnNewBranch).toHaveBeenCalledWith({ workspaceId: "w", baseBranch: "main", mergedSha: "f".repeat(40) });
    expect(res).toEqual({ branch: "zeros/b", conflicts: [], startCommit: "abc" });
    expect(git.gitFetch).not.toHaveBeenCalled();
  });

  it("fetches and switches a cloud workspace to a fresh branch at the target's tip", async () => {
    git.gitFetch.mockResolvedValue({ summary: "" });
    git.gitListRemoteBranches.mockResolvedValue([{ name: "main", tipSha: "tip" }, { name: "feat-2", tipSha: "x" }]);
    git.gitListBranches.mockResolvedValue([{ name: "feat", tipSha: "y" }]);
    // feat-2 exists remotely, so the next free name is feat-3.
    git.gitCreateBranchFrom.mockResolvedValue(undefined);
    const res = await continueWorkspaceOnNewBranch({ id: CLOUD, path: CLOUD, branch: "feat", baseBranch: "main" });
    expect(git.gitCreateBranchFrom).toHaveBeenCalledWith({ workspaceId: CLOUD, sourceBranch: "tip", newBranchName: "feat-3" });
    expect(res).toEqual({ branch: "feat-3", conflicts: [], startCommit: "tip" });
    expect(git.workspaceContinueOnNewBranch).not.toHaveBeenCalled();
  });

  it("refuses a cloud target that is missing or the current branch", async () => {
    await expect(continueWorkspaceOnNewBranch({ id: CLOUD, path: CLOUD, branch: "main", baseBranch: "main" })).rejects.toThrow();
    git.gitFetch.mockResolvedValue({ summary: "" });
    git.gitListRemoteBranches.mockResolvedValue([]);
    git.gitListBranches.mockResolvedValue([]);
    await expect(continueWorkspaceOnNewBranch({ id: CLOUD, path: CLOUD, branch: "feat", baseBranch: "main" })).rejects.toThrow(/Couldn't find main/);
    expect(git.gitCreateBranchFrom).not.toHaveBeenCalled();
  });
});

describe("canContinueOnNewBranch", () => {
  it("allows Local and single-repository cloud workspaces", () => {
    expect(canContinueOnNewBranch({ path: "/repo/.zeros/a" })).toBe(true);
    expect(canContinueOnNewBranch({ path: CLOUD })).toBe(true);
    expect(canContinueOnNewBranch({ path: CLOUD, repositories: [{}, {}] as never })).toBe(false);
  });
});
