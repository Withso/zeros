import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { Project } from "../../state/projects-store";
import type { ChatThread } from "../../state/store";
import {
  chatPaletteEntries,
  messageMatchLine,
  messagePaletteEntries,
  projectPaletteEntries,
  projectSettingsPaletteEntries,
  selectPaletteEntries,
  settingsPaletteEntries,
} from "../command-palette-model";
import {
  MESSAGE_SEARCH_CLOUD_WORKSPACES,
  messageSearchPlan,
  searchPaletteMessages,
} from "../command-palette-messages";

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
function chat(id: string, folder: string, overrides: Partial<ChatThread> = {}): ChatThread {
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
    updatedAt: 100,
    ...overrides,
  };
}
function project(id: string, repoRoot: string, name = id): Project {
  return { id, name, repoRoot, repoSlug: `example/${id}`, originUrl: null, addedAt: 1 };
}

const local = workspace("local");
const cloud = workspace("cloud", {
  organizationId: "org-a",
  placement: "cloud",
  path: "cloud://org-a/cloud",
  repoRoot: "cloud://org-a/cloud",
});
const archived = workspace("archived", { archivedAt: 50 });
/** Every test chat is then "Older", in any time zone. */
const NOW = 40 * 86_400_000;

describe("closed chats", () => {
  it("lists closed chats below open ones in Local and cloud, never in archived workspaces", () => {
    const chats = [
      chat("closed local", local.path, { archived: true, updatedAt: 900 }),
      chat("open", local.path, { updatedAt: 10 }),
      chat("closed cloud", cloud.path, { archived: true, updatedAt: 800 }),
      chat("closed in archive", archived.path, { archived: true }),
    ];
    const entries = chatPaletteEntries(chats, [local, cloud, archived], [local, cloud, archived], NOW);
    expect(entries.map((entry) => [entry.label, entry.group])).toEqual([
      ["open", "Older"],
      ["closed local", "Closed chats"],
      ["closed cloud", "Closed chats"],
    ]);
    // A better-matching closed chat still sorts after every open match.
    const ranked = selectPaletteEntries(
      chatPaletteEntries(
        [chat("deploy", local.path, { archived: true }), chat("my deploy notes", local.path)],
        [local],
        [local],
        NOW,
      ),
      "chats",
      "deploy",
    );
    expect(ranked.map((entry) => entry.label)).toEqual(["my deploy notes", "deploy"]);
  });
});

describe("projects", () => {
  it("finds a project with no workspaces and hides cloud projects this owner cannot create in", () => {
    const projects = [project("solo", "/code/solo"), project("hosted", "cloud://org-a/hosted")];
    const entries = projectPaletteEntries(projects, (row) => !row.repoRoot.startsWith("cloud://"));
    expect(entries.map((entry) => [entry.label, entry.category, entry.target])).toEqual([
      ["solo", "projects", { type: "project", projectId: "solo" }],
    ]);
    expect(selectPaletteEntries(entries, "all", "solo").map((entry) => entry.group)).toEqual(["Projects"]);
    expect(projectPaletteEntries(projects, () => true)).toHaveLength(2);
  });
});

describe("Settings pages", () => {
  const context = {
    local: false,
    cloudEnabled: true,
    terminalAgentsEnabled: false,
    computerUseSectionActive: true,
    simulatorsActive: false,
    internalUser: false,
    localStorageSupported: true,
    unified: true,
  };
  it("offers Connections and Members exactly when the Settings rail does", () => {
    const ids = (overrides: object) =>
      settingsPaletteEntries({ ...context, ...overrides }).map((entry) => entry.id);
    expect(ids({ organizationGithub: true, organizationMembers: true })).toEqual(
      expect.arrayContaining(["settings:org-github", "settings:org-members"]),
    );
    expect(ids({})).not.toContain("settings:org-github");
    expect(ids({})).not.toContain("settings:org-members");
    expect(ids({ local: true, organizationGithub: true })).not.toContain("settings:org-github");
    const connections = settingsPaletteEntries({ ...context, organizationGithub: true });
    expect(selectPaletteEntries(connections, "settings", "connections")[0]?.label).toBe("Connections");
  });

  it("opens each project's settings by its name, Local and cloud", () => {
    const entries = projectSettingsPaletteEntries([
      project("zeros", "/code/zeros"),
      project("hosted", "cloud://org-a/hosted"),
    ]);
    expect(selectPaletteEntries(entries, "settings", "hosted").map((entry) => entry.target)).toEqual([
      { type: "project-settings", projectId: "hosted" },
    ]);
    expect(entries.map((entry) => entry.group)).toEqual(["Project settings", "Project settings"]);
  });
});

describe("message search", () => {
  it("needs three letters and searches Local once and the newest cloud workspaces by folder", () => {
    const clouds = Array.from({ length: MESSAGE_SEARCH_CLOUD_WORKSPACES + 2 }, (_, i) =>
      workspace(`c${i}`, { path: `cloud://org-a/c${i}`, lastActiveAt: i }),
    );
    expect(messageSearchPlan("ab", [local])).toBeNull();
    const plan = messageSearchPlan("  flaky test ", [local, ...clouds]);
    expect(plan).toMatchObject({ query: "flaky test", local: true });
    expect(plan?.cloudFolders).toHaveLength(MESSAGE_SEARCH_CLOUD_WORKSPACES);
    expect(plan?.cloudFolders[0]).toBe(`cloud://org-a/c${MESSAGE_SEARCH_CLOUD_WORKSPACES + 1}`);
    expect(messageSearchPlan("flaky", [cloud])).toEqual({
      query: "flaky",
      local: false,
      cloudFolders: [cloud.path],
    });
  });

  const target = {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  };
  const remoteRows = [
    { ...local, path: remoteWorkspaceKey(target) },
    { ...local, id: remoteScopedId(target, "workspace") },
    { ...local, path: "REMOTE://bad", placement: "local" as const },
    { ...local, placement: "remote" } as unknown as Workspace,
    { ...cloud, id: "remote:bad" },
    { ...cloud, repoRoot: "remote://bad" },
    { ...cloud, repoSlug: "Remote:bad" },
    { ...cloud, parentWorkspaceId: "remote:" },
  ];

  it.each(remoteRows)("never searches Local or Cloud for a remote row %#", async (row) => {
    const search = vi.fn(async () => []);
    const plan = messageSearchPlan("needle", [row]);
    if (plan) await searchPaletteMessages(plan, search);
    expect(search).not.toHaveBeenCalled();
  });

  it("does not substitute Local for a Cloud row missing its Cloud path", () => {
    const incomplete = { ...cloud, path: local.path };
    expect(messageSearchPlan("needle", [incomplete])).toBeNull();
    expect(messageSearchPlan("needle", [incomplete, cloud])).toEqual({
      query: "needle", local: false, cloudFolders: [cloud.path],
    });
  });

  const organizationLocal = workspace("legacy", { organizationId: "org-a", placement: "local" });
  it.each([
    { name: "Personal", rows: [local] },
    { name: "organization-local", rows: [organizationLocal] },
    { name: "both Local owners", rows: [local, organizationLocal] },
  ])("searches $name once and only the genuine Cloud folder in a mixed list", async ({ rows }) => {
    const search = vi.fn(async () => []);
    const plan = messageSearchPlan("  needle  ", [
      ...remoteRows, ...rows, workspace("other", { path: "cloud://org-a/other" }),
    ]);
    await searchPaletteMessages(plan!, search);
    expect(search.mock.calls).toEqual([["needle", 40], ["needle", 10, "cloud://org-a/other"]]);
  });

  it("merges sources, keeps going when one fails and reports when all fail", async () => {
    const search = vi.fn(async (_query: string, _limit: number, folder?: string) => {
      if (folder === "cloud://org-a/down") throw new Error("offline");
      return [{
        chatId: folder ? "cloud-chat" : "local-chat",
        msgId: "m",
        payload: JSON.stringify({ text: "first line\nthe flaky test again" }),
        createdAt: folder ? 2 : 1,
      }];
    });
    const result = await searchPaletteMessages(
      { query: "flaky", local: true, cloudFolders: [cloud.path, "cloud://org-a/down"] },
      search,
    );
    expect(search).toHaveBeenCalledWith("flaky", 40);
    expect(search).toHaveBeenCalledWith("flaky", 10, cloud.path);
    expect(result.failed).toBe(false);
    expect(result.hits.map((hit) => [hit.chatId, hit.line])).toEqual([
      ["local-chat", "the flaky test again"],
      ["cloud-chat", "the flaky test again"],
    ]);
    const down = await searchPaletteMessages(
      { query: "flaky", local: false, cloudFolders: ["cloud://org-a/down"] },
      search,
    );
    expect(down).toEqual({ hits: [], failed: true });
  });

  it("shows one row per visible chat, newest first, with the matching line", () => {
    const chats = [
      chat("plain title", local.path),
      chat("cloud chat", cloud.path),
      chat("hidden", "/elsewhere"),
    ];
    const hits = [
      { chatId: "plain title", msgId: "old", line: "older flaky", createdAt: 1 },
      { chatId: "plain title", msgId: "new", line: "newer flaky", createdAt: 5 },
      { chatId: "cloud chat", msgId: "c", line: "cloud flaky", createdAt: 3 },
      { chatId: "hidden", msgId: "h", line: "flaky", createdAt: 9 },
    ];
    const entries = messagePaletteEntries(hits, chats, [local, cloud], [local, cloud]);
    expect(entries.map((entry) => [entry.label, entry.detail, entry.group])).toEqual([
      ["plain title", "newer flaky", "Messages"],
      ["cloud chat", "cloud flaky", "Messages"],
    ]);
    // The engine matched the text, so the rows stay for any query, after name matches.
    const all = [...chatPaletteEntries(chats, [local, cloud], [local, cloud], NOW), ...entries];
    expect(selectPaletteEntries(all, "all", "flaky").map((entry) => entry.group)).toEqual(["Messages", "Messages"]);
    expect(selectPaletteEntries(all, "chats", "cloud").map((entry) => entry.group)).toEqual([
      "Older",
      "Messages",
      "Messages",
    ]);
  });

  it("trims the matching line around the query", () => {
    expect(messageMatchLine("intro\n\n  Found the FLAKY bit  ", "flaky")).toBe("Found the FLAKY bit");
    const long = `${"x".repeat(100)} flaky ${"y".repeat(200)}`;
    const line = messageMatchLine(long, "flaky");
    expect(line.startsWith("…")).toBe(true);
    expect(line.endsWith("…")).toBe(true);
    expect(line).toContain("flaky");
    expect(messageMatchLine("no match here", "flaky")).toBe("no match here");
  });
});
