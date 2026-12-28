import { describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";
import type { OrganizationSummary } from "../../features/team/control-plane";
import { PERSONAL_ORGANIZATION } from "../../features/team/personal-organization";
import {
  actionPaletteEntries,
  chatPaletteEntries,
  designActionEntries,
  filePaletteEntries,
  paletteCapabilities,
  paletteWorkspacesForOwner,
  selectPaletteEntries,
  searchTextPaletteEntries,
  settingsPaletteEntries,
  unopenedMachineWorkspaces,
  workspacePaletteEntries,
  type PaletteEntry,
} from "../command-palette-model";
import { forgetRemoteProject, publishRemoteProject } from "../../state/remote-workspace-catalog";
import type { DesignPaletteEntry } from "../../features/design-workspace/state/design-palette-source";
import type { GitShortcut } from "../pr/git-shortcuts";

vi.mock("../../config/release-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/release-channel")>()),
  // Today's owners; organization-capabilities-unified.test.ts covers unified-workspaces.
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
function organization(id: string): OrganizationSummary {
  return {
    ...PERSONAL_ORGANIZATION,
    id,
    isPersonal: false,
    workspaceCapabilities: { local: true, cloud: true },
  };
}
function chat(id: string, folder: string, updatedAt = 100): ChatThread {
  return {
    id,
    folder,
    title: id,
    agentId: null,
    agentName: null,
    model: null,
    effort: "medium",
    permissionMode: "auto",
    createdAt: 100,
    updatedAt,
  };
}
const local = workspace("local");
const orgLocal = workspace("org-local", {
  organizationId: "org-a",
  placement: "local",
});
const cloud = workspace("cloud", {
  organizationId: "org-a",
  placement: "cloud",
  path: "cloud://org-a/cloud",
  repoRoot: "cloud://org-a/cloud",
});
const foreign = workspace("foreign", {
  organizationId: "org-b",
  placement: "cloud",
  path: "cloud://org-b/foreign",
  repoRoot: "cloud://org-b/foreign",
});
const rows = [local, orgLocal, cloud, foreign];

describe("command palette owner isolation", () => {
  it("separates Local, organization-local and organization-cloud rows across A → B → A", () => {
    expect(
      paletteWorkspacesForOwner(rows, PERSONAL_ORGANIZATION, null),
    ).toEqual([local]);
    expect(
      paletteWorkspacesForOwner(rows, organization("org-a"), "org-a"),
    ).toEqual([orgLocal, cloud]);
    expect(
      paletteWorkspacesForOwner(rows, organization("org-b"), "org-b"),
    ).toEqual([foreign]);
    expect(
      paletteWorkspacesForOwner(rows, organization("org-a"), "org-a"),
    ).toEqual([orgLocal, cloud]);
  });

  it("keeps a cold known organization scoped while membership revalidates", () => {
    expect(paletteWorkspacesForOwner(rows, null, "org-a")).toEqual([
      orgLocal,
      cloud,
    ]);
    expect(paletteWorkspacesForOwner(rows, null, null)).toEqual([local]);
  });

  it("resolves nested workspace ownership before filtering chats", () => {
    const parent = workspace("parent", {
      path: "/repo",
      organizationId: "org-a",
    });
    const nested = workspace("nested", {
      path: "/repo/nested",
      organizationId: "org-b",
    });
    const chats = [
      chat("mine", "/repo/src"),
      chat("foreign", "/repo/nested/src"),
      chat("other", "/repository"),
    ];
    expect(
      chatPaletteEntries(chats, [parent], [parent, nested], 1_000).map(
        (entry) => entry.label,
      ),
    ).toEqual(["mine"]);
  });

  it("handles cloud identity, lists closed chats last and skips Design-only workspaces", () => {
    const design = workspace("design", { kind: "design" });
    const chats = [
      chat("cloud chat", cloud.path),
      chat("foreign", foreign.path),
      { ...chat("archived", cloud.path), archived: true },
      chat("old design chat", design.path),
    ];
    const entries = chatPaletteEntries(
      chats,
      [cloud, design],
      [...rows, design],
      40 * 86_400_000,
    );
    expect(entries.map((entry) => [entry.label, entry.group])).toEqual([
      ["cloud chat", "Older"],
      ["archived", "Closed chats"],
    ]);
    expect(entries[1].target).toMatchObject({ type: "chat", closed: true });
    expect(entries[0].target).toMatchObject({
      type: "chat",
      folder: cloud.path,
      workspace: cloud,
    });
  });

  it("separates active and archived/missing workspaces without duplicate destinations", () => {
    const archived = workspace("archived", { archivedAt: 50 });
    const missing = workspace("missing", { present: false });
    const data = [local, local, archived, missing];
    expect(
      workspacePaletteEntries(data, [], "active").map((entry) => entry.label),
    ).toEqual(["local"]);
    expect(workspacePaletteEntries(data, [], "archived")).toHaveLength(2);
    expect(workspacePaletteEntries(data, [], "all")).toHaveLength(3);
  });
});

const capabilityInput = {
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
describe("supported command availability", () => {
  it("offers the Git steps the PR row and Changes can take, with their chords, in Local and cloud", () => {
    for (const placement of [{}, { workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "ready" }]) {
      const rows = (gitShortcuts: ReadonlySet<GitShortcut>, input: Partial<typeof capabilityInput> = {}) =>
        actionPaletteEntries(paletteCapabilities({ ...capabilityInput, ...placement, ...input, gitShortcuts }))
          .filter((entry) => entry.group === "Git")
          .map((entry) => [entry.label, entry.shortcut]);
      expect(rows(new Set(["show-uncommitted", "create-pr", "open-on-github"]))).toEqual([
        ["Show uncommitted changes", "⇧⌘C"],
        ["Create pull request", "⇧⌘P"],
        ["Open on GitHub", "⇧⌘G"],
      ]);
      expect(rows(new Set(["commit-and-push", "pull", "merge", "fix-checks"]))).toEqual([
        ["Commit and push", "⇧⌘K"],
        ["Pull", "⌥⌘L"],
        ["Merge pull request", "⇧⌘M"],
        ["Fix failing checks", "⇧⌘X"],
      ]);
      expect(rows(new Set(["merge"]), { onWorkspacePage: false })).toEqual([]);
    }
  });

  it("shows the Go Home chord on Go to Dashboard", () => {
    const home = actionPaletteEntries(paletteCapabilities(capabilityInput)).find(
      (entry) => entry.id === "action:home",
    );
    expect(home?.shortcut).toBe("⇧⌘H");
  });

  it("offers Open or fold all steps for an active chat in Local and cloud workspaces", () => {
    for (const placement of [{}, { workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "ready" }]) {
      const ids = (input: Partial<typeof capabilityInput>) =>
        actionPaletteEntries(paletteCapabilities({ ...capabilityInput, ...placement, ...input })).map((entry) => entry.id);
      expect(ids({ chatSteps: true })).toContain("action:toggle-all-steps");
      expect(ids({ chatSteps: false })).not.toContain("action:toggle-all-steps");
      expect(ids({ chatSteps: true, onWorkspacePage: false })).not.toContain("action:toggle-all-steps");
    }
  });

  it("offers local workspace tools but never disabled experimental or feedback actions", () => {
    const ids = actionPaletteEntries(paletteCapabilities(capabilityInput)).map(
      (entry) => entry.id,
    );
    expect(ids).toContain("action:browser");
    expect(ids).toContain("action:new-chat");
    expect(ids).not.toContain("action:new-terminal-agent");
    expect(ids).not.toContain("action:feedback");
  });

  it("offers to search the text of the files where that works", () => {
    const row = (input: Partial<Parameters<typeof paletteCapabilities>[0]>) =>
      actionPaletteEntries(paletteCapabilities({ ...capabilityInput, ...input })).find((entry) => entry.id === "action:search-text");
    const offered = { label: "Search text in files", group: "Workspace actions", shortcut: "⇧⌘F" };
    expect(row({})).toMatchObject(offered);
    const inCloud = { workspace: cloud, folder: cloud.path, localOwner: false };
    expect(row({ ...inCloud, cloudStatus: "ready" })).toMatchObject(offered);
    const remote = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    for (const input of [
      { onWorkspacePage: false },
      { loading: true },
      { ...inCloud, cloudStatus: "stopped" },
      { workspace: workspace(remote, { path: remote, repoRoot: remote }), folder: remote },
    ]) expect(row(input)).toBeUndefined();
  });

  it("passes the words on below the files, and says so when no file has the name", () => {
    expect(searchTextPaletteEntries(" cookie ", true)).toMatchObject([
      { category: "files", group: "Files", label: "Search text in files for “cookie”", shortcut: "⇧⌘F", target: { type: "search-text", words: "cookie" } },
    ]);
    expect(searchTextPaletteEntries("cookie", false)[0]!.group).toBe("No file has this name");
    expect(searchTextPaletteEntries("  ", false)).toEqual([]);
  });

  it("names another computer's workspace by that computer, and offers only what works there", async () => {
    const { publishRemoteProject, forgetRemoteProject } = await import("../../state/remote-workspace-catalog");
    const path = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const remote = workspace(path, { path, repoRoot: path, repoSlug: path, branch: "zeros/w-1", title: "Fix the export" });
    publishRemoteProject(path, "web");
    const [entry] = workspacePaletteEntries([remote], [], "active", undefined, { computerOf: () => "Studio" });
    expect(entry).toMatchObject({ label: "Fix the export", icon: "remote", workspace: { projectName: "web", placement: "Studio" } });
    expect(JSON.stringify([entry.detail, entry.keywords])).not.toMatch(/remote:|This Mac|Local/);
    expect(workspacePaletteEntries([remote], [], "active")[0]!.detail).toContain("Another computer");
    forgetRemoteProject(path);
    const input = { ...capabilityInput, workspace: remote, folder: path, native: true, activeChat: true, gitShortcuts: new Set<GitShortcut>(["show-uncommitted"]) };
    const ids = actionPaletteEntries(paletteCapabilities(input)).map((row) => row.id);
    for (const id of ["new-chat", "files", "changes", "new-terminal", "copy-chat", "git-show-uncommitted"]) expect(ids).toContain(`action:${id}`);
    for (const id of ["browser", "reveal-folder", "archive-workspace", "review-changes", "git-create-pr", "copy-workspace-path", "open-default-app"]) expect(ids).not.toContain(`action:${id}`);
    // Once that computer can archive it now, and this person may.
    const archives = (change: object) => actionPaletteEntries(paletteCapabilities({ ...input, archiveThere: true, ...change })).some((row) => row.id === "action:archive-workspace");
    expect([archives({}), archives({ loading: true }), archives({ workspace: null })]).toEqual([true, false, false]);
  });

  it("finds what the sidebar lists on another computer before it was ever opened, once", () => {
    const key = (last: string) => `remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-22222222222${last}`;
    const row = (last: string, label: string) => ({ key: key(last), label, updatedAt: 5, repository: { key: "h:web", name: "web" } });
    const opened = workspace(key("1"), { path: key("1"), repoRoot: key("1"), repoSlug: key("1"), title: "Opened" });
    const found = unopenedMachineWorkspaces([row("1", "Opened"), row("2", "Fix the export")], [opened]);
    expect(found.map(({ workspace }) => workspace.id)).toEqual([key("2")]);
    const [entry] = workspacePaletteEntries(found.map(({ workspace }) => workspace), [], "active", undefined, { computerOf: () => "Studio", repositoryOf: ({ id }) => found.find(({ workspace }) => workspace.id === id)?.repository });
    expect(entry).toMatchObject({ label: "Fix the export", workspace: { projectName: "web", placement: "Studio" }, timestamp: 5 });
    expect(entry!.keywords).toContain("web");
  });

  it("offers the next chat that needs you for Local and cloud, on any page", () => {
    for (const input of [
      capabilityInput,
      { ...capabilityInput, workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "stopped" },
      { ...capabilityInput, workspace: null, folder: null, onWorkspacePage: false },
    ]) {
      const entry = actionPaletteEntries(paletteCapabilities(input))
        .find((row) => row.id === "action:next-chat-needs-you");
      expect(entry).toMatchObject({ label: "Next chat that needs you", shortcut: "⇧⌘U" });
    }
  });

  it.each(["ready", "busy"])(
    "offers cloud code/files/terminal actions, with no Local-only tools: %s",
    (status) => {
      const capabilities = paletteCapabilities({
        ...capabilityInput,
        workspace: cloud,
        folder: cloud.path,
        localOwner: false,
        cloudStatus: status,
      });
      const ids = actionPaletteEntries(capabilities).map((entry) => entry.id);
      expect(ids).toContain("action:files");
      expect(ids).toContain("action:new-terminal");
      expect(ids).not.toContain("action:browser");
      expect(ids).not.toContain("action:reveal-folder");
      expect(ids).not.toContain("action:open-folder");
    },
  );

  it.each([
    undefined,
    "stopped",
    "archived",
    "failed",
    "provisioning",
    "waking",
    "stopping",
    "deleted",
  ])(
    "does not offer worker actions or file reads for an unavailable cloud workspace: %s",
    (status) => {
      const capabilities = paletteCapabilities({
        ...capabilityInput,
        workspace: cloud,
        folder: cloud.path,
        localOwner: false,
        cloudStatus: status,
      });
      expect(capabilities.workspace).toBe(false);
      // Archive is a lifecycle request, not a worker action: it stays offered
      // while the machine is unavailable, as in the right-click menu.
      expect(
        actionPaletteEntries(capabilities).filter(
          (entry) => entry.group === "Workspace actions",
        ).map((entry) => entry.id),
      ).toEqual(["action:archive-workspace"]);
    },
  );

  it.each([
    { loading: true },
    { onWorkspacePage: false },
    { workspace: null },
    { workspace: { ...local, archivedAt: 100 } },
    { workspace: { ...local, present: false } },
    {
      workspace: cloud,
      folder: cloud.path,
      cloudStatus: "ready",
      cloudCanEdit: false,
    },
  ])(
    "withholds workspace commands without a current usable destination: %j",
    (change) => {
      expect(
        paletteCapabilities({ ...capabilityInput, ...change }).workspace,
      ).toBe(false);
    },
  );

  it("offers Copy chat as Markdown for an active Local, cloud or read-only chat", () => {
    const ids = (change: Partial<Parameters<typeof paletteCapabilities>[0]>) =>
      actionPaletteEntries(paletteCapabilities({ ...capabilityInput, ...change })).map((entry) => entry.id);
    expect(ids({})).not.toContain("action:copy-chat");
    expect(ids({ activeChat: true })).toContain("action:copy-chat");
    expect(
      ids({ activeChat: true, workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "stopped" }),
    ).toContain("action:copy-chat");
    expect(ids({ activeChat: true, workspace: { ...local, archivedAt: 100 } })).toContain("action:copy-chat");
    expect(ids({ activeChat: true, onWorkspacePage: false })).not.toContain("action:copy-chat");
    expect(
      actionPaletteEntries(paletteCapabilities({ ...capabilityInput, activeChat: true })).find(
        (entry) => entry.id === "action:copy-chat",
      ),
    ).toMatchObject({ label: "Copy chat as Markdown", shortcut: "⌥⌘C" });
  });

  it("offers Review changes for an active chat in an editable Local or cloud code workspace", () => {
    const ids = (change: Partial<Parameters<typeof paletteCapabilities>[0]>) =>
      actionPaletteEntries(paletteCapabilities({ ...capabilityInput, ...change })).map((entry) => entry.id);
    expect(ids({})).not.toContain("action:review-changes");
    expect(ids({ activeChat: true })).toContain("action:review-changes");
    expect(ids({ activeChat: true, workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "ready" }))
      .toContain("action:review-changes");
    expect(ids({ activeChat: true, workspace: cloud, folder: cloud.path, localOwner: false, cloudStatus: "stopped" }))
      .not.toContain("action:review-changes");
    expect(ids({ activeChat: true, workspace: { ...local, archivedAt: 100 } })).not.toContain("action:review-changes");
  });

  it("does not offer coding-chat actions in Design", () => {
    const capabilities = paletteCapabilities({
      ...capabilityInput,
      workspace: { ...local, kind: "design" },
    });
    expect(capabilities.codeWorkspace).toBe(false);
    expect(capabilities.workspace).toBe(true);
  });

  it("matches Settings visibility and never exposes Internal", () => {
    const context = {
      local: true,
      cloudEnabled: true,
      terminalAgentsEnabled: false,
      computerUseSectionActive: true,
      simulatorsActive: false,
      internalUser: true,
      localStorageSupported: true,
    };
    const ids = (overrides: Partial<typeof context>) =>
      settingsPaletteEntries({ ...context, ...overrides }).map((entry) => entry.id);
    const localIds = ids({});
    expect(localIds).toContain("settings:appearance");
    expect(localIds).not.toContain("settings:cloud-computer");
    expect(localIds).not.toContain("settings:internal");
    expect(localIds).not.toContain("settings:terminal-agents");
    expect(localIds).not.toContain("settings:computer-use");
    const cloudIds = ids({ local: false });
    expect(cloudIds).toContain("settings:cloud-computer");
    expect(cloudIds).not.toContain("settings:environment");
    // An organization's General holds only this Mac's computer use rows.
    expect(cloudIds).toContain("settings:general");
    expect(ids({ local: false, computerUseSectionActive: false })).not.toContain(
      "settings:general",
    );
    expect(ids({ computerUseSectionActive: false })).toContain("settings:general");
    for (const unified of [false, true])
      for (const query of ["send messages with", "send key", "enter"])
        expect(selectPaletteEntries(settingsPaletteEntries({ ...context, unified }), "settings", query)[0]?.id).toBe("settings:general");
    // Local Storage describes this Mac for every owner, and only in the Mac app.
    expect(localIds).toContain("settings:local-storage");
    expect(cloudIds).toContain("settings:local-storage");
    expect(ids({ localStorageSupported: false })).not.toContain("settings:local-storage");
    expect(ids({ local: false, localStorageSupported: false })).not.toContain("settings:local-storage");
  });
});

describe("command search", () => {
  it("keeps distinct literal paths selectable after cmdk trims item values", () => {
    const entries = filePaletteEntries(
      local.path,
      ["same.ts", "same.ts "],
      "same",
      [],
    );
    expect(new Set(entries.map((entry) => entry.id.trim())).size).toBe(2);
    expect(entries.map((entry) => entry.target)).toEqual([
      { type: "file", folder: local.path, path: "same.ts" },
      { type: "file", folder: local.path, path: "same.ts " },
    ]);
    const workspaces = workspacePaletteEntries(
      [workspace("folder:/repo/same"), workspace("folder:/repo/same ")],
      [],
      "active",
    );
    expect(new Set(workspaces.map((entry) => entry.id.trim())).size).toBe(2);
  });

  it("keeps literal filenames and exact workspace identity, prioritizes recent files and bounds results", () => {
    const paths = [
      " spaced file.ts ",
      "src/agent.tsx",
      ...Array.from({ length: 1_000 }, (_, i) => `src/file-${i}.ts`),
    ];
    const entries = filePaletteEntries(cloud.path, paths, "", [
      "src/agent.tsx",
      "deleted.ts",
    ]);
    expect(entries).toHaveLength(80);
    expect(entries[0].target).toEqual({
      type: "file",
      folder: cloud.path,
      path: "src/agent.tsx",
    });
    expect(entries[1].target).toMatchObject({ path: " spaced file.ts " });
    const matches = filePaletteEntries(local.path, paths, "agt", []);
    expect(matches.map((entry) => entry.label)).toEqual(["agent.tsx"]);
  });

  it("searches aliases and respects the active category", () => {
    const entries = [
      ...actionPaletteEntries(paletteCapabilities(capabilityInput)),
      ...settingsPaletteEntries({
        local: true,
        cloudEnabled: false,
        terminalAgentsEnabled: false,
        computerUseSectionActive: true,
        simulatorsActive: false,
        internalUser: false,
        localStorageSupported: true,
      }),
    ];
    expect(
      selectPaletteEntries(entries, "settings", "font").map(
        (entry) => entry.id,
      ),
    ).toContain("settings:appearance");
    expect(selectPaletteEntries(entries, "actions", "font")).toEqual([]);
    for (const word of ["change", "remap", "keys"]) {
      expect(selectPaletteEntries(entries, "all", word).map(({ label }) => label)).toContain("Keyboard shortcuts");
    }
    expect(selectPaletteEntries(entries, "all", "zzzz-absent")).toEqual([]);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
  });

  it("bounds large chat/workspace lists before cmdk renders them", () => {
    const many = Array.from({ length: 1_000 }, (_, i) =>
      workspace(`branch-${i}`),
    );
    const entries = workspacePaletteEntries(many, [], "active");
    expect(selectPaletteEntries(entries, "all", "")).toHaveLength(5);
    expect(selectPaletteEntries(entries, "workspaces", "")).toHaveLength(100);
    expect(selectPaletteEntries(entries, "all", "branch")).toHaveLength(20);
  });

  it.each(["কোড", "କୋଡ", "கோடு", "क़िला"])("finds both canonical spellings of %s", title => {
    const entries = workspacePaletteEntries([{ ...workspace("indic"), title: title.normalize("NFC") }], [], "active");
    for (const form of ["NFC", "NFD"] as const) {
      expect(selectPaletteEntries(entries, "workspaces", title.normalize(form))).toEqual(entries);
    }
  });
});

describe("palette match ranking", () => {
  const titled = (id: string, title: string, lastActiveAt: number, overrides: Partial<Workspace> = {}) =>
    workspace(id, { title, lastActiveAt, branch: `zeros/${id}`, ...overrides });
  const labels = (entries: ReturnType<typeof selectPaletteEntries>) => entries.map((entry) => entry.label);

  it("ranks exact, prefix, word-prefix, substring, then scattered workspace names", () => {
    const rows = [
      titled("w1", "my-api-index-new", 900),
      titled("w2", "maintenance-x", 800),
      titled("w3", "domain-tools", 700),
      titled("w4", "feature/main-nav", 600, {
        organizationId: "org-a",
        placement: "cloud",
        path: "cloud://org-a/w4",
        repoRoot: "cloud://org-a/w4",
      }),
      titled("w5", "build_main", 500),
      titled("w6", "main", 100),
    ];
    const entries = workspacePaletteEntries(rows, [], "active");
    expect(labels(selectPaletteEntries(entries, "workspaces", "main"))).toEqual([
      "main",
      "maintenance-x",
      "feature/main-nav",
      "build_main",
      "domain-tools",
      "my-api-index-new",
    ]);
    expect(labels(selectPaletteEntries(entries, "all", "MAIN"))[0]).toBe("main");
  });

  it("puts prefix and word-prefix matches first for a single letter", () => {
    const rows = [
      titled("w1", "a-docs", 900),
      titled("w2", "xdx", 800),
      titled("w3", "deploy", 700),
      titled("w4", "fix-dashboard", 600),
    ];
    const entries = workspacePaletteEntries(rows, [], "active");
    expect(labels(selectPaletteEntries(entries, "workspaces", "d"))).toEqual([
      "deploy",
      "a-docs",
      "fix-dashboard",
      "xdx",
    ]);
  });

  it("requires every word of a multi-word chat query and ranks by the worst word", () => {
    const parent = workspace("parent");
    const chats = [
      { ...chat("c1", parent.path, 900), title: "Login flow cleanup" },
      { ...chat("c2", parent.path, 800), title: "Bug in login" },
      { ...chat("c3", parent.path, 700), title: "Fix login-bug" },
      { ...chat("c4", parent.path, 600), title: "Debug blogin" },
    ];
    const entries = chatPaletteEntries(chats, [parent], [parent], 1_000);
    expect(labels(selectPaletteEntries(entries, "chats", "login bug"))).toEqual([
      "Bug in login",
      "Fix login-bug",
      "Debug blogin",
    ]);
  });

  it("ranks a name that starts with the whole multi-word query above split matches", () => {
    const rows = [
      titled("w1", "main", 900, { branch: "api-gateway" }),
      titled("w2", "main api", 100),
    ];
    const workspaces = workspacePaletteEntries(rows, [], "active");
    expect(labels(selectPaletteEntries(workspaces, "workspaces", "main api"))).toEqual(["main api", "main"]);

    const parent = workspace("parent", { title: "login-service" });
    const chats = chatPaletteEntries(
      [
        { ...chat("c1", parent.path, 900), title: "Fix" },
        { ...chat("c2", parent.path, 100), title: "Fix login bug" },
      ],
      [parent],
      [parent],
      1_000,
    );
    expect(labels(selectPaletteEntries(chats, "chats", "fix login"))).toEqual(["Fix login bug", "Fix"]);
  });

  it("keeps file order and places files after equal-tier names on All", () => {
    const files = filePaletteEntries(local.path, ["src/button.tsx", "lib/button-group.tsx"], "button", []);
    const workspaces = workspacePaletteEntries(
      [titled("w1", "button", 900), titled("w2", "button-bar", 800)],
      [],
      "active",
    );
    const all = selectPaletteEntries([...files, ...workspaces], "all", "button");
    expect(all.map((entry) => `${entry.category}:${entry.label}`)).toEqual([
      "workspaces:button",
      "workspaces:button-bar",
      "files:button.tsx",
      "files:button-group.tsx",
    ]);
    expect(selectPaletteEntries(files, "files", "button")).toEqual(files);
  });

  const remotePath = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  it.each([
    ["this Mac", titled("w1", "card-payments", 900)],
    ["the cloud", titled("w1", "card-payments", 900, { placement: "cloud", path: "cloud://org-a/w1", repoRoot: "cloud://org-a/w1" })],
    ["another computer", titled("w1", "card-payments", 900, { placement: "remote" as Workspace["placement"], path: remotePath, repoRoot: remotePath })],
  ])("finds chats on %s by whole words only, workspaces by scattered letters too", (_where, row) => {
    const chats = chatPaletteEntries(
      [
        { ...chat("open", row.path, 900), title: "Check that product photos load quickly", agentName: "Claude" },
        { ...chat("closed", row.path, 800), title: "Clean up the sort order per category", archived: true },
      ],
      [row],
      [row],
      1_000,
    );
    const entries = [...workspacePaletteEntries([row], [], "active"), ...chats];
    const ids = (category: "all" | "chats", query: string) =>
      selectPaletteEntries(entries, category, query).map((entry) => entry.target.type === "chat" ? entry.target.chatId : entry.category);
    expect(ids("all", "cpay")).toEqual(["workspaces"]);
    expect(ids("chats", "cpay")).toEqual([]);
    expect(ids("chats", "photo quick")).toEqual(["open"]);
    expect(ids("chats", "photo cpay")).toEqual([]);
    expect(ids("chats", "sort")).toEqual(["closed"]);
    // By its workspace, its branch and its agent.
    expect(ids("chats", "card-pay")).toEqual(["open", "closed"]);
    expect(ids("chats", "zeros/w1")).toEqual(["open", "closed"]);
    expect(ids("chats", "claude")).toEqual(["open"]);
    expect(ids("chats", "clde")).toEqual([]);
  });

  it("finds a chat title with or without its apostrophe", () => {
    const parent = workspace("parent");
    const chats = chatPaletteEntries([{ ...chat("c1", parent.path), title: "Let’s talk" }], [parent], [parent], 1_000);
    for (const query of ["lets talk", "let's talk", "let’s"]) expect(labels(selectPaletteEntries(chats, "chats", query))).toEqual(["Let’s talk"]);
  });

  it("ranks a detail or keyword match after any name match", () => {
    const rows = [
      titled("w1", "Planner", 900, { branch: "main" }),
      titled("w2", "domain-x", 800),
    ];
    const entries = workspacePaletteEntries(rows, [], "active");
    expect(labels(selectPaletteEntries(entries, "workspaces", "main"))).toEqual(["domain-x", "Planner"]);
  });
});

describe("a workspace and its only chat with one name", () => {
  const remotePath = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const boston = workspace("w1", { title: "boston", branch: "zeros/w1", lastActiveAt: 900 });
  const only = (row: Workspace, overrides: Partial<ChatThread> = {}): ChatThread => ({ ...chat("c1", row.path, 900), title: "boston", ...overrides });
  const list = (rows: Workspace[], chats: ChatThread[], category: "all" | "chats" = "all", query = "boston") =>
    selectPaletteEntries([...workspacePaletteEntries(rows, [], "active"), ...chatPaletteEntries(chats, rows, rows, 1_000)], category, query)
      .map(({ target }) => target.type === "chat" ? target.chatId : target.type === "workspace" ? target.workspace.id : target.type);

  it.each([
    ["this Mac", boston],
    ["the cloud", { ...boston, placement: "cloud" as const, path: "cloud://org-a/w1", repoRoot: "cloud://org-a/w1" }],
  ])("stands once on All, on %s, and Chats keeps the chat", (_where, row) => {
    for (const query of ["", "boston"]) {
      expect(list([row], [only(row)], "all", query)).toEqual(["w1"]);
      expect(list([row], [only(row)], "chats", query)).toEqual(["c1"]);
    }
  });

  it("stands twice for a computer's workspace until this window has opened it", () => {
    const row = { ...boston, placement: "remote" as Workspace["placement"], path: remotePath, repoRoot: remotePath };
    expect(list([row], [only(row)])).toEqual(["w1", "c1"]);
    publishRemoteProject(remotePath, "web");
    try {
      expect(list([row], [only(row)])).toEqual(["w1"]);
    } finally {
      forgetRemoteProject(remotePath);
    }
  });

  it("keeps the chat where its workspace's row says or opens something else", () => {
    const second = { ...chat("c2", boston.path, 800), title: "Fix the export" };
    expect(list([boston], [only(boston), second])).toEqual(["w1", "c1", "c2"]);
    expect(list([boston], [only(boston, { title: "Boston" })])).toEqual(["w1", "c1"]);
    expect(list([boston], [only(boston, { folder: `${boston.path}/src` })])).toEqual(["w1", "c1"]);
    expect(list([boston], [only(boston, { archived: true })])).toEqual(["w1", "c1"]);
    // A closed chat is none of the open ones, and keeps its row.
    expect(list([boston], [only(boston), { ...second, archived: true }])).toEqual(["w1", "c2"]);
  });

  it("keeps the chat wherever its workspace isn't listed", () => {
    expect(list([boston], [only(boston, { agentName: "Claude" })], "all", "claude")).toEqual(["c1"]);
    const newer = Array.from({ length: 5 }, (_, i) => workspace(`n${i}`, { lastActiveAt: 1_000 + i }));
    expect(list([...newer, boston], [only(boston)], "all", "")).toEqual(["n4", "n3", "n2", "n1", "n0", "c1"]);
  });

  it("fills the place of a hidden chat with the next one", () => {
    const others = workspace("w2", { title: "denver" });
    const chats = Array.from({ length: 6 }, (_, i) => ({ ...chat(`d${i}`, others.path, 800 - i), title: `Task ${i}` }));
    expect(list([boston, others], [only(boston), ...chats], "all", "")).toEqual(["w1", "w2", "d0", "d1", "d2", "d3", "d4"]);
  });

  it("leaves two workspaces with one name as two rows", () => {
    const twin = { ...boston, id: "w3", path: "/repo/w3", lastActiveAt: 800 };
    expect(list([boston, twin], [only(boston), { ...only(twin), id: "c3" }])).toEqual(["w1", "w3"]);
  });
});

describe("Design in ⌘K", () => {
  const ran: string[] = [];
  const found = (id: string, group: string, label: string, first = false, extra: Partial<DesignPaletteEntry> = {}): DesignPaletteEntry =>
    ({ id, group, label, icon: "command", first, run: () => ran.push(id), ...extra });
  const design = designActionEntries([
    found("bold", "Heading", "Bold", false, { keywords: ["weight"] }),
    found("copy", "Heading", "Copy", true),
    found("fit", "This page", "Show everything", true),
    found("pricing", "Frames", "Pricing", false, { icon: "frame", detail: "Page 1" }),
    found("price", "Layers", "$24", false, { icon: "text", detail: "Pricing" }),
  ]);
  const app = actionPaletteEntries(paletteCapabilities(capabilityInput));
  const all = [...design, ...app];
  const labels = (entries: PaletteEntry[]) => entries.map((entry) => entry.label);

  it("lists the few usual commands until something is typed", () => {
    expect(labels(selectPaletteEntries(all, "design", ""))).toEqual(["Copy", "Show everything"]);
    expect(selectPaletteEntries(all, "all", "").some((entry) => entry.category === "design")).toBe(false);
  });

  it("finds every command, frame and layer by name, and a layer not by its frame", () => {
    expect(labels(selectPaletteEntries(design, "design", "weight"))).toEqual(["Bold"]);
    expect(labels(selectPaletteEntries(design, "design", "pric"))).toEqual(["Pricing"]);
    expect(labels(selectPaletteEntries(design, "all", "24"))).toEqual(["$24"]);
    const sentence = (wordsOnly: boolean) => designActionEntries([found("s", "Layers", "A home for every team", false, { wordsOnly })]);
    expect(selectPaletteEntries(sentence(true), "design", "hey")).toEqual([]);
    const quote = designActionEntries([found("q", "Layers", "Let’s talk", false, { wordsOnly: true })]);
    for (const words of ["lets talk", "let's", "let’s talk"]) expect(selectPaletteEntries(quote, "design", words)).toHaveLength(1);
    expect(selectPaletteEntries(sentence(false), "design", "hey")).toHaveLength(1);
  });

  it("goes on to the rest of the app below what the tab has", () => {
    const [first, ...rest] = selectPaletteEntries([...app, ...design, ...designActionEntries([found("theme", "Layers", "Our dark themes")])], "design", "theme");
    expect(first?.label).toBe("Our dark themes");
    expect(rest.every((entry) => entry.category !== "design")).toBe(true);
    expect(selectPaletteEntries(app, "design", "")).toEqual([]);
  });

  it("keeps on All what Enter does without the tab, with its names below", () => {
    const names = designActionEntries([found("settings", "Frames", "Settings"), found("chat", "Layers", "New chat"), found("plans", "Frames", "Plans")]);
    for (const words of ["settings", "new chat", "chat"]) {
      const alone = selectPaletteEntries(app, "all", words);
      const both = selectPaletteEntries([...names, ...app], "all", words);
      expect(both[0]).toBe(alone[0]);
      expect(both.slice(1, alone.length + 1).some((entry) => entry.category === "design")).toBe(true);
    }
    expect(selectPaletteEntries([...names, ...app], "all", "plans")[0]?.label).toBe("Plans");
  });

  it("gives each group its own room, and runs what the tab gave it", () => {
    const layers = designActionEntries(Array.from({ length: 200 }, (_, index) => found(`l${index}`, "Layers", `Card ${index}`)));
    const rows = selectPaletteEntries([...layers, ...designActionEntries([found("f", "Frames", "All the cards")])], "design", "card");
    expect(rows).toHaveLength(21);
    expect(rows.at(-1)?.label).toBe("All the cards");
    const { target } = design[1]!;
    if (target.type === "design") target.run();
    expect(ran).toEqual(["copy"]);
  });
});

it("offers terminal agents in Local and Cloud but only ordinary terminals on another computer", () => {
  const remote = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  for (const folder of [local.path, cloud.path, remote]) {
    const ids = actionPaletteEntries(paletteCapabilities({ ...capabilityInput, folder, terminalAgents: true, cloudStatus: "ready" })).map(entry => entry.id);
    expect(ids.includes("action:new-terminal-agent")).toBe(folder !== remote);
    expect(ids).toContain("action:new-terminal");
  }
});
