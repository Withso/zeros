import { describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { Project } from "../../state/projects-store";
import {
  actionPaletteEntries,
  openInPaletteEntries,
  paletteCapabilities,
  selectPaletteEntries,
  workspacePaletteEntries,
} from "../command-palette-model";

vi.mock("../../config/release-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) => feature !== "unified-workspaces",
}));

function workspace(id: string, overrides: Partial<Workspace> = {}): Workspace {
  return {
    id,
    repoSlug: "example/repo",
    repoRoot: "/repo",
    branch: id,
    baseBranch: "main",
    path: `/repo/${id}`,
    status: "in-progress",
    createdAt: 100,
    archivedAt: null,
    stashRef: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
    ...overrides,
  };
}
const local = workspace("local");
const cloud = workspace("cloud", {
  organizationId: "org-a",
  placement: "cloud",
  path: "cloud://org-a/cloud",
  repoRoot: "cloud://org-a/cloud",
});
const input = {
  workspace: local,
  folder: local.path,
  onWorkspacePage: true,
  loading: false,
  localOwner: true,
  native: true,
  cloudCanEdit: true,
  createWorkspace: true,
  terminalAgents: false,
  activeFile: false,
  activeChat: false,
  feedback: false,
  chatSteps: false,
};
type Input = Parameters<typeof paletteCapabilities>[0];
const ids = (change: Partial<Input> = {}) =>
  actionPaletteEntries(paletteCapabilities({ ...input, ...change })).map(
    (entry) => entry.id,
  );

describe("archive and unarchive from the palette", () => {
  it("offers Archive workspace for the active Local or cloud workspace", () => {
    expect(ids()).toContain("action:archive-workspace");
    expect(
      ids({ workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "stopped" }),
    ).toContain("action:archive-workspace");
    expect(ids()).not.toContain("action:unarchive-workspace");
  });

  it.each<[string, Partial<Input>]>([
    ["off the workspace page", { onWorkspacePage: false }],
    ["with no workspace", { workspace: null }],
    ["while loading or archiving", { loading: true }],
    ["for an archived workspace", { workspace: { ...local, archivedAt: 5 } }],
    ["for a missing folder", { workspace: { ...local, present: false } }],
    ["for the project folder row", { workspace: workspace("local:repo") }],
    ["without the right to manage it", { workspace: cloud, folder: cloud.path, canManage: false }],
  ])("withholds Archive workspace %s", (_, change) => {
    expect(ids(change)).not.toContain("action:archive-workspace");
  });

  it("offers Unarchive workspace for an archived active workspace its manager opened", () => {
    const archived = { ...cloud, archivedAt: 5 };
    expect(ids({ workspace: archived, folder: archived.path })).toContain("action:unarchive-workspace");
    expect(ids({ workspace: { ...local, archivedAt: 5 } })).toContain("action:unarchive-workspace");
    expect(ids({ workspace: archived, folder: archived.path, canManage: false })).not.toContain(
      "action:unarchive-workspace",
    );
    expect(ids({ workspace: { ...local, present: false } })).not.toContain("action:unarchive-workspace");
  });

  it("finds Archive workspace by typing archive, with its key", () => {
    const rows = selectPaletteEntries(
      actionPaletteEntries(paletteCapabilities(input)),
      "all",
      "archive",
    );
    expect(rows[0]).toMatchObject({ id: "action:archive-workspace", shortcut: "⇧⌘A" });
  });

  it("marks archived rows for ⌘Enter Unarchive unless the account cannot manage them", () => {
    const rows = [local, { ...cloud, archivedAt: 5 }, workspace("theirs", { archivedAt: 6 })];
    const entries = workspacePaletteEntries(rows, [], "all", undefined, {
      canRestore: (row) => row.id !== "theirs",
    });
    expect(Object.fromEntries(entries.map((entry) => [entry.target.type === "workspace" && entry.target.workspace.id, entry.secondary]))).toEqual({
      local: undefined,
      cloud: "unarchive",
      theirs: undefined,
    });
  });
});

describe("workspace rows", () => {
  const project: Project = {
    id: "p",
    name: "Example",
    repoRoot: "/repo",
    repoSlug: "example/repo",
    originUrl: null,
    isGitRepository: true,
    addedAt: 1,
  } as unknown as Project;

  it("orders by the sidebar's activity time, including chat activity", () => {
    const rows = [
      workspace("committed", { lastActiveAt: 500 }),
      workspace("chatted", { createdAt: 50 }),
      workspace("old"),
    ];
    const entries = workspacePaletteEntries(rows, [], "active", undefined, {
      activeAt: new Map([["chatted", 900]]),
    });
    expect(entries.map((entry) => entry.label)).toEqual(["chatted", "committed", "old"]);
    expect(entries[0]?.timestamp).toBe(900);
  });

  it("finds a workspace by its pull request number, with or without #", () => {
    const rows = [
      workspace("w-1", { prNumber: 12345, prState: "ready", prUrl: "https://x/12345" }),
      workspace("w-2", {
        repositories: [
          { repository: "a/b", folder: "b", target: "/repo/w-2/b", branch: "feature/second", baseBranch: "main", prNumber: 77, prState: "merged", prUrl: null },
        ],
      } as Partial<Workspace>),
    ];
    const entries = workspacePaletteEntries(rows, [], "active");
    for (const query of [`#${12345}`, "12345"])
      expect(selectPaletteEntries(entries, "workspaces", query)[0]?.label).toBe("w-1");
    expect(selectPaletteEntries(entries, "workspaces", "#77")[0]?.label).toBe("w-2");
    expect(selectPaletteEntries(entries, "workspaces", "feature/second")[0]?.label).toBe("w-2");
  });

  it("shows the repository, display branch, PR marks and placement in Local and cloud", () => {
    const renamed = workspace("w-9", {
      title: "Fix login",
      branch: "fix-login",
      prNumber: 42,
      prState: "ready",
      prUrl: "https://x/42",
    });
    const [localRow] = workspacePaletteEntries([renamed], [project], "active");
    expect(localRow?.label).toBe("Fix login");
    expect(localRow?.workspace).toMatchObject({
      project,
      branch: "fix-login",
      projectName: "Example",
      placement: "Local",
      pulls: [{ number: 42, tone: "open" }],
    });
    expect(localRow?.detail).toContain("fix-login · Example · Local");

    const cloudProject = { ...project, id: "cloud-project", repoRoot: cloud.repoRoot };
    const [cloudRow] = workspacePaletteEntries([cloud], [project, cloudProject], "active");
    expect(cloudRow?.workspace).toMatchObject({ project: cloudProject, placement: "Cloud", pulls: [] });
    // The branch is the label already: it is not repeated.
    expect(cloudRow?.workspace?.branch).toBeUndefined();
  });
});

describe("app actions", () => {
  it("adds Run, Open in and Copy workspace path where the shortcuts work", () => {
    expect(ids()).not.toContain("action:run");
    expect(ids({ run: true })).toContain("action:run");
    expect(ids({ run: true, workspace: { ...local, kind: "design" } })).not.toContain("action:run");
    expect(ids()).not.toContain("action:open-default-app");
    const withFolder = ids({ macFolder: "/repo/local" });
    expect(withFolder).toEqual(expect.arrayContaining(["action:open-default-app", "action:copy-workspace-path"]));
    // A cloud workspace with a synced copy on this Mac opens that copy, even asleep.
    expect(
      ids({ workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "stopped", macFolder: "/Users/me/Zeros/cloud" }),
    ).toContain("action:open-default-app");
    expect(ids({ macFolder: "/repo/local", native: false })).not.toContain("action:open-default-app");
    expect(ids({ macFolder: "/repo/local", onWorkspacePage: false })).not.toContain("action:copy-workspace-path");
  });

  it("shows each row's chord", () => {
    const entries = actionPaletteEntries(paletteCapabilities({ ...input, run: true, macFolder: "/repo/local" }));
    const chord = (id: string) => entries.find((entry) => entry.id === id)?.shortcut;
    expect([chord("action:run"), chord("action:open-default-app"), chord("action:copy-workspace-path")]).toEqual([
      "⌘R",
      "⌘O",
      "⌘C",
    ]);
  });

  it("offers What's new everywhere and Check for updates in the native app", () => {
    expect(ids({ onWorkspacePage: false })).toContain("action:whats-new");
    expect(ids()).not.toContain("action:check-updates");
    expect(ids({ updates: true })).toContain("action:check-updates");
    const entries = actionPaletteEntries(paletteCapabilities(input));
    expect(selectPaletteEntries(entries, "all", "changelog")[0]?.id).toBe("action:whats-new");
  });

  it("finds the project actions by add project, and Add repository in a cloud organization", () => {
    const localRows = selectPaletteEntries(actionPaletteEntries(paletteCapabilities(input)), "all", "add project");
    expect(localRows.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(["action:open-folder", "action:clone-repository", "action:quick-start"]),
    );
    expect(localRows.map((entry) => entry.id)).not.toContain("action:add-repository");
    const cloudRows = selectPaletteEntries(
      actionPaletteEntries(paletteCapabilities({ ...input, localOwner: false, native: false, addRepository: true })),
      "all",
      "add project",
    );
    expect(cloudRows.map((entry) => entry.id)).toEqual(["action:add-repository"]);
  });

  it("lists one Open in row per detected app, found by its name", () => {
    const entries = openInPaletteEntries([
      { id: "cursor", name: "Grok Build", kind: "ide", iconDataUrl: null },
      { id: "terminal", name: "Terminal", kind: "system", iconDataUrl: null },
    ]);
    expect(entries.map((entry) => entry.label)).toEqual(["Open in Grok Build", "Open in Terminal"]);
    expect(selectPaletteEntries(entries, "all", "grok")[0]?.label).toBe("Open in Grok Build");
  });
});
