// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const archive = vi.hoisted(() => ({ value: { workspaces: [] as unknown[], resolved: true, localComplete: true, cloudComplete: false } }));
const PROJECT = { id: "p", name: "Acme app", repoRoot: "/r", repoSlug: "acme", originUrl: null, addedAt: 1 };
vi.mock("../../state/use-projects", () => ({
  useArchivedWorkspaces: () => archive.value,
  useProjects: () => ({ projects: [PROJECT] }),
}));
vi.mock("../../state/use-open-workspace", () => ({ useOpenWorkspace: () => there.here }));
vi.mock("../../state/use-warm-workspace-history", () => ({ useWarmWorkspaceHistory: () => () => {} }));
const there = vi.hoisted(() => ({ restore: vi.fn(), open: vi.fn(async () => true), info: vi.fn(), here: vi.fn() }));
vi.mock("../../state/archive-actions", () => ({ restoreWorkspaceWithFeedback: there.restore }));
vi.mock("../../features/remote-hosts/open-remote-workspace", async original => ({ ...await original<object>(), openRemoteWorkspace: there.open }));
vi.mock("../../shared/ui/primitives/elements", async original => {
  const real = await original<typeof import("../../shared/ui/primitives/elements")>();
  return { ...real, toast: Object.assign(() => {}, real.toast, { info: there.info }) };
});
import { SidebarArchivedSection, sidebarArchivedRows } from "../sidebar-archived-section";
import { beginWorkspaceArchive, usePendingWorkspacesStore } from "../../state/pending-workspaces";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import type { Workspace } from "../../platform/git";
import { TooltipProvider } from "../../shared/ui/primitives";
import type { MachineWorkspace } from "../sidebar-machine-workspace";

type SidebarArchivedSectionProps = Parameters<typeof SidebarArchivedSection>[0];
type SidebarOrganization = NonNullable<SidebarArchivedSectionProps["organization"]>;

// The device entry, which stands in while a signed-in account is pending.
const LOCAL_PERSONAL: SidebarOrganization = {
  id: "local-personal",
  slug: "personal",
  name: "Personal",
  logo: null,
  role: "owner",
  isPersonal: true,
  defaultTeamId: null,
  workspaceCapabilities: { local: true, cloud: false },
  teamCapabilities: { multiple: false, canCreate: false },
};
// The account's default organization, selected directly, with cloud.
const PERSONAL_CLOUD: SidebarOrganization = {
  ...LOCAL_PERSONAL,
  id: "cloud-personal",
  slug: "personal-cloud",
  name: "Ada",
  workspaceCapabilities: { local: true, cloud: true },
  seat: "pro",
};

function render(
  variant: "section" | "group",
  density: { compact?: boolean; showProjectName?: boolean } = {},
  organization: SidebarArchivedSectionProps["organization"] = LOCAL_PERSONAL,
  personalCloudApplicability: SidebarArchivedSectionProps["personalCloudApplicability"] = "confirmed",
): string {
  const host = document.createElement("div");
  const root = createRoot(host);
  const props: SidebarArchivedSectionProps = {
    variant,
    organization,
    collapsed: false,
    compact: density.compact ?? false,
    showProjectName: density.showProjectName ?? false,
    personalCloudApplicability,
    onToggle: () => {},
  };
  act(() => root.render(createElement(SidebarArchivedSection, props)));
  const html = host.innerHTML;
  act(() => root.unmount());
  return html;
}

const row = (id: string, archivedAt: number | null, extra: Partial<Workspace> = {}) => ({
  id, path: `/r/${id}`, repoRoot: "/r", repoSlug: "acme", branch: `zeros/${id}`, title: `Title ${id}`,
  createdAt: 1, lastActiveAt: null, archivedAt, prNumber: null, prState: null, prUrl: null, ...extra,
}) as Workspace;

beforeEach(() => {
  archive.value = { workspaces: [], resolved: true, localComplete: true, cloudComplete: false };
  usePendingWorkspacesStore.setState(usePendingWorkspacesStore.getInitialState(), true);
});

describe("the sidebar's Archived list", () => {
  // Group › Status drops an empty live group; Archived is one of its groups
  // and goes the same way once the archive list confirms it is empty.
  it("leaves Group › Status once it is confirmed empty", () => {
    expect(render("group")).toBe("");
    archive.value = { workspaces: [], resolved: false, localComplete: false, cloudComplete: false };
    expect(render("group")).toContain('data-sidebar-group="group:archived"');
  });

  it("keeps the View › Show archived section the user asked for", () => {
    expect(render("section")).toContain('data-sidebar-section="archived"');
  });

  it("waits for the selected Personal Cloud source before showing an empty group", () => {
    archive.value = { workspaces: [], resolved: true, localComplete: true, cloudComplete: false };
    expect(render("section", {}, PERSONAL_CLOUD)).not.toContain("No archived workspaces");
    archive.value.cloudComplete = true;
    expect(render("section", {}, PERSONAL_CLOUD)).toContain("No archived workspaces");
  });

  it("keeps a cached Personal archive pending while Cloud applicability is pending", () => {
    archive.value = { workspaces: [], resolved: true, localComplete: true, cloudComplete: true };
    const section = render("section", {}, LOCAL_PERSONAL, "pending");
    expect(section).toContain('data-sidebar-section="archived"');
    expect(section).not.toContain("No archived workspaces");
    expect(section).not.toContain('aria-label="Archived, 0"');
    expect(render("group", {}, LOCAL_PERSONAL, "pending")).toContain('data-sidebar-group="group:archived"');
  });

  it("keeps an attached Personal Cloud archive pending while applicability is pending", () => {
    archive.value = { workspaces: [], resolved: true, localComplete: true, cloudComplete: true };
    const section = render("section", {}, PERSONAL_CLOUD, "pending");
    expect(section).not.toContain("No archived workspaces");
    expect(render("group", {}, PERSONAL_CLOUD, "pending")).toContain('data-sidebar-group="group:archived"');
  });

  it("shows account-free Local Personal as empty when Cloud is not applicable", () => {
    archive.value = { workspaces: [], resolved: true, localComplete: true, cloudComplete: false };
    expect(render("section", {}, LOCAL_PERSONAL, "not-applicable")).toContain("No archived workspaces");
    expect(render("group", {}, LOCAL_PERSONAL, "not-applicable")).toBe("");
  });

  it("shows a non-empty Archived group with its count", () => {
    archive.value = {
      workspaces: [{ id: "w", name: "old", path: "/w", branch: "old", archivedAt: 1, repoRoot: "/r" }],
      resolved: true,
      localComplete: true,
      cloudComplete: false,
    };
    expect(render("group")).toContain('aria-label="Archived, 1"');
  });

  // Archived rows take the live row's layout in every density, with a dim
  // name and no agent marks: the time and pull requests speak instead.
  it("draws archived rows like live rows in Compact, two and three lines", () => {
    archive.value = { workspaces: [row("w", 1, { prNumber: 7, prState: "merged", prUrl: "https://example.test/7" })], resolved: true, localComplete: true, cloudComplete: false };
    const compact = render("section", { compact: true });
    expect(compact).toContain('data-sidebar-archived="w"');
    expect(compact).toContain('data-compact="true"');
    // Dim at rest; hover lifts it to fg2 and the open row reads fg1.
    const name = compact.match(/class="([^"]*)" data-sidebar-archived-name="true">Title w</)?.[1].split(" ") ?? [];
    expect(name).toEqual(expect.arrayContaining(["text-fg3", "group-hover/workspace:text-fg2", "group-data-[active=true]/workspace:text-fg1"]));
    expect(compact).toContain('aria-label="1 merged pull request"');
    expect(compact).not.toContain("data-sidebar-row-meta");
    // The time lifts with the row: fg3 is below AA on the hover fill.
    const time = compact.match(/<span class="([^"]*text-3xxs shrink-0 tabular-nums)">/)?.[1].split(" ") ?? [];
    expect(time).toEqual(expect.arrayContaining(["text-fg3", "group-hover/workspace:text-fg2", "group-data-[active=true]/workspace:text-fg2"]));

    const twoLine = render("section");
    expect(twoLine).toContain('data-sidebar-row-meta="w"');
    expect(twoLine).toContain("data-sidebar-row-time");
    expect(twoLine).not.toContain("data-sidebar-project-name");

    const threeLine = render("section", { showProjectName: true });
    expect(threeLine).toContain('data-sidebar-project-name="true">Acme app<');
    // The project name is grey row text too, so it lifts with the row.
    const project = threeLine.match(/<span class="([^"]*)" data-sidebar-project-name="true">/)?.[1].split(" ") ?? [];
    expect(project).toEqual(expect.arrayContaining(["text-fg3", "group-hover/workspace:text-fg2", "group-data-[active=true]/workspace:text-fg2"]));

    for (const markup of [compact, twoLine, threeLine]) {
      expect(markup).toContain("data-sidebar-row-logo");
      expect(markup).not.toMatch(/data-sidebar-end-mark|data-sidebar-status-word|data-sidebar-lead-dot/);
      expect(markup).toContain('aria-label="Title w, archived"');
      expect(markup).toContain('aria-label="Unarchive Title w"');
    }
  });

  // Archive moves the row into Archived at the click, before the engine or
  // control plane confirms it.
  it("lists a workspace from the Archive click, then its confirmed row", () => {
    beginWorkspaceArchive("w", row("w", null));
    expect(render("group")).toContain('data-sidebar-archived="w"');
    expect(render("group")).toContain('aria-label="Archived, 1"');

    const pending = { ...row("w", null), archivedAt: 50 };
    const confirmed = row("w", 60, { title: "Confirmed" });
    expect(sidebarArchivedRows([confirmed, row("old", 10)], [pending]).map((r) => [r.id, r.title]))
      .toEqual([["w", "Confirmed"], ["old", "Title old"]]);
  });

  // The section opens on the newest 20 and says how many there are in all;
  // Show more adds ten at a time until every archive is listed.
  it("counts every archive and shows ten more at a time", () => {
    archive.value = {
      workspaces: Array.from({ length: 35 }, (_, i) => row(`w${i}`, 100 - i)),
      resolved: true, localComplete: true, cloudComplete: false,
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(createElement(SidebarArchivedSection, {
      variant: "section", organization: LOCAL_PERSONAL, personalCloudApplicability: "confirmed",
      collapsed: false, compact: true, onToggle: () => {},
    })));
    const rows = () => host.querySelectorAll("[data-sidebar-archived]").length;
    const more = () => host.querySelector<HTMLButtonElement>("[data-sidebar-archived-more]");
    expect(host.innerHTML).toContain('aria-label="Archived, 35"');
    expect(rows()).toBe(20);
    expect(more()?.textContent).toBe("Show 10 more");

    act(() => more()!.click());
    expect(rows()).toBe(30);
    expect(more()?.textContent).toBe("Show 5 more");

    // From the keyboard, focus moves to the first added row.
    act(() => more()!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
    expect(rows()).toBe(35);
    expect(more()).toBeNull();
    expect(document.activeElement?.closest("[data-sidebar-archived]")?.getAttribute("data-sidebar-archived")).toBe("w30");
    act(() => root.unmount());
    host.remove();
  });

  describe("with workspaces of other computers", () => {
    const machine = { hostId: "11111111-1111-4111-8111-111111111111", pairing: "first", name: "Studio", connected: true };
    const elsewhere = (last: string, archivedAt: number, change: Partial<MachineWorkspace> = {}): MachineWorkspace => {
      const target = { hostId: machine.hostId, workspaceId: `22222222-2222-4222-8222-22222222222${last}` }, workspace = { ...remoteWorkspaceRow(target, { title: `There ${last}`, branch: "zeros/fix" }), archivedAt };
      return { key: workspace.path, pairing: "first", label: workspace.title!, branch: "zeros/fix", updatedAt: null, mayShare: false, github: null, repository: { key: "h:web", name: "web" }, archivedAt, machine, projectId: null, workspace, ...change };
    };
    let root: ReturnType<typeof createRoot>;
    const show = (rows: MachineWorkspace[], props: Partial<SidebarArchivedSectionProps> = {}) => {
      const host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
      const draw = (rows: MachineWorkspace[]) => act(() => root.render(createElement(TooltipProvider, { children: createElement(SidebarArchivedSection, {
        variant: "section", organization: LOCAL_PERSONAL, personalCloudApplicability: "confirmed", collapsed: false, compact: true, onToggle: () => {}, elsewhere: rows, ...props,
      }) })));
      draw(rows);
      return { draw, host, buttons: (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) };
    };
    beforeEach(() => { vi.clearAllMocks(); return () => { act(() => root.unmount()); document.body.innerHTML = ""; }; });

    it("lists them among the others by time, with the computer's name", () => {
      archive.value.workspaces = [row("w", 5)];
      const names = (compact: boolean) => { const s = show([elsewhere("1", 9), elsewhere("2", 1)], { compact, showProjectName: true }); return [s.host, [...s.host.querySelectorAll("[data-sidebar-archived-name]")].map(name => name.textContent)] as const; };
      const [host, compact] = names(true);
      expect(compact).toEqual(["There 1", "Title w", "There 2"]);
      expect(host.innerHTML).toContain('aria-label="Archived, 3"');
      expect(host.querySelectorAll('button[aria-label="There 1, archived, Studio"]')).toHaveLength(1);
      act(() => root.unmount());
      const [full] = names(false);
      expect(full.querySelector('[data-sidebar-archived$="1"]')?.textContent).toContain("Studio");
      expect(full.querySelector('[data-sidebar-archived$="1"] [data-sidebar-project-name]')?.textContent).toBe("web");
    });

    it("brings one back with a click, and opens it there", () => {
      const one = elsewhere("1", 9), s = show([one]);
      act(() => s.buttons("There 1, archived, Studio")!.click());
      expect([there.restore.mock.calls.map(([workspace]) => workspace), there.here.mock.calls]).toEqual([[one.workspace], []]);
      // Once more while it is on its way back asks for nothing.
      act(() => s.buttons("Unarchive There 1")!.click());
      expect(there.restore).toHaveBeenCalledOnce();
      const { onRestored, onSettled } = there.restore.mock.calls[0]![1];
      act(() => { onRestored({ workspace: one.workspace }); onSettled(); });
      expect([there.open.mock.calls, there.here.mock.calls]).toEqual([[[one.key]], []]);
      act(() => s.buttons("Unarchive There 1")!.click());
      expect(there.restore).toHaveBeenCalledTimes(2);
    });

    it("keeps those of a computer that isn't connected, and says so instead of asking it", () => {
      const s = show([elsewhere("1", 9, { machine: { ...machine, connected: false } })]);
      expect(s.host.textContent).toContain("Offline");
      expect(s.buttons("Unarchive There 1")!.getAttribute("aria-disabled")).toBe("true");
      act(() => s.buttons("There 1, archived, Studio")!.click());
      expect([there.restore.mock.calls, there.info.mock.calls]).toEqual([[], [["Connect to that computer first."]]]);
    });

    it("has one row for one whose archive is still running", () => {
      const one = elsewhere("1", 9);
      beginWorkspaceArchive(one.workspace.id, one.workspace);
      const s = show([one]);
      expect(s.host.querySelectorAll("[data-sidebar-archived]")).toHaveLength(1);
      // Without its computer nothing here can bring it back.
      s.draw([]);
      expect(s.host.querySelectorAll("[data-sidebar-archived]")).toHaveLength(0);
    });
  });
});
