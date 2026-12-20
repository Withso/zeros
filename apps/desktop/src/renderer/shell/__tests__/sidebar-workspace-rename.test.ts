// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";

const mocks = vi.hoisted(() => ({
  native: true,
  access: true,
  workspaceRename: vi.fn(),
  commitWorkspaceTitle: vi.fn(),
  renameShared: vi.fn(),
  toastError: vi.fn(),
  items: [] as Array<{ label: string; onSelect?: () => void }>,
  closeAutoFocus: undefined as undefined | ((event: Event) => void),
}));
vi.mock("../../platform/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/runtime")>(),
  useNativeRuntime: () => ({ ready: mocks.native }),
}));
vi.mock("../../platform/git", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/git")>(),
  workspaceRename: mocks.workspaceRename,
}));
vi.mock("../../state/use-projects", () => ({ commitWorkspaceTitle: mocks.commitWorkspaceTitle, notifyWorkspacesChanged: vi.fn() }));
vi.mock("../../state/team-sharing-actions", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../state/team-sharing-actions")>(),
  renameSharedCloudWorkspace: mocks.renameShared,
}));
vi.mock("../../features/team/cloud-workspace-account-access", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../features/team/cloud-workspace-account-access")>(),
  hasCloudWorkspaceAccountAccess: () => mocks.access,
}));
vi.mock("../../shared/ui/primitives/elements", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/ui/primitives/elements")>(),
  toast: { error: mocks.toastError, success: vi.fn() },
}));
vi.mock("../../state/local-link-actions", () => ({ copyLocalLink: vi.fn(), useCanCopyLocalLink: () => false }));
vi.mock("../../state/cloud-workspace-link-actions", () => ({ copyCloudWorkspaceLink: vi.fn(), useCanCopyCloudWorkspaceLink: () => false }));
vi.mock("../../state/pending-workspaces", () => ({ useWorkspaceArchiving: () => false }));
vi.mock("../../shared/ui/primitives/context-menu", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return {
    ContextMenu: pass, ContextMenuTrigger: pass, ContextMenuSub: pass,
    ContextMenuSubContent: () => null, ContextMenuSubTrigger: pass, ContextMenuSeparator: () => null,
    ContextMenuContent: ({ children, onCloseAutoFocus }: { children: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => {
      mocks.closeAutoFocus = onCloseAutoFocus;
      return children;
    },
    ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => {
      const label = [children].flat(3).map(child => (child as { props?: { children?: unknown } })?.props?.children)
        .find((text): text is string => typeof text === "string") ?? "";
      mocks.items.push({ label, onSelect });
      return createElement("div", { role: "menuitem" }, children);
    },
  };
});

import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog } from "../../state/cloud-workspace-catalog";
import { WorkspaceContextMenu } from "../../shared/ui/workspace-context-menu";
import { WorkspaceNameInput } from "../conversation/workspace-title";
import { useWorkspaceRename } from "../use-workspace-rename";

const organizationId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const cloudPath = `cloud://${organizationId}/${workspaceId}`;

function cloudDoc(canManage: boolean, version = 1): CloudWorkspaceDocument {
  return {
    id: workspaceId, organizationId, teamId: organizationId, name: "cloud-one", createdBy: "55555555-5555-4555-8555-555555555555", placement: "cloud",
    status: "ready", version, error: null, createdAt: "2026-09-26T00:00:00Z", updatedAt: `2026-09-26T00:0${version}:00Z`, deletedAt: null,
    capabilities: { canWrite: true, canManage, canStart: false, startUnavailableReason: null },
    repository: { forge: "github.com", owner: "example", name: "cloud-one", revision: "refs/heads/main" },
    generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: "ready", lastObservedAt: null },
  } as CloudWorkspaceDocument;
}

const localWorkspace = { id: "w-local", repoSlug: "example/repo", path: "/repo/.zeros/worktrees/fix", branch: "fix", title: "Fix sign in", status: "in_progress" } as unknown as Workspace;
const folderWorkspace = { ...localWorkspace, id: "local:/repo", path: "/repo" } as Workspace;
const cloudWorkspace = { ...localWorkspace, id: workspaceId, path: cloudPath } as Workspace;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let rename: ((name: string) => Promise<void>) | undefined;
function Probe({ workspace }: { workspace: Workspace }) {
  rename = useWorkspaceRename(workspace);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearCloudWorkspaceCatalog();
  mocks.native = true;
  mocks.access = true;
  mocks.items = [];
  mocks.closeAutoFocus = undefined;
  mocks.workspaceRename.mockReset().mockImplementation(async (_id: string, name: string) => name);
  mocks.commitWorkspaceTitle.mockReset();
  mocks.renameShared.mockReset().mockResolvedValue(undefined);
  mocks.toastError.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearCloudWorkspaceCatalog();
  vi.unstubAllGlobals();
});

describe("who may rename a workspace from its sidebar row", () => {
  it("renames a Local workspace through the Local engine and updates its row", async () => {
    await act(async () => root.render(createElement(Probe, { workspace: localWorkspace })));
    expect(rename).toBeTypeOf("function");
    await act(async () => rename!("Fix login"));
    expect(mocks.workspaceRename).toHaveBeenCalledExactlyOnceWith("w-local", "Fix login");
    expect(mocks.commitWorkspaceTitle).toHaveBeenCalledExactlyOnceWith("w-local", "example/repo", "Fix login");
  });

  it("never offers it for a repository's own folder or before the Local engine is ready", async () => {
    await act(async () => root.render(createElement(Probe, { workspace: folderWorkspace })));
    expect(rename).toBeUndefined();
    mocks.native = false;
    await act(async () => root.render(createElement(Probe, { workspace: localWorkspace })));
    expect(rename).toBeUndefined();
  });

  it("renames a cloud workspace through the control plane only for someone who can manage it", async () => {
    acceptCloudWorkspaceDocument(cloudDoc(true));
    await act(async () => root.render(createElement(Probe, { workspace: cloudWorkspace })));
    expect(rename).toBeTypeOf("function");
    await act(async () => rename!("Fix login"));
    expect(mocks.renameShared).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId, workspaceId }), "Fix login");
    expect(mocks.workspaceRename).not.toHaveBeenCalled();
    // A reader, or a teammate without manage rights, keeps today's permissions.
    await act(async () => acceptCloudWorkspaceDocument(cloudDoc(false, 2)));
    expect(rename).toBeUndefined();
  });

  it("follows the account's cloud access and an unknown cloud workspace", async () => {
    await act(async () => root.render(createElement(Probe, { workspace: cloudWorkspace })));
    expect(rename).toBeUndefined();
    acceptCloudWorkspaceDocument(cloudDoc(true));
    mocks.access = false;
    await act(async () => root.render(createElement(Probe, { workspace: { ...cloudWorkspace } })));
    expect(rename).toBeUndefined();
  });
});

describe("the workspace menu's Rename…", () => {
  function menu(onRename?: () => void, workspace = localWorkspace) {
    act(() => root.render(createElement(WorkspaceContextMenu, { workspace, onRename, children: createElement("div") })));
  }

  it("is offered only with a rename action and starts it once the menu has closed", () => {
    const onRename = vi.fn();
    menu(onRename);
    const item = mocks.items.find(entry => entry.label === "Rename…");
    expect(item).toBeDefined();
    act(() => item!.onSelect!());
    expect(onRename).not.toHaveBeenCalled();
    const close = new Event("focus", { cancelable: true });
    act(() => mocks.closeAutoFocus!(close));
    expect(onRename).toHaveBeenCalledOnce();
    // The field keeps focus instead of the row the menu would return it to.
    expect(close.defaultPrevented).toBe(true);
    const plainClose = new Event("focus", { cancelable: true });
    act(() => mocks.closeAutoFocus!(plainClose));
    expect(onRename).toHaveBeenCalledOnce();
    expect(plainClose.defaultPrevented).toBe(false);
  });

  it("is absent without a rename action and for a repository's own folder", () => {
    menu(undefined);
    expect(mocks.items.map(entry => entry.label)).not.toContain("Rename…");
    mocks.items = [];
    menu(vi.fn(), folderWorkspace);
    expect(mocks.items.map(entry => entry.label)).not.toContain("Rename…");
  });
});

describe("the row's name field", () => {
  function field(onRename: (name: string) => Promise<void>, onDone = vi.fn()) {
    act(() => root.render(createElement(WorkspaceNameInput, { title: "Fix sign in", onRename, onDone })));
    return { input: host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')!, onDone };
  }
  function type(input: HTMLInputElement, text: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const key = (input: HTMLInputElement, name: string) =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));

  it("starts from the current name and commits the checked name on Enter", async () => {
    const onRename = vi.fn(async (_name: string) => {});
    const { input, onDone } = field(onRename);
    expect(input.value).toBe("Fix sign in");
    type(input, "  Fix login  ");
    await act(async () => { key(input, "Enter"); });
    expect(onRename.mock.calls).toEqual([["Fix login"]]);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("cancels on Escape and refuses a name the details card refuses", async () => {
    const onRename = vi.fn(async (_name: string) => {});
    const first = field(onRename);
    type(first.input, "Something else");
    act(() => { key(first.input, "Escape"); });
    expect(first.onDone).toHaveBeenCalledOnce();
    expect(onRename).not.toHaveBeenCalled();
    const second = field(onRename);
    type(second.input, "a\u0000b");
    await act(async () => { key(second.input, "Enter"); });
    expect(onRename).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't rename workspace", expect.anything());
  });

  it("reports a failed rename like the details card", async () => {
    const { input, onDone } = field(async () => { throw new Error("Name is taken"); });
    type(input, "Fix login");
    await act(async () => { key(input, "Enter"); });
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't rename workspace", { description: "Name is taken" });
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("the sidebar row's wiring", () => {
  it("offers Rename… with the row's own rename rules and edits the name in place", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const row = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/shell/sidebar-workspace-row.tsx"), "utf8");
    expect(row).toContain("const rename = useWorkspaceRename(workspace);");
    expect(row).toContain("onRename={rename && !archiving && !modeSwitching ? () => { preview.close(); setRenaming(true); } : undefined}");
    expect(row).toMatch(/\{editingName && \(\s*<WorkspaceNameInput\s+title=\{label\}\s+onRename=\{rename\}/);
    // While editing, clicks in the field never open the workspace and hover never opens its card.
    expect(row).toContain("if (!surfaceActive || archiving || editingName) return;");
    expect(row.match(/if \(editingName\) return;/g)).toHaveLength(2);
  });
});
