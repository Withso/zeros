import { describe, expect, it } from "vitest";
import type { Project } from "../../state/projects-store";
import type { Workspace } from "../../platform/git";
import { NO_SIGNAL, type SidebarWorkspaceSignal } from "../sidebar-view-model";
import { dockBadgeCount } from "../dock-badge";
import { foldedStatus, sidebarRowStatus } from "../sidebar-workspace-row-meta";
import { nestChildWorkspaces, type SidebarWorkspaceItem } from "../sidebar-workspace-model";

const project = { id: "p", name: "repo", repoRoot: "/r" } as Project;
const item = (id: string, parentWorkspaceId?: string): SidebarWorkspaceItem => ({
  kind: "workspace", key: `workspace:${id}`, project,
  workspace: { id, parentWorkspaceId } as Workspace,
});
const ids = (items: SidebarWorkspaceItem[]) =>
  items.map((row) => row.kind === "workspace" ? `${row.workspace.id}:${row.depth ?? 0}:${row.childCount ?? 0}` : row.key);

describe("nestChildWorkspaces", () => {
  const rows = [item("c1", "a"), item("a"), item("b"), item("g1", "c1"), item("orphan", "gone")];

  it("hides child workspaces under a collapsed parent", () => {
    expect(ids(nestChildWorkspaces(rows, new Set()))).toEqual(["a:0:1", "b:0:0", "orphan:0:0"]);
  });

  it("shows the highest Local descendant on the nearest folded row without adding a Dock count", () => {
    const signals = new Map<string, SidebarWorkspaceSignal>([
      ["c1", { ...NO_SIGNAL, working: true }],
      ["g1", { ...NO_SIGNAL, awaiting: "approval" }],
    ]);
    const lookup = (workspace: Workspace) => signals.get(workspace.id) ?? NO_SIGNAL;
    const folded = (open: string[], id: string) => {
      const row = nestChildWorkspaces(rows, new Set(open)).find(item => item.key === `workspace:${id}`);
      return row?.kind === "workspace" ? foldedStatus(row, lookup) : undefined;
    };
    expect(folded([], "a")?.label).toBe("Needs approval");
    expect(dockBadgeCount(rows.flatMap(row => row.kind === "workspace" ? [row.workspace] : []), lookup)).toBe(1);
    expect(folded(["a"], "a")).toBeUndefined();
    expect(folded(["a"], "c1")?.label).toBe("Needs approval");
    signals.set("c1", { ...NO_SIGNAL, setupFailed: true });
    expect(folded([], "a")?.setupFailed).toBe(true);
    signals.set("c1", { ...NO_SIGNAL, working: true });
    signals.set("g1", { ...NO_SIGNAL, unread: "failed" });
    expect(folded([], "a")).toEqual({ label: "Failed", tone: "failed" });
    expect(dockBadgeCount(rows.flatMap(row => row.kind === "workspace" ? [row.workspace] : []), lookup)).toBe(1);
    signals.set("c1", { ...NO_SIGNAL, awaiting: "approval" });
    expect(folded([], "a")?.label).toBe("Needs approval");
    signals.set("c1", { ...NO_SIGNAL, working: true });
    signals.set("g1", { ...NO_SIGNAL, unread: true });
    expect(folded([], "a")?.label).toBe("Working");
    signals.clear();
    expect(folded([], "a")).toBeUndefined();
  });

  it("orders setup, waiting, failure and work across a parent and its hidden rows", () => {
    const own = { ...NO_SIGNAL, archiving: false, cloudStatus: null, setupFailed: false, working: true };
    const failed = { label: "Failed", tone: "failed" } as const;
    expect(sidebarRowStatus({ ...own, folded: failed })).toEqual(failed);
    expect(sidebarRowStatus({ ...own, working: false, unread: "failed", folded: { label: "Working", tone: "working" } })).toEqual(failed);
    expect(sidebarRowStatus({ ...own, folded: failed, awaiting: "approval" })?.label).toBe("Needs approval");
    expect(sidebarRowStatus({ ...own, folded: { ...failed, setupFailed: true }, awaiting: "approval" })?.label).toBe("Setup failed");
    expect(sidebarRowStatus({ ...own, folded: { tone: "attention", label: "Needs approval" } })?.label).toBe("Needs approval");
  });

  it("keeps a historical organization Local family together, excluding other owners and placements", () => {
    const parent = { ...item("a"), kind: "workspace" as const, workspace: { id: "a", organizationId: "org" } as Workspace };
    const lookup = () => ({ ...NO_SIGNAL, working: true });
    const child = { id: "b", organizationId: "org" };
    const folded = (parts: Partial<Workspace>) => foldedStatus({ ...parent, folded: [{ ...child, ...parts } as Workspace] }, lookup);
    expect(folded({})?.tone).toBe("working");
    expect(folded({ organizationId: "elsewhere" })).toBeUndefined();
    expect(folded({ placement: "cloud" })).toBeUndefined();
    expect(folded({ placement: "remote" })).toBeUndefined();
  });

  it("lists expanded children right after their parent", () => {
    expect(ids(nestChildWorkspaces(rows, new Set(["a", "c1"])))).toEqual(["a:0:1", "c1:1:1", "g1:2:0", "b:0:0", "orphan:0:0"]);
  });

  // Step 2: a child in its parent's project shows a dot in the leading slot;
  // one in another project keeps that project's logo.
  it("marks children that share their parent's project", () => {
    const other = { id: "q", name: "docs", repoRoot: "/q" } as Project;
    const nested = nestChildWorkspaces([item("a"), item("c1", "a"), { ...item("c2", "a"), project: other }], new Set(["a"]));
    const same = (id: string) => nested.find((row) => row.kind === "workspace" && row.workspace.id === id);
    expect(same("c1")).toMatchObject({ depth: 1, sameProjectAsParent: true });
    expect(same("c2")).toMatchObject({ depth: 1, sameProjectAsParent: false });
    expect(same("a")).not.toHaveProperty("sameProjectAsParent", true);
  });

  it("leaves a list with no child workspaces unchanged", () => {
    const flat = [item("a"), item("b")];
    expect(nestChildWorkspaces(flat, new Set())).toEqual(flat);
  });
});
