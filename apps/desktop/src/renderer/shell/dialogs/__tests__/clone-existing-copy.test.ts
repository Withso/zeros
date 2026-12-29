// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clone: vi.fn(), list: vi.fn(async () => [] as Array<{ url: string; parentFolder: string; resumeId: string }>),
  organization: null as { id: string; workspaceCapabilities: { cloud: boolean; local: boolean } } | null,
  inspect: vi.fn(),
  pick: vi.fn(async () => "/code"),
  toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn(), dismiss: vi.fn(), isShown: vi.fn() }),
}));
vi.mock("../../../features/team/team-store", async (original) => ({
  ...(await original<typeof import("../../../features/team/team-store")>()),
  useActiveOrganization: () => mocks.organization,
  getActiveOrganizationSnapshot: () => null,
  useTeams: () => ({ me: null }),
}));
vi.mock("../../../features/team/cloud-workspace-pause", () => ({ useOrganizationCloudPaused: () => false }));
vi.mock("../../../platform/git", async (original) => ({
  ...(await original<typeof import("../../../platform/git")>()),
  workspaceClone: mocks.clone,
  listWorkspaceClones: mocks.list,
  workspaceInspectFolder: mocks.inspect,
  dialogPickFolder: mocks.pick,
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...(await original<typeof import("../../../shared/ui/primitives/elements")>()),
  toast: mocks.toast,
}));

import { OpenGithubProjectDialog } from "../open-github-project";
import { sameRepository } from "../clone-error-guidance";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

const exists = Object.assign(new Error("A folder already exists at /code/zeros."), {
  code: "WORKSPACE_ALREADY_EXISTS",
  remediation: "Pick a different name (or remove the existing folder) before cloning.",
});
const repo = (originUrl: string | null, extra: object = {}) => ({
  isRepo: true, isWorktree: false, originUrl, branch: "main", sourceTool: "unknown",
  mainRoot: "/code/zeros", hasCommits: true, ...extra,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mocks.clone.mockRejectedValue(exists);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

async function clone(url: string) {
  const onCloned = vi.fn();
  const onOpenChange = vi.fn();
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(OpenGithubProjectDialog, {
      open: true, onOpenChange, onCloned, initialUrl: url,
    })));
  });
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find(item => item.textContent?.includes(label))!;
  await act(async () => button("Browse").click());
  await act(async () => button("Clone").click());
  return { onCloned, onOpenChange };
}

describe("cloning a repository that is already in the folder", () => {
  it("offers to open the existing copy of the same repository", async () => {
    mocks.inspect.mockResolvedValue(repo("git@github.com:Acme/Zeros.git"));
    const { onCloned, onOpenChange } = await clone("https://github.com/acme/zeros");
    expect(mocks.inspect).toHaveBeenCalledWith("/code/zeros");
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith("This repository is already cloned here", expect.objectContaining({
      description: "/code/zeros",
      action: expect.objectContaining({ label: "Open it" }),
    }));
    const [, options] = mocks.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    act(() => options.action.onClick());
    expect(onCloned).toHaveBeenCalledWith({ repoRoot: "/code/zeros" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([
    ["another repository", repo("https://github.com/acme/other")],
    ["a folder without a remote", repo(null)],
    ["a folder inside another repository", repo("https://github.com/acme/zeros", { mainRoot: "/code" })],
    ["a linked worktree", repo("https://github.com/acme/zeros", { isWorktree: true })],
  ])("keeps today's message for %s", async (_label, inspect) => {
    mocks.inspect.mockResolvedValue(inspect);
    await clone("https://github.com/acme/zeros");
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Couldn't clone repository: A folder already exists at /code/zeros.",
      { description: exists.remediation },
    );
  });
});

describe("sameRepository", () => {
  it("matches the same host, owner and name across URL forms", () => {
    expect(sameRepository("git@github.com:acme/zeros.git", "https://github.com/Acme/Zeros")).toBe(true);
    expect(sameRepository("https://www.github.com/acme/zeros.git", "ssh://git@ssh.github.com/acme/zeros")).toBe(true);
    expect(sameRepository("https://gitlab.com/acme/zeros", "https://github.com/acme/zeros")).toBe(false);
    expect(sameRepository("https://github.com/acme/zeros-2", "https://github.com/acme/zeros")).toBe(false);
    expect(sameRepository(null, "https://github.com/acme/zeros")).toBe(false);
  });
});

it("shows short background outcomes and opens only on request", async () => {
  let stop!: (error: Error) => void;
  mocks.clone.mockReturnValueOnce(new Promise((_resolve, reject) => { stop = reject; }))
    .mockResolvedValueOnce({ repoRoot: "/code/zeros" });
  const { onCloned, onOpenChange } = await clone("https://github.com/acme/zeros");
  await act(async () => root.render(createElement(TooltipProvider, null,
    createElement(OpenGithubProjectDialog, { open: false, onOpenChange, onCloned }))));
  await act(async () => stop(Object.assign(new Error("timeout"), { code: "CLONE_TIMEOUT" })));
  expect(mocks.toast.error).toHaveBeenCalledWith("Couldn’t clone zeros", expect.objectContaining({
    description: "No data for 60 seconds.", action: expect.objectContaining({ label: "Try again" }),
  }));
  await act(async () => mocks.toast.error.mock.calls[0][1].action.onClick());
  expect(mocks.toast.success).toHaveBeenCalledWith("zeros is ready", expect.objectContaining({
    action: expect.objectContaining({ label: "Open" }),
  }));
  const ready = mocks.toast.success.mock.calls[0][1];
  expect(ready.description).toBeUndefined();
  expect(onCloned).not.toHaveBeenCalled();
  act(() => ready.action.onClick());
  expect(onCloned).toHaveBeenCalledWith({ repoRoot: "/code/zeros" });
});

it.each([
  ["CLONE_DISK_FULL", "The disk is full."],
  ["CLONE_PERMISSION", "Zeros can’t write to this folder."],
  ["CLONE_TIMEOUT", "No data for 60 seconds."],
])("shows the short reason for %s in the dialog", async (code, description) => {
  mocks.clone.mockRejectedValueOnce({ code });
  await clone("https://github.com/acme/zeros");
  expect(mocks.toast.error).toHaveBeenCalledWith("Couldn't clone repository", expect.objectContaining({ description }));
});

it.each([
  ["CLONE_DISK_FULL", "The disk is full.", "Try again"],
  ["CLONE_PERMISSION", "Zeros can’t write to this folder.", "Try again"],
  ["NETWORK_ERROR", "Couldn't reach the repository host.", "Try again"],
  ["NOT_AUTHENTICATED", "GitHub refused your Zeros sign-in", "Open GitHub settings"],
])("keeps guidance for %s after closing", async (code, reason, label) => {
  let fail!: (reason: unknown) => void;
  mocks.clone.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
  const { onCloned, onOpenChange } = await clone("https://github.com/acme/zeros");
  await act(async () => root.render(createElement(TooltipProvider, null,
    createElement(OpenGithubProjectDialog, { open: false, onOpenChange, onCloned }))));
  await act(async () => fail({ code }));
  expect(mocks.toast.error).toHaveBeenCalledWith("Couldn’t clone zeros", expect.objectContaining({
    description: expect.stringContaining(reason), action: expect.objectContaining({ label }),
  }));
});


it("rejoins once on reload and keeps the ready action across organization switches", async () => {
  const onCloned = vi.fn();
  const render = () => act(async () => root.render(createElement(TooltipProvider, null,
    createElement(OpenGithubProjectDialog, { open: false, onOpenChange: vi.fn(), onCloned, local: true }))));
  let finish!: (result: { repoRoot: string }) => void;
  mocks.list.mockResolvedValueOnce([{ url: "https://github.com/acme/zeros", parentFolder: "/code", resumeId: "job" }]);
  mocks.clone.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await render();
  expect(mocks.clone).toHaveBeenCalledWith(expect.objectContaining({ resumeId: "job" }), expect.anything());
  mocks.organization = { id: "another", workspaceCapabilities: { cloud: true, local: true } };
  await render();
  mocks.organization = null;
  await render();
  expect(mocks.list).toHaveBeenCalledTimes(1);
  expect(mocks.clone).toHaveBeenCalledTimes(1);
  await act(async () => finish({ repoRoot: "/code/zeros" }));
  expect(mocks.toast.success).toHaveBeenCalledTimes(1);
  expect(onCloned).not.toHaveBeenCalled();
  act(() => mocks.toast.success.mock.calls[0][1].action.onClick());
  expect(onCloned).toHaveBeenCalledWith({ repoRoot: "/code/zeros" });
});
