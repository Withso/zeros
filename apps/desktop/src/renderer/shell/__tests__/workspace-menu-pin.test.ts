import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";

const mocks = vi.hoisted(() => ({
  items: [] as Array<{ label: string; onSelect?: () => void }>,
  doc: undefined as Record<string, unknown> | undefined,
  pin: vi.fn(async (_target: unknown, value: boolean) => value),
  toastError: vi.fn(),
}));
vi.mock("../../state/local-link-actions", () => ({ copyLocalLink: vi.fn(), useCanCopyLocalLink: () => false }));
vi.mock("../../state/cloud-workspace-link-actions", () => ({ copyCloudWorkspaceLink: vi.fn(), useCanCopyCloudWorkspaceLink: () => false }));
vi.mock("../../state/pending-workspaces", () => ({ useWorkspaceArchiving: () => false }));
vi.mock("../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn() }));
vi.mock("../../platform/team-sharing", () => ({ setCloudWorkspaceFollowing: vi.fn(), setCloudWorkspacePinned: mocks.pin }));
vi.mock("../../state/cloud-workspace-catalog", async original => ({
  ...await original<typeof import("../../state/cloud-workspace-catalog")>(),
  cloudWorkspaceDocument: () => mocks.doc,
  acceptCloudWorkspaceDocument: (doc: Record<string, unknown>) => { mocks.doc = doc; },
}));
vi.mock("../../shared/ui/primitives/elements", async original => ({
  ...await original<typeof import("../../shared/ui/primitives/elements")>(),
  toast: { error: mocks.toastError, success: vi.fn(), warning: vi.fn() },
}));
vi.mock("../../shared/ui/primitives/context-menu", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return {
    ContextMenu: pass, ContextMenuContent: pass, ContextMenuTrigger: pass, ContextMenuSub: pass,
    ContextMenuSubContent: () => null, ContextMenuSubTrigger: pass, ContextMenuSeparator: () => null,
    ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => {
      let label = renderToStaticMarkup(createElement("span", null, children)), previous;
      do { previous = label; label = label.replace(/<[^>]*>/g, ""); } while (label !== previous);
      mocks.items.push({ label, onSelect });
      return createElement("div", { role: "menuitem" }, children);
    },
  };
});

import { WorkspaceContextMenu } from "../../shared/ui/workspace-context-menu";
import { resetPinnedWorkspacesForTests } from "../../state/pinned-workspaces";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const local = { id: "ws_local", path: "/fixture/.zeros/a", repoRoot: "/fixture", repoSlug: "fixture", status: "in-progress",
  placement: "local", organizationId: null, branch: "zeros/a", baseBranch: "main", prNumber: null, prState: null } as unknown as Workspace;
const cloud = { ...local, id: cloudWorkspaceKey(target), path: cloudWorkspaceKey(target), placement: "cloud", organizationId: target.organizationId } as Workspace;
const labels = (workspace: Workspace) => {
  mocks.items = [];
  renderToStaticMarkup(createElement(WorkspaceContextMenu, { workspace, onArchive() {}, onOpenRepositorySettings() {}, children: createElement("span", null, "Row") } as never));
  return mocks.items.map(item => item.label);
};
const choose = async (label: string) => { mocks.items.find(item => item.label === label)!.onSelect!(); await Promise.resolve(); await new Promise(done => setTimeout(done)); };
const pinItems = (workspace: Workspace) => labels(workspace).filter(label => /pin/i.test(label));

let values: Map<string, string>, full: boolean;
beforeEach(() => {
  values = new Map(); full = false; mocks.doc = undefined; mocks.pin.mockClear(); mocks.toastError.mockClear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null, removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => { if (full) throw new Error("QuotaExceededError"); values.set(key, value); },
  });
  resetPinnedWorkspacesForTests();
});

describe("Pin in the workspace menu", () => {
  it("pins and unpins a workspace on this Mac, right before Archive", async () => {
    expect(labels(local).slice(-2)).toEqual(["Pin", "Archive"]);
    await choose("Pin");
    expect(labels(local).slice(-2)).toEqual(["Unpin", "Archive"]);
    await choose("Unpin");
    expect(pinItems(local)).toEqual(["Pin"]);
    expect(mocks.pin).not.toHaveBeenCalled();
  });

  it("says when the pin couldn't be saved, and changes nothing", async () => {
    full = true;
    labels(local);
    await choose("Pin");
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith("Couldn't pin workspace", { description: "Try again." });
    expect(pinItems(local)).toEqual(["Pin"]);
  });

  it("asks the server for a cloud workspace nobody shares, and undoes a refused one", async () => {
    mocks.doc = { id: target.workspaceId, pinned: true, capabilities: {} };
    expect(pinItems(cloud)).toEqual(["Unpin"]);
    mocks.pin.mockRejectedValueOnce(new Error("offline"));
    await choose("Unpin");
    expect(mocks.pin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target), false);
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith("Couldn't unpin workspace", { description: "Try again." });
    expect(pinItems(cloud)).toEqual(["Unpin"]);
  });

  it("isn't offered where a pin couldn't be kept: an older server, another computer, a plain folder", () => {
    mocks.doc = { id: target.workspaceId, capabilities: {} };
    expect(pinItems(cloud)).toEqual([]);
    expect(pinItems({ ...local, placement: "remote" } as Workspace)).toEqual([]);
    expect(pinItems({ ...local, id: "local:fixture" } as Workspace)).toEqual([]);
  });
});
