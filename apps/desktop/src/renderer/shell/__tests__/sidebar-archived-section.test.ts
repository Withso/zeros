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
vi.mock("../../state/use-open-workspace", () => ({ useOpenWorkspace: () => () => {} }));
vi.mock("../../state/use-warm-workspace-history", () => ({ useWarmWorkspaceHistory: () => () => {} }));
vi.mock("../../state/archive-actions", () => ({ restoreWorkspaceWithFeedback: vi.fn() }));
import { SidebarArchivedSection, sidebarArchivedRows } from "../sidebar-archived-section";
import { beginWorkspaceArchive, usePendingWorkspacesStore } from "../../state/pending-workspaces";
import type { Workspace } from "../../platform/git";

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
});
