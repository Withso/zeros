import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncRepository, SyncRepositoryList } from "@zeros/protocol/workspace-sync";
import { SyncEngine, SyncRootError, type SyncIdentity } from "../workspace-sync/engine";
import { SyncManager, type SyncManagerDeps } from "../workspace-sync/manager";
import * as projectIndex from "../workspace-sync/project-index";
import { listedRepositories, SyncConnectError } from "../workspace-sync/connection";
import { DeviceControlError } from "../local-commands/control";
import type { WorkspaceSyncStatus } from "../../shared/workspace-sync";

const WS = "11111111-1111-4111-8111-111111111111", DEVICE = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = { accountId: "acct-a", deviceId: DEVICE };
const WEB = { position: 0, repository: "example/web", repositoryId: "41", folder: "web" };
const API = { position: 1, repository: "example/api", repositoryId: "42", folder: "api" };
const identityOf = ({ position, repositoryId, folder }: { position: number; repositoryId: string; folder: string }): SyncRepository =>
  ({ position, repositoryId, folder });
type Answer = SyncRepositoryList["repositories"] | DeviceControlError | Error;
type Pulled = { state: "in_sync" | "retry" | "stopped"; problems: Array<{ path: string; reason: string }>; skipped: []; stopped?: "too_many_files" };

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
const emptyFolder = () => { const folder = realpathSync(mkdtempSync(join(tmpdir(), "zeros-sync-several-"))); folders.push(folder); return folder; };

/** A manager whose list answers come from `answers` in turn (the last repeats), through the same mapping main uses. */
function fixture(answers: Answer[], options: { pull?: (folder: string) => Promise<Pulled>; connect?: SyncManagerDeps["connect"]; refuse?: (folder: string) => boolean } = {}) {
  const settings = new Map<string, string>(), published: WorkspaceSyncStatus[][] = [], logs: string[] = [];
  const waits: Array<{ ms: number; resolve(): void }> = [];
  const opened: Array<[string, SyncIdentity, string | undefined]> = [], grants: Array<SyncRepository | undefined> = [];
  const completedAt: number[] = [];
  const closed = vi.fn();
  let listed = 0;
  const repositories = vi.fn(() => listedRepositories(async () => {
    const answer = answers[Math.min(listed++, answers.length - 1)]!;
    if (answer instanceof Error) throw answer;
    return { repositories: answer };
  }));
  const pull = vi.fn(options.pull ?? (async () => ({ state: "in_sync", problems: [], skipped: [] }) as Pulled));
  const manager = new SyncManager({
    settings: { get: key => settings.get(key), set: (key, value) => { settings.set(key, value); } },
    identity: () => ACCOUNT,
    repositories,
    connect: options.connect ?? (async (_id, _handlers, repository) => {
      grants.push(repository);
      return { snapshot: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, close: closed };
    }),
    setSyncing: async () => {},
    publish: statuses => {
      published.push(statuses);
      if (statuses.some(status => status.state === "in_sync")) completedAt.push(opened.length);
    },
    open: (async (folder: string, identity: SyncIdentity, _deps: unknown, repository?: { repository: string }) => {
      opened.push([folder, identity, repository?.repository]);
      if (options.refuse?.(folder)) throw new SyncRootError("other_workspace");
      return { root: realpathSync(folder), pull: () => pull(folder) };
    }) as unknown as SyncManagerDeps["open"],
    wait: (ms, wake) => new Promise<void>(resolve => { waits.push({ ms, resolve }); void wake.promise.then(resolve); }),
    log: line => { logs.push(line); },
  });
  return { manager, settings, published, completedAt, logs, waits, opened, grants, repositories, pull, closed, last: () => published.at(-1) ?? [] };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
const index = (folder: string) => JSON.parse(readFileSync(join(folder, ".zeros-sync-project.json"), "utf8"));

describe("SyncManager for a workspace of several repositories (sync-repositories-v1)", () => {
  it("never publishes in sync while a second repository is still being prepared", async () => {
    const f = fixture([[WEB, API]]);
    try {
      await f.manager.enable(WS, emptyFolder());
      await vi.waitFor(() => expect(f.completedAt).toContain(2));
      expect(f.completedAt).not.toContain(1);
    } finally { await f.manager.stop(); }
  });

  it("a passing list error creates nothing in the folder; the workspace's answer then settles it as several", async () => {
    const folder = emptyFolder();
    const f = fixture([new DeviceControlError(503, "unavailable"), [WEB, API]]);
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.waits).toHaveLength(1));
    // Neither a root engine nor an index: a 503 says nothing about the layout.
    expect(readdirSync(folder)).toEqual([]);
    expect(f.opened).toEqual([]);
    expect(f.last()).toEqual([{ workspaceId: WS, state: "paused", reason: "unreachable", problems: 0 }]);
    f.waits[0]!.resolve();
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 0 }]));
    expect(readdirSync(folder).sort()).toEqual([".zeros-sync-project.json", "api", "web"]);
    expect(index(folder)).toEqual({ version: 1, workspaceId: WS, accountId: "acct-a", repositories: [identityOf(WEB), identityOf(API)] });
    expect(f.opened).toEqual([
      [join(folder, "web"), { workspaceId: WS, accountId: "acct-a", deviceId: DEVICE, repositoryId: "41" }, "example/web"],
      [join(folder, "api"), { workspaceId: WS, accountId: "acct-a", deviceId: DEVICE, repositoryId: "42" }, "example/api"],
    ]);
    expect(f.grants).toEqual([identityOf(WEB), identityOf(API)]);
    expect(f.manager.folderFor(WS)).toBe(folder);
    expect(f.manager.itemFolderFor(WS)).toBe(folder);
    await f.manager.stop();
  });

  it.each([
    ["a rate limit", new DeviceControlError(429, "rate_limited")],
    ["a server error", new DeviceControlError(500, "internal")],
    ["the network", new TypeError("fetch failed")],
    ["a Mac that is not connected", new DeviceControlError(403, "mac_not_connected")],
    ["a lapsed login", new DeviceControlError(401, "unauthorized")],
  ])("%s never settles the folder's layout", async (_name, answer) => {
    const folder = emptyFolder();
    const f = fixture([answer]);
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.repositories).toHaveBeenCalled());
    await settle();
    expect(readdirSync(folder)).toEqual([]);
    expect(f.opened).toEqual([]);
    expect(f.grants).toEqual([]);
    await f.manager.stop();
  });

  it("a workspace hidden from this person leaves the folder empty and reports lost access", async () => {
    const folder = emptyFolder();
    const f = fixture([new DeviceControlError(404, "sync_workspace_unavailable")]);
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "error", reason: "access_revoked", problems: 0 }]));
    await settle();
    expect(readdirSync(folder)).toEqual([]);
    expect(f.opened).toEqual([]);
    expect(f.repositories).toHaveBeenCalledTimes(1);
    await f.manager.stop();
  });

  it.each([
    ["a control plane without the list", new DeviceControlError(404, "not_found")],
    ["a workspace of one", new DeviceControlError(409, "sync_repositories_single")],
  ])("%s syncs the folder as one repository, as before", async (_name, answer) => {
    const folder = emptyFolder();
    const f = fixture([answer]);
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 0 }]));
    expect(f.opened).toEqual([[folder, { workspaceId: WS, accountId: "acct-a", deviceId: DEVICE }, undefined]]);
    expect(f.grants).toEqual([undefined]);
    expect(readdirSync(folder)).not.toContain(".zeros-sync-project.json");
    await f.manager.stop();
  });

  it("a folder that already mirrors one repository is not asked about again", async () => {
    const folder = emptyFolder();
    mkdirSync(join(folder, ".zeros-sync"));
    const f = fixture([[WEB, API]]);
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()[0]?.state).toBe("in_sync"));
    expect(f.repositories).not.toHaveBeenCalled();
    // Checked when turned on, then opened by its run, as before.
    const single = [folder, { workspaceId: WS, accountId: "acct-a", deviceId: DEVICE }, undefined];
    expect(f.opened).toEqual([single, single]);
    await f.manager.stop();
  });

  it("refuses another workspace's mirror of several repositories", async () => {
    const folder = emptyFolder();
    writeFileSync(join(folder, ".zeros-sync-project.json"), JSON.stringify({ version: 1, workspaceId: "33333333-3333-4333-8333-333333333333", accountId: "acct-a", repositories: [] }));
    const f = fixture([[WEB, API]]);
    await expect(f.manager.enable(WS, folder)).rejects.toMatchObject({ code: "other_workspace" });
    expect(f.manager.folderFor(WS)).toBeUndefined();
  });

  it("one repository's problem stays its own and is named; the others keep syncing", async () => {
    const folder = emptyFolder();
    const f = fixture([[WEB, API]], { pull: async sub => sub.endsWith("api") ? { state: "stopped", problems: [], skipped: [], stopped: "too_many_files" }
      : { state: "in_sync", problems: [{ path: "a", reason: "too_large" }, { path: "b", reason: "too_large" }], skipped: [] } });
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "error", reason: "too_many_files", repository: "api", problems: 2 }]));
    expect(f.pull.mock.calls.map(([sub]) => sub)).toEqual(expect.arrayContaining([join(folder, "web"), join(folder, "api")]));
    // Log lines name a repository by its position only, never by a folder.
    expect(f.logs.join("\n")).not.toMatch(/web|api|\//);
    await f.manager.stop();
  });

  it("a repository that moved stops in its old subfolder, which is kept, and syncs into its new one", async () => {
    const folder = emptyFolder();
    let moved = false;
    const f = fixture([[WEB, API], [WEB, { ...API, folder: "service" }]], {
      pull: async sub => {
        if (sub.endsWith("api")) { moved = true; throw new SyncConnectError("unavailable", "close_4009"); }
        return { state: "in_sync", problems: [], skipped: [] };
      },
    });
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(moved).toBe(true));
    await vi.waitFor(() => expect(f.opened.map(([sub]) => sub)).toContain(join(folder, "service")));
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 1 }]));
    expect(readdirSync(folder).sort()).toEqual([".zeros-sync-project.json", "api", "service", "web"]);
    expect(index(folder).repositories).toEqual([identityOf(WEB), identityOf(API), identityOf({ ...API, folder: "service" })]);
    // The kept folder counts as not mirrored only while it is there.
    rmSync(join(folder, "api"), { recursive: true });
    for (const wait of f.waits.splice(0)) wait.resolve();
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 0 }]));
    await f.manager.stop();
  });

  it("never syncs a repository into a subfolder another one holds, or over a local file in the way", async () => {
    const folder = emptyFolder();
    writeFileSync(join(folder, ".zeros-sync-project.json"), JSON.stringify({ version: 1, workspaceId: WS, accountId: "acct-a",
      repositories: [{ position: 0, repositoryId: "99", folder: "web" }] }));
    mkdirSync(join(folder, "web"));
    const f = fixture([[WEB, API, { position: 2, repository: "example/docs", repositoryId: "43", folder: "docs" }]]);
    writeFileSync(join(folder, "docs"), "mine");
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 2 }]));
    expect(f.opened.map(([sub]) => sub)).toEqual([join(folder, "api")]);
    expect(readFileSync(join(folder, "docs"), "utf8")).toBe("mine");
    await f.manager.stop();
  });

  it.each(["web", "api"])("counts a refused %s subfolder even when another repository starts later", async refused => {
    const folder = emptyFolder();
    const f = fixture([[WEB, API]], { refuse: sub => sub.endsWith(refused) });
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 1 }]));
    expect(f.manager.itemFolderFor(WS)).toBe(folder);
    await f.manager.stop();
  });

  it("reports all refused folders even when no lane remains", async () => {
    const f = fixture([[WEB, API]], { refuse: () => true });
    try {
      await f.manager.enable(WS, emptyFolder());
      await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 2 }]));
    } finally { await f.manager.stop(); }
  });

  it("reports a partial mirror when the next folder cannot be recorded, then recovers", async () => {
    const write = projectIndex.writeProjectIndex;
    const record = vi.spyOn(projectIndex, "writeProjectIndex").mockImplementation(async (root, identity, entries) => {
      if (entries.length === 2) throw new Error("temporary write failure");
      await write(root, identity, entries);
    });
    const f = fixture([[WEB, API]]);
    try {
      await f.manager.enable(WS, emptyFolder());
      await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 1 }]));
      record.mockRestore();
      for (const wait of f.waits.splice(0)) wait.resolve();
      await vi.waitFor(() => expect(f.opened).toHaveLength(2));
      await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 0 }]));
    } finally { record.mockRestore(); await f.manager.stop(); }
  });

  it("a repository the workspace cannot name a folder for yet is counted, not mirrored", async () => {
    const folder = emptyFolder();
    const f = fixture([[WEB, { ...API, repositoryId: null, folder: null }]]);
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "in_sync", problems: 1 }]));
    expect(f.opened.map(([sub]) => sub)).toEqual([join(folder, "web")]);
    await f.manager.stop();
  });

  it("says so when the workspace and the folder disagree about having several repositories", async () => {
    const several = emptyFolder();
    const f = fixture([[WEB, API], new DeviceControlError(409, "sync_repositories_single")]);
    await f.manager.enable(WS, several);
    await vi.waitFor(() => expect(f.last()[0]?.state).toBe("in_sync"));
    await f.manager.stop();
    await f.manager.start();
    await vi.waitFor(() => expect(f.last()).toEqual([{ workspaceId: WS, state: "error", reason: "repositories_changed", problems: 0 }]));
    await f.manager.stop();

    const single = emptyFolder();
    mkdirSync(join(single, ".zeros-sync"));
    const g = fixture([[WEB, API]], { connect: async () => { throw new SyncConnectError("several"); } });
    await g.manager.enable(WS, single);
    await vi.waitFor(() => expect(g.last()).toEqual([{ workspaceId: WS, state: "error", reason: "repositories_changed", problems: 0 }]));
    await g.manager.stop();
  });

  it("turning sync off closes every repository's socket", async () => {
    const folder = emptyFolder();
    const closes: Array<ReturnType<typeof vi.fn>> = [];
    const f = fixture([[WEB, API]], { connect: async () => {
      const close = vi.fn(); closes.push(close);
      return { snapshot: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, close };
    }, pull: () => new Promise(() => {}) });
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(closes).toHaveLength(2));
    await f.manager.disable(WS);
    for (const close of closes) expect(close).toHaveBeenCalled();
    expect(f.last()).toEqual([]);
  });

  it("archives and cleans up each repository's subfolder", async () => {
    const folder = emptyFolder();
    const f = fixture([[WEB, API]]);
    await f.manager.enable(WS, folder);
    await vi.waitFor(() => expect(f.last()[0]?.state).toBe("in_sync"));
    // Real engines record each subfolder, so cleanup has its own metadata to remove.
    for (const repository of [WEB, API])
      await SyncEngine.open(join(folder, repository.folder), { workspaceId: WS, ...ACCOUNT, repositoryId: repository.repositoryId }, { git: { available: async () => false, apply: async () => { throw new Error("unused"); } } });
    const copies: Array<[string, SyncIdentity, string | undefined]> = [];
    await f.manager.archive(WS, async (source, identity, _isCurrent, repository) => { copies.push([source, identity, repository]); });
    expect(copies).toEqual([
      [join(folder, "web"), { workspaceId: WS, ...ACCOUNT, repositoryId: "41" }, "web"],
      [join(folder, "api"), { workspaceId: WS, ...ACCOUNT, repositoryId: "42" }, "api"],
    ]);
    expect(f.manager.archivedCleanups()).toEqual([{ workspaceId: WS, folder }]);
    await expect(f.manager.removeArchivedFiles(WS)).resolves.toEqual({ removed: 0, kept: 0 });
    for (const sub of ["web", "api"]) expect(lstatSync(join(folder, sub, ".zeros-sync"), { throwIfNoEntry: false })).toBeUndefined();
    expect(f.manager.archivedCleanups()).toEqual([]);
  });
});
