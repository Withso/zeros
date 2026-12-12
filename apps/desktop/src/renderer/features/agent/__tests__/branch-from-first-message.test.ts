import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import type { Workspace } from "../../../platform/git";
import {
  isFirstChatMessage,
  nameBranchFromFirstMessage,
  nameBranchFromFirstMessageEnabled,
  resetBranchFromFirstMessageForTests,
  type BranchFromFirstMessageDeps,
} from "../branch-from-first-message";

const ORG = "11111111-1111-4111-8111-111111111111";
const CLOUD_ID = "abcdef12-2222-4222-8222-222222222222";
const CLOUD = `cloud://${ORG}/${CLOUD_ID}`;
const LOCAL = "/Users/me/zeros/repo/w-310";

const user = (id: string, extra: Partial<AgentMessage> = {}) =>
  ({ id, kind: "text", role: "user", text: "hello", createdAt: 1, ...extra }) as AgentMessage;

function deps(overrides: Partial<BranchFromFirstMessageDeps> = {}): BranchFromFirstMessageDeps & {
  [K in "proposeLocal" | "rename" | "refreshed"]: ReturnType<typeof vi.fn>;
} {
  return {
    enabled: async () => true,
    localWorkspace: () => ({ id: "ws_1", path: LOCAL, number: 310, placement: "local", branch: "arun/w-310" }) as Workspace,
    cloudReady: async () => ({ workspaceId: CLOUD_ID }),
    checkedOutBranch: async () => "zeros/repo-abcdef12",
    wait: async () => {},
    ...overrides,
    proposeLocal: vi.fn(async () => ({ renamed: true, branch: "arun/fix-login-redirect-loop" })),
    rename: vi.fn(async () => "zeros/fix-login-redirect-loop"),
    refreshed: vi.fn(),
  } as never;
}

beforeEach(() => resetBranchFromFirstMessageForTests());

describe("the setting", () => {
  it("is off unless set to true", () => {
    expect(nameBranchFromFirstMessageEnabled(undefined)).toBe(false);
    expect(nameBranchFromFirstMessageEnabled({ git: {} })).toBe(false);
    expect(nameBranchFromFirstMessageEnabled({ git: { name_branch_from_first_message: "true" } })).toBe(false);
    expect(nameBranchFromFirstMessageEnabled({ git: { name_branch_from_first_message: true } })).toBe(true);
  });
});

describe("a chat's first message", () => {
  it("is the first send of an unnamed chat", () => {
    expect(isFirstChatMessage({ messages: [], chatTitle: "Untitled", text: "Fix the login" })).toBe(true);
    expect(isFirstChatMessage({ messages: undefined, chatTitle: undefined, text: "Fix the login" })).toBe(true);
    // A queued copy of this very message is not an earlier send.
    expect(isFirstChatMessage({ messages: [user("q", { queued: true })], chatTitle: "New chat", text: "Fix the login" })).toBe(true);
  });

  it("is not a later message, an automatic action or a handoff", () => {
    expect(isFirstChatMessage({ messages: [user("a")], chatTitle: "Untitled", text: "Fix the login" })).toBe(false);
    expect(isFirstChatMessage({ messages: [], chatTitle: "Fix login", text: "Fix the login" })).toBe(false);
    expect(isFirstChatMessage({ messages: [], chatTitle: "Untitled", text: "Create a PR", autoAction: "create-pr" })).toBe(false);
    expect(isFirstChatMessage({ messages: [], chatTitle: "Untitled", text: "<context_handoff>…" })).toBe(false);
  });
});

describe("Local", () => {
  it("asks the engine once per workspace and refreshes after a rename", async () => {
    const d = deps();
    await nameBranchFromFirstMessage({ folder: LOCAL, prompt: "Fix the login redirect loop" }, d);
    await nameBranchFromFirstMessage({ folder: LOCAL, prompt: "Something else entirely" }, d);
    expect(d.proposeLocal).toHaveBeenCalledTimes(1);
    expect(d.proposeLocal).toHaveBeenCalledWith({ workspaceId: "ws_1", prompt: "Fix the login redirect loop" });
    expect(d.refreshed).toHaveBeenCalledWith(LOCAL, "ws_1", false);
  });

  it("does nothing with the setting off", async () => {
    const d = deps({ enabled: async () => false });
    await nameBranchFromFirstMessage({ folder: LOCAL, prompt: "Fix the login redirect loop" }, d);
    expect(d.proposeLocal).not.toHaveBeenCalled();
  });

  it("skips a folder without a numbered workspace and a prompt without keywords", async () => {
    const d = deps({ localWorkspace: () => ({ id: "ws_2", path: LOCAL, number: null, branch: "feature" }) as Workspace });
    await nameBranchFromFirstMessage({ folder: LOCAL, prompt: "Fix the login redirect loop" }, d);
    const e = deps();
    await nameBranchFromFirstMessage({ folder: LOCAL, prompt: "?? !!" }, e);
    expect(d.proposeLocal).not.toHaveBeenCalled();
    expect(e.proposeLocal).not.toHaveBeenCalled();
  });

  it("swallows a failure: the numbered name stays", async () => {
    const d = deps();
    d.proposeLocal.mockRejectedValueOnce(new Error("engine offline"));
    await expect(nameBranchFromFirstMessage({ folder: LOCAL, prompt: "Fix the login" }, d)).resolves.toBeUndefined();
    expect(d.refreshed).not.toHaveBeenCalled();
  });
});

describe("cloud", () => {
  it("renames the control plane's branch through the worker, refusing a pushed one there", async () => {
    const d = deps();
    await nameBranchFromFirstMessage({ folder: CLOUD, prompt: "Fix the login redirect loop" }, d);
    expect(d.rename).toHaveBeenCalledWith({
      workspaceId: CLOUD,
      newName: "fix-login-redirect-loop",
      expectedBranch: "zeros/repo-abcdef12",
      unpublishedOnly: true,
    });
    expect(d.refreshed).toHaveBeenCalledWith(CLOUD, CLOUD, true);
    await nameBranchFromFirstMessage({ folder: CLOUD, prompt: "Again" }, d);
    expect(d.rename).toHaveBeenCalledTimes(1);
  });

  it("keeps a continued or renamed branch", async () => {
    const d = deps({ checkedOutBranch: async () => "feature/login" });
    await nameBranchFromFirstMessage({ folder: CLOUD, prompt: "Fix the login redirect loop" }, d);
    expect(d.rename).not.toHaveBeenCalled();
  });

  it("gives up when the workspace never runs, or has a pull request", async () => {
    const d = deps({ cloudReady: async () => null });
    await nameBranchFromFirstMessage({ folder: CLOUD, prompt: "Fix the login redirect loop" }, d);
    expect(d.rename).not.toHaveBeenCalled();
  });
});
