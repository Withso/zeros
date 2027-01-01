import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";
import type { Project } from "../../state/projects-store";
import type { RepoBranchCatalog, Workspace } from "../../platform/git";
import { createBranchCatalogCache } from "../../state/read-caches";
import type { CloudWorkspaceResources } from "@zeros/protocol/cloud-v2-relay";

const state = vi.hoisted(() => ({
  documents: {} as Record<string, CloudWorkspaceDocument>, reads: [] as string[], activePage: "workspace",
  projects: {} as Record<string, Project>, cloudAccess: true, renderCloudDetails: false,
  resources: null as CloudWorkspaceResources | null, resourceMode: "off", renames: false,
}));
vi.mock("../../shared/ui/primitives/popover", async importOriginal => {
  const actual = await importOriginal<typeof import("../../shared/ui/primitives/popover")>();
  return {
    ...actual,
    PopoverContent: (props: ComponentProps<typeof actual.PopoverContent>) =>
      state.renderCloudDetails && props["aria-label"] === "Cloud workspace details"
        ? createElement("div", {}, props.children)
        : createElement(actual.PopoverContent, props),
  };
});
vi.mock("../../features/team/team-store", () => ({ getOrganizationStoreGeneration: () => 1, getTeamStoreState: () => ({ me: null }), subscribeOrganizationSnapshots: () => () => {} }));
vi.mock("../../features/team/cloud-workspace-account-access", () => ({ useCloudWorkspaceAccountAccess: () => state.cloudAccess, useSignedInUserName: () => null }));
vi.mock("../../platform/cloud-workspace-resources", () => ({
  useCloudWorkspaceResources: (target: { organizationId: string } | null, mode: string) => {
    state.resourceMode = mode;
    return target?.organizationId === "11111111-1111-4111-8111-111111111111" && mode !== "off" ? state.resources : null;
  },
}));
vi.mock("../../state/workbench-availability", () => ({
  useWorkbenchAvailability: () => ({ availability: { connection: "connected" } }),
}));
// Copy link and Copy ID read the link rollout and account; workspace-link-actions tests cover them.
vi.mock("../conversation/workspace-link-actions", async importOriginal => ({
  ...await importOriginal<typeof import("../conversation/workspace-link-actions")>(),
  useWorkspaceLinkActions: () => ({}),
}));
vi.mock("../conversation/use-cloud-workspace-surface", () => ({ useCloudWorkspaceSurfaceActive: (active: boolean) => active }));
vi.mock("../../state/cloud-workspace-catalog", () => ({
  cloudCatalogGeneration: () => 2, subscribeCloudWorkspaces: () => () => {}, manageCloudWorkspace: async () => {},
  cloudWorkspaceDocument: (target: { organizationId: string; workspaceId: string }) => {
    const key = `cloud://${target.organizationId}/${target.workspaceId}`;
    state.reads.push(key); return state.documents[key];
  },
}));
vi.mock("../conversation/session-switcher", () => ({
  SessionSwitcher: ({ fallback }: { fallback: unknown }) => fallback,
  SessionActionsMenu: () => null,
}));
vi.mock("../../features/remote-hosts/remote-workspaces-sync", () => ({ useRemoteMachines: () => [] }));
vi.mock("../pr/remote-checkout", () => ({ useRemoteCheckout: () => ({ renames: state.renames }) }));
vi.mock("../../state/use-active-workspace", () => ({ useActiveWorkspace: () => ({ workspace: null, folder: null }) }));
vi.mock("../../state/use-projects", () => ({ useProjectForFolder: (folder: string) => state.projects[folder] ?? null }));
vi.mock("../../state/workspace-store", () => ({ selectActiveFolder: () => null, useWorkspaceStore: (select: (value: typeof state) => unknown) => select(state) }));
vi.mock("../workspace-tabs", () => ({ workspaceLabel: () => "Local branch" }));
vi.mock("../../state/use-cloud-workspace-events", () => ({ useCloudWorkspaceEvents: () => null }));
import { TooltipProvider } from "../../shared/ui/primitives";
import { ConversationWorkspaceHeader, WorkspaceHeader, workspaceHeaderBranch } from "../conversation/workspace-header";
import { LocalWorkspaceDetailsCard, displayFolderPath } from "../conversation/local-workspace-details";
import { CloudWorkspaceDetailsCard } from "../conversation/cloud-workspace-details";

const first = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const second = "cloud://33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444";
const local = "/local/personal";
const organizationLocal = "/organizations/example/local";
const provided = (children: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(TooltipProvider, { children }));
const render = (props: Partial<Parameters<typeof WorkspaceHeader>[0]> = {}) => provided(
  createElement(WorkspaceHeader, { folder: first, name: "Engine branch", trailing: createElement("button", { "aria-label": "Summary" }), ...props }),
);
/** The header's one name-and-placement element: its tag, classes and markup. */
function identity(html: string) {
  const open = html.match(/<(button|span)\b[^>]*data-workspace-identity=""[^>]*>/);
  expect(open, "workspace identity").not.toBeNull();
  const [tag, start] = [open![1], open!.index!];
  const end = html.indexOf(`</${tag}>`, html.indexOf("data-workspace-placement", start));
  return { tag, opening: open![0], className: /class="([^"]*)"/.exec(open![0])?.[1] ?? "", html: html.slice(start, end) };
}
/** The header row's markup, which must not draw a closed popup's glyphs. */
const row = (html: string) => html.match(/<div[^>]*data-workspace-header=""[\s\S]*$/)?.[0] ?? "";
beforeEach(() => {
  createBranchCatalogCache.clear();
  const document = (name: string) => ({
    name, status: "ready", createdAt: "2026-11-01T00:00:00Z",
    repository: { forge: "github.com", owner: "example", name: "repo", revision: "refs/heads/main" },
    capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
  }) as CloudWorkspaceDocument;
  state.documents = { [first]: document("Cloud feature"), [second]: document("Other organization") };
  state.reads = []; state.activePage = "workspace"; state.cloudAccess = true; state.renderCloudDetails = false;
  state.resources = null; state.resourceMode = "off";
  state.projects = Object.fromEntries([local, organizationLocal].map(folder => [folder, {
    id: folder, repoRoot: folder, name: "Repository", repoSlug: "example/repo",
    originUrl: "https://github.com/example/repo.git", isGitRepository: true, addedAt: 0,
  }]));
});
describe("workspace column header", () => {
  it("warns about disk pressure in the running Cloud header with details closed", () => {
    state.resources = { sampledAt: 0, cpu: { cores: 4, usedPercent: 12 },
      memory: { totalBytes: 8 * 2 ** 30, usedPercent: 50 }, disk: { totalBytes: 64 * 2 ** 30, usedPercent: 89 } };
    expect(identity(render()).html).not.toContain("Disk almost full");
    expect(state.resourceMode).toBe("header");
    state.resources.disk.usedPercent = 90;
    const html = identity(render()).html;
    expect(html).toContain("Disk almost full");
    expect(html).toContain("text-yellow-text");
    for (const folder of [local, organizationLocal, second]) {
      expect(identity(render({ folder })).html).not.toContain("Disk almost full");
    }
    state.documents[first]!.status = "stopped";
    expect(identity(render()).html).not.toContain("Disk almost full");
    expect(state.resourceMode).toBe("off");
  });
  it.each([null, local, organizationLocal, first, second])(
    "gives %s native titlebar behavior on its first render",
    folder => {
      for (const readOnly of [false, true]) {
        const html = render({ folder, readOnly });
        const header = html.match(/<div[^>]*data-workspace-header=""[^>]*>/)?.[0];
        expect(header).toContain('data-tauri-drag-region=""');
        // The title bar above the island owns the traffic lights now.
        expect(html).not.toContain("data-window-controls-reserve");
        expect(html.includes('aria-label="Summary"')).toBe(!readOnly);
      }
    },
  );
  it("retains native chrome through Local, organization-local and cloud owner switches", () => {
    for (const folder of [local, first, organizationLocal, second, local]) {
      expect(render({ folder })).toContain('data-tauri-drag-region=""');
    }
  });
  it.each([local, organizationLocal])("keeps %s independent of cloud metadata and controls", folder => {
    const html = render({ folder, name: "Local feature", branch: "alex/local-feature" });
    expect(html).toContain("Local feature"); expect(identity(html).html).toContain("lucide-laptop");
    expect(html).toContain('aria-label="Summary"');
    expect(html).not.toContain("Cloud workspace"); expect(html).not.toContain("lucide-cloud");
    expect(html).not.toContain("Share workspace"); expect(html).not.toContain("Port forwarding");
    expect(state.reads).toEqual([]);
  });
  it("shows another computer's workspace with a server, and nothing of its key", () => {
    const folder = "remote://55555555-5555-4555-8555-555555555555/66666666-6666-4666-8666-666666666666";
    const html = render({ folder, name: "Fix the login", title: "Fix the login" });
    const shown = identity(html);
    expect(shown.html).toContain("lucide-server");
    expect(shown.html).toContain('data-workspace-placement="remote"');
    expect(shown.html).toContain("Fix the login");
    // The Local card has a folder on this Mac, and this workspace has none.
    expect(shown.tag).toBe("span");
    expect(row(html)).not.toContain("66666666");
    expect(html).toContain('aria-label="Summary"');
    expect(state.reads).toEqual([]);
  });
  it("opens a computer's workspace like one of this computer, with that computer instead of a folder", () => {
    const folder = "remote://55555555-5555-4555-8555-555555555555/66666666-6666-4666-8666-666666666666";
    const shown = identity(render({ folder, name: "Fix the login", owner: { id: folder, path: folder, repoSlug: folder, placement: "remote" } as Workspace }));
    expect([shown.tag, shown.html.includes('data-workspace-placement="remote"')]).toEqual(["button", true]);
    const card = provided(createElement(LocalWorkspaceDetailsCard, { name: "Fix the login", branch: "zeros/fix", folder, machine: "studio", onRename: async () => {} }));
    for (const text of ["Fix the login", "zeros/fix", "studio", "Remote", 'aria-label="Rename workspace"']) expect(card).toContain(text);
    for (const text of ["remote://", "Folder", "Local"]) expect(card).not.toContain(text);
  });
  // 2026-11-10 direction: where the workspace lives comes first, then its
  // name (`w-310`), as one ghost control that opens the workspace's details.
  // It has no fill at rest, only on hover and while its details are open.
  it.each([[local, "local", "lucide-laptop"], [organizationLocal, "local", "lucide-laptop"],
    [first, "cloud", "lucide-cloud"], [second, "cloud", "lucide-cloud"]] as const)(
    "puts the %s %s icon first and its name after it, in one ghost control",
    (folder, placement, glyph) => {
      const control = identity(render({ folder, name: "Feature", branch: "alex/feature" }));
      expect(control.tag).toBe("button");
      expect(control.opening).toContain('aria-haspopup="dialog"');
      const icon = control.html.indexOf(`data-workspace-placement="${placement}"`);
      expect(icon).toBeGreaterThan(0);
      expect(icon).toBeLessThan(control.html.indexOf("data-workspace-name"));
      expect(control.html).toContain(glyph);
      const classes = control.className.split(/\s+/);
      expect(classes.filter(cls => /^bg-/.test(cls))).toEqual([]);
      // A Tooltip around a popover trigger stamps its own data-state, so the
      // open fill keys off aria-expanded, which only the popover sets.
      expect(classes).toEqual(expect.arrayContaining(["hover:bg-selected-bg", "aria-expanded:bg-selected-bg"]));
    },
  );
  it("names a numbered workspace w-<n>, with its title as the tooltip and in its name", () => {
    const local = { id: "ws_a1b2c3-w-12", number: 12, path: "/local/personal", repoRoot: "/local/repo", branch: "alex/w-12" } as Workspace;
    const control = identity(provided(createElement(ConversationWorkspaceHeader, { workspace: local, readOnly: false })));
    expect(control.html).toContain(">w-12<");
    expect(control.opening).toContain('aria-label="w-12, Local branch, Local workspace"');
    state.documents[first] = { ...state.documents[first]!, number: 3, title: "Add canvas zoom" };
    const cloud = identity(render());
    expect(cloud.html).toContain(">w-3<");
    expect(cloud.opening).toContain('aria-label="w-3, Add canvas zoom, Cloud workspace"');
    state.documents[first] = { ...state.documents[first]!, title: null };
    expect(identity(render()).opening).toContain('aria-label="w-3, Untitled, Cloud workspace"');
  });

  // The session crumbs beside it already name the chat, which is where a
  // workspace's title comes from, so the identity shows only its name.
  it.each([local, organizationLocal, first])("shows the %s title once: in the tooltip and name, not beside the number", folder => {
    state.documents[first] = { ...state.documents[first]!, number: 3, title: "Fix login" };
    const visible = (html: string) => html.replace(/<[^>]+>/g, "\n").split("\n").map(line => line.trim()).filter(Boolean);
    const control = identity(render({ folder, name: "w-3", title: "Fix login" }));
    expect(visible(control.html)).toEqual(["w-3"]);
    expect(control.opening).toContain("w-3, Fix login,");
  });

  it("names the control by its visible name and placement", () => {
    expect(identity(render({ folder: local, name: "alex/fix-login" })).opening).toContain('aria-label="alex/fix-login, Local workspace"');
    expect(identity(render()).opening).toContain('aria-label="Cloud feature, Cloud workspace"');
  });
  it.each([local, organizationLocal])("gives every Local workspace in %s the laptop: branch, unpublished, plain folder", folder => {
    const laptopOnly = (html: string) => identity(html).html.includes("lucide-laptop") &&
      !/lucide-(?:git-branch|folder|hard-drive|cloud)\b/.test(row(html)) && !html.includes(">Local<");
    expect(laptopOnly(render({ folder, branch: "alex/published" }))).toBe(true);
    state.projects[folder].originUrl = null;
    expect(laptopOnly(render({ folder, branch: "alex/unpublished" }))).toBe(true);
    state.projects[folder].isGitRepository = false;
    expect(laptopOnly(render({ folder, name: "marketing-site" }))).toBe(true);
  });
  it("shows the same laptop whatever the remote, through publication and Local/cloud/Local switches", () => {
    const laptopOnly = (html: string) => identity(html).html.includes("lucide-laptop") && !/lucide-(?:git-branch|cloud)\b/.test(row(html));
    state.projects[local].originUrl = null;
    expect(laptopOnly(render({ folder: local, branch: "alex/a" }))).toBe(true);
    expect(identity(render()).html).toContain("lucide-cloud");
    expect(laptopOnly(render({ folder: organizationLocal, branch: "alex/a" }))).toBe(true);
    createBranchCatalogCache.setData(JSON.stringify([local, null]), {
      effectiveRemote: "upstream",
      remotes: [{ name: "upstream", url: "git@github.com:example/repo.git", isGitHub: true }],
    } as RepoBranchCatalog);
    expect(laptopOnly(render({ folder: local, branch: "alex/a" }))).toBe(true);
    createBranchCatalogCache.invalidate(JSON.stringify([local, null]));
    createBranchCatalogCache.setError(JSON.stringify([local, null]), new Error("Engine disconnected"));
    expect(laptopOnly(render({ folder: local, branch: "alex/a" }))).toBe(true);
    state.projects[local].originUrl = "https://gitlab.com/example/repo.git";
    expect(laptopOnly(render({ folder: local, branch: "alex/a" }))).toBe(true);
  });
  it("keeps the name and its laptop, with nothing to open, when there is no folder", () => {
    const control = identity(render({ folder: null, name: "Workspace" }));
    expect(control.tag).toBe("span");
    expect(control.html).toContain("Workspace"); expect(control.html).toContain("lucide-laptop");
    expect(control.opening).not.toContain("aria-haspopup");
  });
  it.each([null, local, organizationLocal, first])("draws no divider under the %s header row", folder => {
    const header = render({ folder, branch: "alex/a" }).match(/<div[^>]*data-workspace-header=""[^>]*>/)?.[0] ?? "";
    expect(header).toContain("h-10");
    expect(header).not.toMatch(/\bborder-b\b/);
    expect(header).not.toContain("border-border1");
  });
  it("uses cloud metadata and renders the column actions once", () => {
    const html = render();
    expect(identity(html).html).toContain("Cloud feature"); expect(html).not.toContain("Engine branch");
    for (const label of ["Workspace header", "Cloud feature, Cloud workspace", "Summary"])
      expect(html.match(new RegExp(`aria-label="${label}"`, "g"))).toHaveLength(1);
    expect(html.match(/data-workspace-identity=""/g)).toHaveLength(1);
  });
  it("selects the exact owner on cloud to Local to another cloud transitions", () => {
    expect(render()).toContain("Cloud feature");
    expect(render({ folder: local, name: "Offline local" })).toContain("Offline local");
    const other = render({ folder: second });
    expect(other).toContain("Other organization"); expect(other).not.toContain("Cloud feature");
    expect(state.reads).toEqual([first, second]);
  });
  it("keeps a cloud workspace's name and cloud, with nothing to open, until its account access is confirmed", () => {
    state.cloudAccess = false;
    const control = identity(render());
    expect(control.tag).toBe("span");
    expect(control.html).toContain("Cloud feature"); expect(control.html).toContain("lucide-cloud");
    expect(control.opening).not.toContain("aria-haspopup");
  });
  it("retains placement metadata while hiding writable and Summary actions for read-only history", () => {
    const html = render({ readOnly: true });
    expect(html).toContain('aria-label="Cloud feature, Cloud workspace"'); expect(html).not.toContain("Share workspace");
    expect(html).not.toContain("Summary"); expect(html).not.toContain("Port forwarding");
    expect(identity(render({ folder: local, name: "History", readOnly: true })).tag).toBe("button");
  });
  it("shows Team sharing's Follow and Pin to a reader, even read-only, and no Follow to the Creator", () => {
    const sharing: NonNullable<CloudWorkspaceDocument["sharing"]> = { createdByUserId: null, viewerRole: "member", readOnly: true, canManage: false, following: false, pinned: true, followerIds: [], followerCount: 0 };
    state.documents[first] = { ...state.documents[first]!, sharing } as CloudWorkspaceDocument;
    const reader = render({ readOnly: true });
    expect(reader).toContain("data-team-sharing-header");
    expect(reader).toContain(">Follow<"); expect(reader).toContain('aria-label="Unpin workspace"');
    expect(reader).not.toContain("Summary");
    state.documents[first] = { ...state.documents[first]!, sharing: { ...sharing, viewerRole: "creator", readOnly: false, canManage: true } } as CloudWorkspaceDocument;
    const creator = render();
    expect(creator).not.toContain(">Follow<"); expect(creator).toContain('aria-label="Unpin workspace"');
    delete (state.documents[first] as { sharing?: unknown }).sharing;
    expect(render()).not.toContain("data-team-sharing-header");
  });
});

describe("Local workspace details", () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, "\n").split("\n").map(line => line.trim()).filter(Boolean);
  it("shows the name, then the branch, then the folder and Local", () => {
    const html = provided(createElement(LocalWorkspaceDetailsCard, {
      name: "fix-login", branch: "alex/fix-login", folder: "/Users/alex/zeros/workspaces/app/fix-login",
    }));
    expect(text(html)).toEqual(["fix-login", "Branch", "alex/fix-login", "Folder", "~/zeros/workspaces/app/fix-login", "Local"]);
    expect(html.indexOf("lucide-git-branch")).toBeLessThan(html.indexOf("alex/fix-login</span>"));
    expect(html.indexOf("lucide-folder")).toBeLessThan(html.indexOf("~/zeros"));
    // The cloud details' title, so both popups read as one.
    expect(html).toContain('class="text-fg1 mb-3 truncate text-xs leading-4.5 font-medium"');
    expect(html).toMatch(/<span class="[^"]*\btext-fg3\b[^"]*">Local<\/span><\/dd>/);
  });
  it("leaves out the branch for a plain folder", () => {
    const html = provided(createElement(LocalWorkspaceDetailsCard, { name: "marketing-site", folder: "/home/sam/marketing-site" }));
    expect(text(html)).toEqual(["marketing-site", "Folder", "~/marketing-site", "Local"]);
    expect(html).not.toContain("lucide-git-branch");
  });
  it("abbreviates the home folder on macOS, Linux and Windows, and nothing else", () => {
    expect(displayFolderPath("/Users/alex/Documents/To-do app")).toBe("~/Documents/To-do app");
    expect(displayFolderPath("/Users/alex")).toBe("~");
    expect(displayFolderPath("/home/user/zeros")).toBe("~/zeros");
    expect(displayFolderPath("C:\\Users\\alex\\code\\app")).toBe("~\\code\\app");
    expect(displayFolderPath("/opt/work/app")).toBe("/opt/work/app");
    expect(displayFolderPath("/Users/Shared/app")).toBe("/Users/Shared/app");
    expect(displayFolderPath("/Volumes/Work/app")).toBe("/Volumes/Work/app");
  });
  it("gives the details a real branch only: none for a synthetic folder row", () => {
    const base = { id: "ws_1", branch: "alex/fix-login", path: "/Users/alex/app" } as Workspace;
    expect(workspaceHeaderBranch(base)).toBe("alex/fix-login");
    expect(workspaceHeaderBranch({ ...base, id: "local:example/app", branch: "app" })).toBeUndefined();
    expect(workspaceHeaderBranch(null)).toBeUndefined();
  });
});

describe("Cloud workspace details", () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, "\n").split("\n").map(line => line.trim()).filter(Boolean);
  const cloud = (status: string, canManage = true) => ({
    name: "w-7", status, createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    repository: { forge: "github.com", owner: "example", name: "repo", revision: "refs/heads/main" },
    capabilities: { canWrite: true, canManage, canStart: true, startUnavailableReason: null },
  }) as CloudWorkspaceDocument;
  const resources = { cpu: { cores: 4, usedPercent: 12.4 }, memory: { totalBytes: 8 * 2 ** 30, usedPercent: 50 },
    disk: { totalBytes: 64 * 2 ** 30, usedPercent: 9.6 }, sampledAt: 1 };
  const card = (props: Partial<Parameters<typeof CloudWorkspaceDetailsCard>[0]>) => provided(createElement(CloudWorkspaceDetailsCard, {
    workspace: cloud("ready"), title: "Fix login", statusLabel: "Running", resources: null, changing: false, onChange: () => {}, ...props,
  }));

  it("3B: names the Creator (or None) with Reassign… for someone who may, and tells a member an admin can", () => {
    const manager = card({ ownership: { creatorName: "Sam", onReassign: () => {} } });
    expect(text(manager)).toEqual(expect.arrayContaining(["Creator", "Sam", "Reassign…"]));
    const member = text(card({ ownership: { creatorName: null } }));
    expect(member).toEqual(expect.arrayContaining(["Creator", "None · An admin can reassign it."]));
    expect(member).not.toContain("Reassign…");
  });

  it("shows where it runs, its status with Restart, and the VM's CPU, memory and disk", () => {
    const html = card({ resources });
    expect(text(html)).toEqual(["Fix login", "Environment", "Zeros Cloud", "Repository", "example/repo", "Created", "3d ago",
      "Status", "Running", "Sleeps after 5 minutes without activity. Waiting servers and terminals stop.",
      "CPU", "4 cores · 12% used", "Memory", "8 GB · 50% used", "Disk", "64 GB · 10% used", "Stop workspace"]);
    expect(html).toContain('aria-label="Restart workspace"');
  });

  it("uses metadata management permission for the Cloud title pencil", () => {
    state.renderCloudDetails = true;
    const workspace = state.documents[first]!;
    for (const canManage of [true, false]) {
      state.documents[first] = {
        ...workspace,
        capabilities: { ...workspace.capabilities, canWrite: false, canManage },
        sharing: { ...workspace.sharing, readOnly: true, canManage, followerIds: [], followerCount: 0 },
      } as CloudWorkspaceDocument;
      const html = render({ folder: first, readOnly: true });
      expect(html.includes('aria-label="Rename workspace"')).toBe(canManage);
      expect(html).not.toContain('aria-label="Rename branch"');
    }
  });

  it("lets a member of an activated workspace restart and stop it as themself, but not a reader or a waiting member", () => {
    const member = (readOnly: boolean, teamWriting?: true) => ({ ...cloud("ready", false), sharing: { createdByUserId: null, viewerRole: "member", readOnly, canManage: false,
      following: false, pinned: false, followerIds: [], followerCount: 0, ...(teamWriting ? { teamWriting, canExecute: !readOnly } : {}) } }) as CloudWorkspaceDocument;
    const writer = card({ workspace: member(false, true) });
    expect(writer).toContain('aria-label="Restart workspace"');
    expect(text(writer)).toContain("Stop workspace");
    for (const workspace of [member(true), member(true, true)]) {
      const html = card({ workspace });
      expect(html).not.toContain('aria-label="Restart workspace"');
      expect(text(html)).not.toContain("Stop workspace");
    }
  });

  it("names who created it beside its age when the creator is known", () => {
    const shown = text(card({ creatorName: "Alex Rivera" }));
    expect(shown.slice(shown.indexOf("Created"), shown.indexOf("Created") + 2)).toEqual(["Created", "Alex Rivera · 3d ago"]);
    expect(text(card({ creatorName: null }))).toContain("3d ago");
  });

  it("leaves out the usage rows when the worker gave no sample, as an older worker does", () => {
    const shown = text(card({}));
    for (const label of ["CPU", "Memory", "Disk"]) expect(shown).not.toContain(label);
    expect(shown).toContain("Zeros Cloud");
  });

  it("shows the setup status from the document, and no Setup row without one", () => {
    const setupRow = (setup?: CloudWorkspaceDocument["setup"]) => { const shown = text(card({ workspace: { ...cloud("ready"), ...(setup ? { setup } : {}) } }));
      const at = shown.indexOf("Setup"); return at < 0 ? null : shown.slice(at, at + 2); };
    expect(setupRow()).toBeNull();
    expect(setupRow({ state: "succeeded", startedAt: 1, finishedAt: 2, exitCode: 0 })).toEqual(["Setup", "Succeeded"]);
    expect(setupRow({ state: "running", startedAt: 1 })).toEqual(["Setup", "Running"]);
    expect(setupRow({ state: "failed", startedAt: 1, finishedAt: 2, exitCode: 3 })).toEqual(["Setup", "Failed"]);
    expect(setupRow({ state: "failed", startedAt: 1, finishedAt: 2, reason: "timed_out" })).toEqual(["Setup", "Failed · timed out"]);
    expect(setupRow({ state: "interrupted", startedAt: 1 })).toEqual(["Setup", "Interrupted"]);
  });

  it("shows the agent cost from the document, marking an estimate, and no row without one", () => {
    const costRow = (agentCost?: CloudWorkspaceDocument["agentCost"]) => { const shown = text(card({ workspace: { ...cloud("ready"), ...(agentCost ? { agentCost } : {}) } }));
      const at = shown.indexOf("Agent cost"); return at < 0 ? null : shown.slice(at, at + 2); };
    expect(costRow()).toBeNull();
    expect(costRow({ totalUsd: 1.234, estimated: false })).toEqual(["Agent cost", "$1.23"]);
    expect(costRow({ totalUsd: 0.4, estimated: true })).toEqual(["Agent cost", "$0.40 · estimated"]);
    expect(costRow({ totalUsd: 0.001, estimated: true })).toEqual(["Agent cost", "&lt;$0.01 · estimated"]);
    expect(costRow({ totalUsd: 0, estimated: false })).toEqual(["Agent cost", "$0.00"]);
  });

  it("offers Restart only to a manager of a running workspace", () => {
    expect(card({ workspace: cloud("stopped"), statusLabel: "Stopped" })).not.toContain("Restart workspace");
    expect(card({ workspace: cloud("ready", false) })).not.toContain("Restart workspace");
    expect(card({ workspace: cloud("busy") })).toContain("Restart workspace");
    expect(card({ changing: true })).toMatch(/aria-label="Restart workspace"[^>]*disabled=""|disabled=""[^>]*aria-label="Restart workspace"/);
  });

  it("keeps Local's details free of cloud rows", () => {
    const html = provided(createElement(LocalWorkspaceDetailsCard, { name: "fix-login", folder: "/home/sam/fix-login" }));
    for (const label of ["Environment", "Zeros Cloud", "CPU", "Restart"]) expect(html).not.toContain(label);
  });
});
