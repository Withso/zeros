// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";

const mocks = vi.hoisted(() => ({
  manage: vi.fn(),
  toastError: vi.fn(),
  selected: [] as Array<{ label: string; onSelect?: () => void; disabled?: boolean }>,
  task: vi.fn(),
  access: [] as Array<string | undefined>,
  allowed: true,
}));
vi.mock("../../features/team/cloud-workspace-account-access", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../features/team/cloud-workspace-account-access")>(),
  useCloudWorkspaceAccountAccess: (organizationId?: string) => {
    mocks.access.push(organizationId);
    return mocks.allowed;
  },
}));
vi.mock("../../state/cloud-workspace-catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../state/cloud-workspace-catalog")>(),
  manageCloudWorkspace: mocks.manage,
  cloudWorkspaceLifecycleTask: (...args: unknown[]) => mocks.task(...args),
}));
vi.mock("../../shared/ui/primitives/elements", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/ui/primitives/elements")>(),
  toast: { error: mocks.toastError, success: vi.fn() },
}));
vi.mock("../../state/local-link-actions", () => ({ copyLocalLink: vi.fn(), useCanCopyLocalLink: () => false }));
vi.mock("../../state/cloud-workspace-link-actions", () => ({ copyCloudWorkspaceLink: vi.fn(), useCanCopyCloudWorkspaceLink: () => false }));
vi.mock("../../state/pending-workspaces", () => ({ useWorkspaceArchiving: () => false }));
vi.mock("../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn() }));
vi.mock("../../shared/ui/primitives/context-menu", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return {
    ContextMenu: pass, ContextMenuContent: pass, ContextMenuTrigger: pass, ContextMenuSub: pass,
    ContextMenuSubContent: () => null, ContextMenuSubTrigger: pass,
    ContextMenuSeparator: () => createElement("hr"),
    ContextMenuItem: ({ children, onSelect, disabled }: { children: ReactNode; onSelect?: () => void; disabled?: boolean }) => {
      let label = renderToStaticMarkup(createElement("span", null, children)), previous;
      do { previous = label; label = label.replace(/<[^>]*>/g, ""); } while (label !== previous);
      mocks.selected.push({ label, onSelect, disabled });
      return createElement("div", { role: "menuitem" }, children);
    },
  };
});

import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog } from "../../state/cloud-workspace-catalog";
import { WorkspaceContextMenu } from "../../shared/ui/workspace-context-menu";
import { cloudWorkspaceCanRestart, cloudWorkspaceCanStop, useCloudWorkspaceRestart, useCloudWorkspaceStop } from "../cloud-workspace-stop";

const organizationId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const cloudPath = `cloud://${organizationId}/${workspaceId}`;
const creator = "55555555-5555-4555-8555-555555555555";

function cloudDoc(status: string, extra: Partial<CloudWorkspaceDocument> = {}, canManage = true): CloudWorkspaceDocument {
  return {
    id: workspaceId, organizationId, teamId: organizationId, name: "cloud-one", createdBy: creator, placement: "cloud",
    status, version: 1, error: null, createdAt: "2026-09-26T00:00:00Z", updatedAt: "2026-09-26T00:00:00Z", deletedAt: null,
    capabilities: { canWrite: true, canManage, canStart: status === "stopped", startUnavailableReason: null },
    repository: { forge: "github.com", owner: "example", name: "cloud-one", revision: "refs/heads/main" },
    generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: status, lastObservedAt: null },
    ...extra,
  } as CloudWorkspaceDocument;
}
const sharing = (fields: Record<string, unknown>) => ({ sharing: { viewerRole: "member", readOnly: false, teamWriting: false,
  following: false, pinned: false, followerIds: [], followerCount: 0, createdByUserId: creator, ...fields } }) as unknown as Partial<CloudWorkspaceDocument>;

describe("who may stop a cloud workspace from its row", () => {
  it.each([
    ["its running Creator", cloudDoc("ready"), true],
    ["its busy Creator", cloudDoc("busy"), true],
    ["a stopped workspace", cloudDoc("stopped"), false],
    ["a starting workspace", cloudDoc("starting"), false],
    ["an admin on a teammate's workspace", cloudDoc("ready", sharing({}), true), true],
    ["a team-writing member", cloudDoc("ready", sharing({ teamWriting: true }), false), true],
    ["a teammate without team writing", cloudDoc("ready", sharing({}), false), false],
    ["a reader", cloudDoc("ready", sharing({ readOnly: true, teamWriting: true }), false), false],
  ])("%s → %s", (_case, workspace, expected) => {
    expect(cloudWorkspaceCanStop(workspace)).toBe(expected);
  });
});

describe("who may restart a cloud workspace from its row", () => {
  // The details card's rule: whoever it runs as, while it runs. An admin may stop a teammate's workspace, never restart it.
  it.each([
    ["its running Creator", cloudDoc("ready"), true],
    ["its busy Creator", cloudDoc("busy"), true],
    ["a stopped workspace", cloudDoc("stopped"), false],
    ["a stopping workspace", cloudDoc("stopping"), false],
    ["a starting workspace", cloudDoc("starting"), false],
    // The control plane makes a non-Creator read-only unless team writing executes for them; an admin keeps canManage.
    ["an admin on a teammate's workspace", cloudDoc("ready", sharing({ readOnly: true }), true), false],
    ["a team-writing member", cloudDoc("ready", sharing({ teamWriting: true }), false), true],
    ["a teammate without team writing", cloudDoc("ready", sharing({}), false), false],
    ["a reader", cloudDoc("ready", sharing({ readOnly: true, teamWriting: true }), false), false],
  ])("%s → %s", (_case, workspace, expected) => {
    expect(cloudWorkspaceCanRestart(workspace)).toBe(expected);
  });
});

describe("the row's Restart action", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let restart: ReturnType<typeof useCloudWorkspaceRestart>;
  function Probe({ folder }: { folder: string | null }) {
    restart = useCloudWorkspaceRestart(folder);
    return null;
  }
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    clearCloudWorkspaceCatalog();
    mocks.manage.mockReset().mockResolvedValue(undefined);
    mocks.task.mockReset().mockReturnValue(undefined);
    mocks.toastError.mockReset();
    mocks.allowed = true;
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    clearCloudWorkspaceCatalog();
    vi.unstubAllGlobals();
  });

  it("is offered for a running workspace that runs as the viewer and runs the details card's restart", async () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    expect(restart).toEqual({ onRestart: expect.any(Function), disabledReason: undefined });
    restart!.onRestart();
    expect(mocks.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId, workspaceId }), "restart");
  });

  it("shows the details card's failure toast when the restart fails", async () => {
    mocks.manage.mockRejectedValue(new Error("Machine is busy"));
    acceptCloudWorkspaceDocument(cloudDoc("busy"));
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    await act(async () => { restart!.onRestart(); });
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't restart cloud workspace", { description: "Machine is busy" });
  });

  it("is disabled, with its reason, while this Mac's stop or restart of the workspace is in flight", async () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    for (const operation of ["restart", "stop"]) {
      mocks.task.mockImplementation((_target: unknown, asked: string) => asked === operation ? Promise.resolve() : undefined);
      await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
      expect(restart?.disabledReason).toBe("The cloud workspace operation is still running. Its status will update when it finishes.");
      mocks.task.mockReturnValue(undefined);
    }
  });

  // An admin on a teammate's workspace is the pure rule's case above (the catalog keeps only complete sharing).
  it("is never offered while stopped, to a reader, a Local row or without account access", async () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    expect(restart).toBeDefined();
    await act(async () => acceptCloudWorkspaceDocument(cloudDoc("stopped", { version: 2, updatedAt: "2026-09-26T00:01:00Z" })));
    expect(restart).toBeUndefined();
    await act(async () => acceptCloudWorkspaceDocument(cloudDoc("ready", { version: 3, updatedAt: "2026-09-26T00:02:00Z",
      ...sharing({ readOnly: true, teamWriting: true }) }, false)));
    expect(restart).toBeUndefined();
    await act(async () => acceptCloudWorkspaceDocument(cloudDoc("ready", { version: 4, updatedAt: "2026-09-26T00:03:00Z" })));
    mocks.allowed = false;
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    expect(restart).toBeUndefined();
    mocks.allowed = true;
    await act(async () => root.render(createElement(Probe, { folder: "/fixture/local" })));
    expect(restart).toBeUndefined();
    await act(async () => root.render(createElement(Probe, { folder: null })));
    expect(restart).toBeUndefined();
    expect(mocks.manage).not.toHaveBeenCalled();
  });
});

describe("the row's Stop action", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let action: (() => void) | undefined;
  function Probe({ folder }: { folder: string | null }) {
    action = useCloudWorkspaceStop(folder);
    return null;
  }
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    clearCloudWorkspaceCatalog();
    mocks.manage.mockReset().mockResolvedValue(undefined);
    mocks.toastError.mockReset();
    mocks.allowed = true;
    mocks.access = [];
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    clearCloudWorkspaceCatalog();
    vi.unstubAllGlobals();
  });

  it("is offered for a running cloud workspace and runs the header's stop", async () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    expect(action).toBeTypeOf("function");
    action!();
    expect(mocks.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId, workspaceId }), "stop");
  });

  it("shows the header's failure toast when the stop fails", async () => {
    mocks.manage.mockRejectedValue(new Error("Machine is busy"));
    acceptCloudWorkspaceDocument(cloudDoc("busy"));
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    await act(async () => { action!(); });
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't stop cloud workspace", { description: "Machine is busy" });
  });

  it("goes away when the workspace stops, and is never offered to a reader or a Local row", async () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    expect(action).toBeTypeOf("function");
    await act(async () => acceptCloudWorkspaceDocument(cloudDoc("stopped", { version: 2, updatedAt: "2026-09-26T00:01:00Z" })));
    expect(action).toBeUndefined();
    await act(async () => acceptCloudWorkspaceDocument(cloudDoc("ready", { version: 3, updatedAt: "2026-09-26T00:02:00Z",
      ...sharing({ readOnly: true }) }, false)));
    expect(action).toBeUndefined();
    await act(async () => root.render(createElement(Probe, { folder: "/fixture/local" })));
    expect(action).toBeUndefined();
    await act(async () => root.render(createElement(Probe, { folder: null })));
    expect(action).toBeUndefined();
    expect(mocks.manage).not.toHaveBeenCalled();
  });

  it("follows the header's account access for the workspace's organization", async () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    mocks.allowed = false;
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    expect(action).toBeUndefined();
    expect(mocks.access.at(-1)).toBe(organizationId);
    mocks.allowed = true;
    await act(async () => root.render(createElement(Probe, { folder: cloudPath })));
    expect(action).toBeTypeOf("function");
  });
});

describe("the shared workspace menu", () => {
  const cloud = { id: cloudPath, path: cloudPath, repoSlug: "cloud-one", status: "in-progress", placement: "cloud" } as Workspace;
  const local = { id: "ws-local", path: "/fixture/local", repoRoot: "/fixture", repoSlug: "fixture", status: "in-progress",
    placement: "local", organizationId: null } as Workspace;
  const labels = (workspace: Workspace, props: { onStop?: () => void; onRestart?: () => void; restartDisabledReason?: string } = {}) => {
    mocks.selected = [];
    renderToStaticMarkup(createElement(WorkspaceContextMenu, { workspace, onArchive: () => {}, ...props,
      children: createElement("span", null, "Row") }));
    return mocks.selected.map(item => item.label);
  };
  beforeEach(() => clearCloudWorkspaceCatalog());

  it("places Stop workspace before Archive when the caller passes it", () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    const onStop = vi.fn();
    const items = labels(cloud, { onStop });
    expect(items.slice(-2)).toEqual(["Stop workspace", "Archive"]);
    mocks.selected.find(item => item.label === "Stop workspace")!.onSelect!();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("places Restart workspace directly above Stop workspace, disabled with its reason while one is in flight", () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    const onStop = vi.fn(), onRestart = vi.fn();
    expect(labels(cloud, { onStop, onRestart }).slice(-3)).toEqual(["Restart workspace", "Stop workspace", "Archive"]);
    const item = mocks.selected.find(entry => entry.label === "Restart workspace")!;
    expect(item.disabled).toBe(false);
    item.onSelect!();
    expect(onRestart).toHaveBeenCalledOnce();
    expect(onStop).not.toHaveBeenCalled();
    labels(cloud, { onStop, onRestart, restartDisabledReason: "Busy" });
    expect(mocks.selected.find(entry => entry.label === "Restart workspace")!.disabled).toBe(true);
  });

  it("wires the sidebar row's Restart from the row hook, never while archiving", () => {
    const source = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/shell/sidebar-workspace-row.tsx"), "utf8");
    expect(source).toMatch(/useCloudWorkspaceRestart\(cloudRow \? workspace\.path : null\)/);
    expect(source).toMatch(/onRestart=\{archiving \? undefined : restartCloud\?\.onRestart\}/);
    expect(source).toMatch(/restartDisabledReason=\{restartCloud\?\.disabledReason\}/);
  });

  it("adds nothing for callers that pass no Stop: Local rows, Dashboard cards and the repository page", () => {
    acceptCloudWorkspaceDocument(cloudDoc("ready"));
    expect(labels(cloud)).not.toContain("Stop workspace");
    expect(labels(local)).not.toContain("Stop workspace");
    for (const caller of ["features/dashboard/dashboard-page.tsx", "features/repositories/repo-page.tsx"]) {
      const source = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer", caller), "utf8");
      expect(source).toContain("<WorkspaceContextMenu");
      expect(source).not.toMatch(/\bonStop=/);
      expect(source).not.toMatch(/\bonRestart=/);
    }
  });
});
