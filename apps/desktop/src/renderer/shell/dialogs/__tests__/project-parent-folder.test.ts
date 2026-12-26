// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  clone: vi.fn(),
  init: vi.fn(),
  inspect: vi.fn(),
  pick: vi.fn(),
}));
vi.mock("../../../features/team/team-store", async (original) => ({
  ...(await original<typeof import("../../../features/team/team-store")>()),
  useActiveOrganization: () => null,
  getActiveOrganizationSnapshot: () => null,
  useTeams: () => ({ me: null }),
}));
vi.mock("../../../features/team/cloud-workspace-pause", () => ({ useOrganizationCloudPaused: () => false }));
vi.mock("../../../platform/git", async (original) => ({
  ...(await original<typeof import("../../../platform/git")>()),
  workspaceClone: s.clone,
  workspaceInitRepo: s.init,
  workspaceInspectFolder: s.inspect,
  dialogPickFolder: s.pick,
}));
vi.mock("../../../state/use-projects", async (original) => ({
  ...(await original<typeof import("../../../state/use-projects")>()),
  notifyProjectsChanged: vi.fn(),
  notifyWorkspacesChanged: vi.fn(),
}));
vi.mock("../../../state/projects-store", async (original) => ({
  ...(await original<typeof import("../../../state/projects-store")>()),
  upsertProject: vi.fn(),
}));

import { getSetting, setSetting } from "../../../platform/settings";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { OpenGithubProjectDialog } from "../open-github-project";
import { QuickStartDialog } from "../quick-start";

const KEY = "project-parent-folder-v1";
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  s.clone.mockReset().mockResolvedValue({ repoRoot: "/code/zeros" });
  s.init.mockReset().mockResolvedValue({ repoRoot: "/code/new-app" });
  s.inspect.mockReset().mockResolvedValue({ isRepo: false });
  s.pick.mockReset().mockResolvedValue("/code");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

const show = (dialog: ReactElement) =>
  act(async () => root.render(createElement(TooltipProvider, null, dialog)));
const create = (open = true) => show(createElement(QuickStartDialog, { open, onOpenChange: () => {} }));
const github = (open = true) => show(createElement(OpenGithubProjectDialog, {
  open, onOpenChange: () => {}, initialUrl: "https://github.com/acme/zeros",
}));
const field = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(item => item.textContent?.trim().startsWith(label))!;
const click = (label: string) => act(async () => button(label).click());
function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the parent folder for new projects", () => {
  it("starts empty the first time", async () => {
    await create();
    expect(field("qs-parent")).toBe("");
    expect(s.inspect).not.toHaveBeenCalled();
  });

  it("is filled in for both dialogs after a project is created", async () => {
    await create();
    type("qs-name", "new-app");
    await click("Browse");
    await click("Create");
    await create(false);
    await create();
    expect(field("qs-parent")).toBe("/code");
    await create(false);
    await github();
    expect(field("og-parent")).toBe("/code");
    expect(button("Clone").disabled).toBe(false);
  });

  it("is filled in after a clone, and the last folder wins", async () => {
    setSetting(KEY, "/old");
    await github();
    expect(field("og-parent")).toBe("/old");
    await click("Browse");
    await click("Clone");
    expect(s.clone).toHaveBeenCalledWith({ url: "https://github.com/acme/zeros", parentFolder: "/code" });
    expect(getSetting(KEY, "")).toBe("/code");
  });

  it("keeps the old folder after Cancel or a failure", async () => {
    setSetting(KEY, "/old");
    s.init.mockRejectedValue(new Error("no space"));
    await create();
    type("qs-name", "new-app");
    await click("Browse");
    await click("Create");
    await click("Cancel");
    expect(getSetting(KEY, "")).toBe("/old");
  });

  it("is empty when the folder is gone, without touching what was typed since", async () => {
    setSetting(KEY, "/gone");
    s.inspect.mockRejectedValue(new Error("no such folder"));
    await create();
    expect(field("qs-parent")).toBe("");

    let fail!: (error: Error) => void;
    s.inspect.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    await create(false);
    await create();
    expect(field("qs-parent")).toBe("/gone");
    type("qs-parent", "/typed");
    await act(async () => fail(new Error("no such folder")));
    expect(field("qs-parent")).toBe("/typed");
  });

  it.each([null, 7, "code", { path: "/code" }])("ignores a damaged setting: %j", async (saved) => {
    setSetting(KEY, saved);
    await create();
    expect(field("qs-parent")).toBe("");
  });
});
