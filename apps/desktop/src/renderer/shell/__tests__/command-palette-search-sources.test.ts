import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { Project } from "../../state/projects-store";
import type { ChatThread } from "../../state/store";
import {
  chatPaletteEntries,
  messageMatchLine,
  messagePaletteEntries,
  openableLocalChatIds,
  projectPaletteEntries,
  projectSettingsPaletteEntries,
  selectPaletteEntries,
  settingsPaletteEntries,
} from "../command-palette-model";
import {
  MESSAGE_SEARCH_CLOUD_WORKSPACES,
  MESSAGE_SEARCH_REMOTE_WORKSPACES,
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
    await searchPaletteMessages(plan!, search, { localChatIds: ["a", "b"] });
    expect(search.mock.calls).toEqual([["needle", 40, undefined, ["a", "b"]], ["needle", 10, "cloud://org-a/other"]]);
  });

  it("asks nothing when no chat here can be opened, and calls that no failure", async () => {
    const search = vi.fn(async () => []);
    const plan = messageSearchPlan("needle", [local])!;
    expect(await searchPaletteMessages(plan, search, { localChatIds: [] })).toEqual({ hits: [], failed: false });
    expect(search).not.toHaveBeenCalled();
  });

  it("looks in every chat here that can be opened, and in no other", () => {
    const design = workspace("design", { kind: "design" });
    const otherOrganization = workspace("other", { organizationId: "org-b", placement: "local" });
    const there = workspace("there", { path: remoteWorkspaceKey(target) });
    const chats = [
      chat("open", local.path),
      chat("closed", local.path, { archived: true }),
      chat("in an archived workspace", archived.path),
      chat("closed in an archived workspace", archived.path, { archived: true }),
      chat("of a removed repository", "/gone/checkout"),
      chat("of another organization", otherOrganization.path),
      chat("in a design workspace", design.path),
      chat("in the cloud", cloud.path),
      chat("on another computer", there.path),
    ];
    const visible = [local, archived, design, cloud, there];
    const all = [...visible, otherOrganization];
    const ids = openableLocalChatIds(chatPaletteEntries(chats, visible, all, NOW));
    expect(ids).toEqual(["closed", "in an archived workspace", "open"]);
    // The same chats get a row when all of them match.
    const hits = chats.filter((row) => row.folder.startsWith("/")).map((row) => ({ chatId: row.id, msgId: "m", line: "needle", createdAt: 1 }));
    expect(messagePaletteEntries(hits, chats, visible, all).map((entry) => entry.label).sort()).toEqual(ids);
    // An answer or a rename moves chats in the list; it doesn't change where to look.
    const moved = chats.map((row, index) => ({ ...row, updatedAt: 1000 - index }));
    expect(openableLocalChatIds(chatPaletteEntries(moved, visible, all, NOW))).toEqual(ids);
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
      { localChatIds: ["local-chat"] },
    );
    expect(search).toHaveBeenCalledWith("flaky", 40, undefined, ["local-chat"]);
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

  describe("on other computers", () => {
    const at = (n: number) => remoteWorkspaceKey({ ...target, workspaceId: `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, "0")}` });
    const chatId = remoteScopedId(target, "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    const hit = (id: string, createdAt: number) => ({ chatId: id, msgId: `m${createdAt}`, payload: JSON.stringify({ text: "the flaky test" }), createdAt });

    it("asks for the newest workspaces that a computer can answer for, each by its key", () => {
      const rows = Array.from({ length: MESSAGE_SEARCH_REMOTE_WORKSPACES + 2 }, (_, n) => ({ key: at(n), updatedAt: n }));
      expect(messageSearchPlan("ab", [], rows)).toBeNull();
      const plan = messageSearchPlan("flaky", [], [...rows, { key: at(99), updatedAt: null }])!;
      expect([plan.local, plan.cloudFolders, plan.remoteFolders]).toEqual([false, [], rows.slice(2).reverse().map(({ key }) => key)]);
    });

    it("shows what is found here at once, and then a computer's hits with the chat's name from there", async () => {
      let answer!: () => void;
      const slow = new Promise<void>((resolve) => { answer = resolve; }), here: string[][] = [];
      const search = vi.fn(async (_query: string, _limit: number, folder?: string) => {
        if (!folder) return [hit("local-chat", 1)];
        await slow;
        return folder === at(1) ? [hit(chatId, 2)] : [];
      });
      const chatsOf = vi.fn(async (folder: string) => [chat(chatId, folder, { title: "Tests that fail now and then" })]);
      const done = searchPaletteMessages({ query: "flaky", local: true, cloudFolders: [], remoteFolders: [at(1), at(2)] }, search, { localChatIds: ["local-chat"], chatsOf, onHere: (hits) => here.push(hits.map((found) => found.chatId)) });
      await vi.waitFor(() => expect(here).toEqual([["local-chat"]]));
      answer();
      const result = await done, row = workspace("there", { id: at(1), path: at(1), repoRoot: at(1), repoSlug: at(1) });
      expect(search.mock.calls).toEqual([["flaky", 40, undefined, ["local-chat"]], ["flaky", 10, at(1)], ["flaky", 10, at(2)]]);
      // Only a workspace with a hit is asked for its chats' names.
      expect([chatsOf.mock.calls, result.failed, result.missed]).toEqual([[[at(1)]], false, undefined]);
      const entries = messagePaletteEntries(result.hits, [chat("local-chat", local.path)], [local, row], [local, row]);
      expect(entries.map((entry) => [entry.label, entry.target])).toEqual([
        ["Tests that fail now and then", { type: "chat", chatId, folder: at(1), workspace: row }],
        ["local-chat", { type: "chat", chatId: "local-chat", folder: local.path, workspace: local }],
      ]);
    });

    it("says when a computer didn't answer, and keeps the rest", async () => {
      const search = vi.fn(async (_query: string, _limit: number, folder?: string) => {
        if (folder) throw new Error("offline");
        return [hit("local-chat", 1)];
      });
      const chatsOf = async () => [];
      expect(await searchPaletteMessages({ query: "flaky", local: true, cloudFolders: [], remoteFolders: [at(1)] }, search, { localChatIds: ["local-chat"], chatsOf })).toMatchObject({ failed: false, missed: true, hits: [{ chatId: "local-chat" }] });
      expect(await searchPaletteMessages({ query: "flaky", local: false, cloudFolders: [], remoteFolders: [at(1)] }, search, { chatsOf })).toEqual({ hits: [], failed: true, missed: true });
    });

    it("finds a chat there by its name, and not by the letters of its key", () => {
      const row = workspace("there", { id: at(1), path: at(1), repoRoot: at(1), repoSlug: at(1), branch: "zeros/fix", title: "boston" });
      const entries = chatPaletteEntries([chat(chatId, at(1), { title: "Fix the login" })], [row], [row], NOW);
      const found = (query: string) => selectPaletteEntries(entries, "chats", query).length;
      expect([found("login"), found("remote"), found("bbbb")]).toEqual([1, 0, 0]);
    });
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
