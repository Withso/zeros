import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bridge: { status: "connected" } as { status: string } | null,
  upsert: vi.fn(), read: vi.fn(), push: vi.fn(async (): Promise<string[]> => []), remove: vi.fn(async () => {}),
}));
vi.mock("../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => mocks.bridge }));
vi.mock("../../platform/bridge/workspace-bridge", () => ({
  requestProjectList: mocks.read,
  bridgeProjectBulkUpsert: mocks.push,
  bridgeProjectUpsert: (...args: unknown[]) => mocks.upsert(...args),
  bridgeProjectRemove: mocks.remove,
}));
vi.mock("../cloud-workspace-catalog", () => ({ getCloudProjects: () => [] }));

import { commitProjectMove, loadProjects, removeProject, removeProjectFromEngine, refreshNativeProjectOrigins, syncProjectsToEngine, upsertProject } from "../projects-store";

const local = { id: "saved-repository", repoRoot: "/repo/local", repoSlug: "local",
  name: "Local repository", originUrl: null as string | null, addedAt: 1 };

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  mocks.bridge = { status: "connected" };
  mocks.upsert.mockImplementation(mocks.push); mocks.read.mockReset(); mocks.push.mockClear(); mocks.remove.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("native project recovery after an empty renderer cache", () => {
  it("uses the registered slug after add, explicit adoption and startup", async () => {
    const registered = { ...local, canonicalId: "second", repoSlug: "api-2", originRevision: 0 };
    mocks.upsert.mockResolvedValueOnce(registered);
    upsertProject({ repoRoot: local.repoRoot, repoSlug: "api" });
    await Promise.resolve();
    expect(loadProjects()[0].repoSlug).toBe("api-2");
    expect(upsertProject({ repoRoot: local.repoRoot, repoSlug: "api" }).repoSlug).toBe("api-2");
    mocks.read.mockResolvedValue([{ ...registered, repoSlug: "api-3" }]);
    await syncProjectsToEngine();
    expect(loadProjects()[0].repoSlug).toBe("api-3");
  });

  it("tracks a split and a returning alias in both saved lists while the window stays open", async () => {
    const projects = ["/work/api", "/disk/api"].map(repoRoot => upsertProject({ repoRoot, repoSlug: "api" }));
    for (const slug of ["api-2", "api", "api-2"]) {
      mocks.read.mockResolvedValue(projects.map((row, i) => ({
        ...row, canonicalId: row.id, repoSlug: i ? slug : "api", originRevision: 0,
      })));
      expect(await refreshNativeProjectOrigins({ invalidated: true })).toBe(true);
      const expected = [[projects[1].id, slug], [projects[0].id, "api"]];
      expect(loadProjects().map(p => [p.id, p.repoSlug])).toEqual(expected);
      localStorage.removeItem("zeros-projects-v1");
      expect(loadProjects().map(p => [p.id, p.repoSlug])).toEqual(expected);
    }
  });

  it("remembers the registration of a linked project through removal", async () => {
    mocks.upsert.mockResolvedValueOnce(local);
    const project = upsertProject({ repoRoot: "/link" });
    await Promise.resolve();
    expect(loadProjects()[0]).toMatchObject({ repoRoot: "/link", registeredRoot: local.repoRoot });
    removeProject(project.id);
    expect(mocks.remove).toHaveBeenCalledWith(mocks.bridge, local.repoRoot);
    mocks.upsert.mockResolvedValueOnce(local);
    const again = upsertProject({ repoRoot: "/link" });
    await Promise.resolve();
    // The chats carry the folder as it was opened.
    await removeProjectFromEngine(again, ["shown"]);
    expect(mocks.remove).toHaveBeenLastCalledWith(mocks.bridge, local.repoRoot, { folder: "/link", keep: ["shown"] });
  });

  it("replaces the linked registration when its real folder moves", async () => {
    mocks.upsert.mockResolvedValueOnce({ ...local, canonicalId: "linked" });
    const old = upsertProject({ repoRoot: "/link" });
    await Promise.resolve();
    commitProjectMove(local.repoRoot, { ...local, repoRoot: "/moved" });
    expect(loadProjects()).toMatchObject([{ id: old.id, repoRoot: "/moved" }]);
    removeProject(old.id);
    expect(mocks.remove).toHaveBeenCalledWith(mocks.bridge, "/moved");
  });

  it("removes a moved repository with its chats at its new place", async () => {
    const old = upsertProject({ repoRoot: "/repo/old" });
    commitProjectMove(old.repoRoot, { ...local, repoRoot: "/moved" });
    await removeProjectFromEngine(old, []);
    expect(mocks.remove).toHaveBeenLastCalledWith(mocks.bridge, "/moved", { folder: "/moved", keep: [] });
  });

  it("recovers a linked registration when the move reply was lost", async () => {
    mocks.upsert.mockResolvedValueOnce({ ...local, canonicalId: "linked" });
    upsertProject({ repoRoot: "/link" });
    await Promise.resolve();
    mocks.push.mockResolvedValueOnce([local.repoRoot]);
    mocks.read.mockResolvedValue([{ ...local, repoRoot: "/moved", canonicalId: "linked" }]);
    await syncProjectsToEngine();
    expect(mocks.push).toHaveBeenLastCalledWith(mocks.bridge, [
      expect.objectContaining({ repoRoot: local.repoRoot, canonicalId: "linked" }),
    ]);
    expect(loadProjects()).toMatchObject([{ repoRoot: "/moved" }]);
  });

  it("keeps a curated entry on move and defers to the destination if already added", () => {
    const old = upsertProject({ repoRoot: "/repo/old", name: "My name", repoSlug: local.repoSlug });
    commitProjectMove(old.repoRoot, local);
    expect(loadProjects()).toMatchObject([{ id: old.id, name: old.name, repoRoot: local.repoRoot }]);
    const destination = upsertProject({ repoRoot: "/repo/new", name: "Already added" });
    commitProjectMove(local.repoRoot, { ...destination, name: "Engine name" });
    expect(loadProjects()).toEqual([destination]);
    // The same folder is selected again for a checkout whose disk just returned.
    const sibling = upsertProject({ repoRoot: "/other" });
    commitProjectMove(destination.repoRoot, destination);
    expect(loadProjects()).toEqual(expect.arrayContaining([destination, sibling]));
  });

  it("sends the confirmed native identity on the next start so an offline clone is kept", async () => {
    const old = upsertProject({ repoRoot: "/Volumes/Backup/api", name: "Backup" });
    mocks.read.mockResolvedValue([{ ...old, canonicalId: "offline", originRevision: 0 }]);
    await syncProjectsToEngine();
    await syncProjectsToEngine();
    expect(mocks.push).toHaveBeenLastCalledWith(mocks.bridge, [
      expect.objectContaining({ repoRoot: old.repoRoot, canonicalId: "offline" }),
    ]);
    expect(loadProjects()).toMatchObject([{ name: "Backup", repoRoot: old.repoRoot }]);
  });

  it("replaces a stale boot entry after repository repair committed before the reply", async () => {
    const old = upsertProject({ repoRoot: "/repo/old" });
    const kept = upsertProject({ repoRoot: "/repo/kept", name: "Personal" });
    mocks.push.mockResolvedValueOnce([old.repoRoot]);
    mocks.read.mockResolvedValue([local, { ...kept, name: "Other" }]);
    expect(await syncProjectsToEngine()).toBe(true);
    expect(loadProjects()).toHaveLength(2);
    expect(loadProjects()).toEqual(expect.arrayContaining([local, kept]));
  });

  it("shares concurrent native reads for the same bridge and cache generation", async () => {
    let resolve!: (rows: typeof local[]) => void;
    mocks.read.mockReturnValue(new Promise((done) => { resolve = done; }));
    const one = syncProjectsToEngine(), two = syncProjectsToEngine();
    expect(mocks.read).toHaveBeenCalledOnce();
    resolve([local]); await Promise.all([one, two]);
    expect(loadProjects()).toEqual([local]);
  });

  it("can recover after the first native read fails", async () => {
    mocks.read.mockRejectedValueOnce(new Error("connection replaced"));
    expect(await syncProjectsToEngine()).toBe(false);
    mocks.read.mockResolvedValueOnce([local]);
    expect(await syncProjectsToEngine()).toBe(true);
    expect(loadProjects()).toEqual([local]);
  });

  it("restores Local repository identity from the engine and excludes cloud entries", async () => {
    mocks.read.mockResolvedValue([local, { ...local, id: "cloud-project",
      repoRoot: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" }]);
    await syncProjectsToEngine();
    expect(loadProjects()).toEqual([local]);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("does not resurrect a repository removed while recovery was in flight", async () => {
    let resolve!: (rows: typeof local[]) => void;
    mocks.read.mockReturnValue(new Promise((done) => { resolve = done; }));
    const pending = syncProjectsToEngine();
    const added = upsertProject({ repoRoot: local.repoRoot });
    removeProject(added.id);
    expect(mocks.read).toHaveBeenCalledOnce();
    resolve([local]); await pending;
    expect(loadProjects()).toEqual([]);
  });

  it("preserves an intentional empty catalog when the last removal is still pending at the engine", async () => {
    const added = upsertProject({ repoRoot: local.repoRoot });
    removeProject(added.id);
    mocks.read.mockResolvedValue([local]);
    await syncProjectsToEngine();
    expect(loadProjects()).toEqual([]);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("discards a late registry response from a replaced bridge", async () => {
    let resolve!: (rows: typeof local[]) => void;
    mocks.read.mockReturnValue(new Promise((done) => { resolve = done; }));
    const pending = syncProjectsToEngine();
    expect(mocks.read).toHaveBeenCalledOnce();
    mocks.bridge = { status: "connected" };
    resolve([local]); await pending;
    expect(loadProjects()).toEqual([]);
  });

  it("preserves an existing local catalog and its normal write-through", async () => {
    const project = upsertProject({ repoRoot: "/repo/existing" });
    mocks.read.mockResolvedValue([]);
    mocks.push.mockClear();
    await syncProjectsToEngine();
    expect(loadProjects()).toEqual([project]);
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(mocks.push).toHaveBeenCalledOnce();
  });

  it("pulls a repaired Origin into both boot caches without replacing local project identity", async () => {
    const project = upsertProject({ repoRoot: local.repoRoot, name: "My name", repoSlug: "former-widgets",
      originUrl: "git@github.com:former/widgets.git" });
    mocks.read.mockResolvedValue([{ ...local, originUrl: "git@github.com:current/renamed.git", originRevision: 3 }]);
    expect(await syncProjectsToEngine()).toBe(true);
    expect(loadProjects()).toEqual([{ ...project, originUrl: "git@github.com:current/renamed.git", originRevision: 3 }]);
    localStorage.removeItem("zeros-projects-v1");
    expect(loadProjects()[0].originUrl).toBe("git@github.com:current/renamed.git");
  });

  it("rejects a stale canonical metadata reply after removing and re-adding the same root", async () => {
    const project = upsertProject({ repoRoot: local.repoRoot });
    let resolve!: (rows: (typeof local & { originRevision: number })[]) => void;
    mocks.read.mockReturnValue(new Promise(done => { resolve = done; }));
    const pending = syncProjectsToEngine();
    await vi.waitFor(() => expect(mocks.read).toHaveBeenCalledOnce());
    removeProject(project.id);
    const replacement = upsertProject({ repoRoot: local.repoRoot });
    resolve([{ ...local, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    await pending;
    expect(loadProjects()).toEqual([replacement]);
  });

  it("revalidates native Origin notifications without echoing another write", async () => {
    const project = upsertProject({ repoRoot: local.repoRoot, originUrl: "git@github.com:former/widgets.git" });
    mocks.push.mockClear();
    let resolve!: (rows: (typeof local & { originRevision: number })[]) => void;
    mocks.read.mockReturnValue(new Promise(done => { resolve = done; }));
    const one = refreshNativeProjectOrigins(), two = refreshNativeProjectOrigins();
    expect(mocks.read).toHaveBeenCalledOnce();
    resolve([{ ...local, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    await Promise.all([one, two]);
    expect(loadProjects()).toEqual([{ ...project, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("reads again when a transfer invalidates an older in-flight snapshot", async () => {
    const project = upsertProject({ repoRoot: local.repoRoot, originUrl: "git@github.com:former/widgets.git" });
    mocks.push.mockClear();
    let resolve!: (rows: (typeof local & { originRevision: number })[]) => void;
    mocks.read.mockReturnValueOnce(new Promise(done => { resolve = done; }))
      .mockResolvedValueOnce([{ ...local, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    const pending = refreshNativeProjectOrigins();
    const invalidated = refreshNativeProjectOrigins({ invalidated: true });
    const coalesced = refreshNativeProjectOrigins({ invalidated: true });
    expect(mocks.read).toHaveBeenCalledOnce();
    resolve([{ ...local, originUrl: project.originUrl, originRevision: 1 }]);
    await Promise.all([pending, invalidated, coalesced]);
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(loadProjects()).toEqual([{ ...project, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it.each(["notification", "boot sync"])("applies %s Origin updates while another project is added", async source => {
    const project = upsertProject({ repoRoot: local.repoRoot, originUrl: "git@github.com:former/widgets.git" });
    let resolve!: (rows: (typeof local & { originRevision: number })[]) => void;
    mocks.read.mockReturnValue(new Promise(done => { resolve = done; }));
    const pending = source === "notification" ? refreshNativeProjectOrigins() : syncProjectsToEngine();
    await vi.waitFor(() => expect(mocks.read).toHaveBeenCalledOnce());
    const other = upsertProject({ repoRoot: "/repo/other", name: "Another repository" });
    mocks.push.mockClear();
    resolve([{ ...local, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    expect(await pending).toBe(true);
    expect(loadProjects()).toEqual([other, { ...project, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("retains confirmed Origins when a read fails without retrying on its own", async () => {
    const project = upsertProject({ repoRoot: local.repoRoot, originUrl: "git@github.com:current/renamed.git" });
    mocks.push.mockClear();
    mocks.read.mockRejectedValue(new Error("connection unavailable"));
    expect(await refreshNativeProjectOrigins({ invalidated: true })).toBe(false);
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(loadProjects()).toEqual([project]);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it.each(["remove", "re-add", "edit Git", "replace bridge"])("discards a held Origin notification after %s", async change => {
    const project = upsertProject({ repoRoot: local.repoRoot });
    let resolve!: (rows: (typeof local & { originRevision: number })[]) => void;
    mocks.read.mockReturnValue(new Promise(done => { resolve = done; }));
    const pending = refreshNativeProjectOrigins();
    if (change === "replace bridge") mocks.bridge = { status: "connected" };
    else if (change === "edit Git") upsertProject({ repoRoot: local.repoRoot, isGitRepository: true });
    else {
      removeProject(project.id);
      if (change === "re-add") upsertProject({ repoRoot: local.repoRoot });
    }
    const current = loadProjects();
    resolve([{ ...local, originUrl: "git@github.com:current/renamed.git", originRevision: 2 }]);
    expect(await pending).toBe(false);
    expect(loadProjects()).toEqual(current);
  });
  it("never restores, saves or pushes a remote host's repository as a Local project", async () => {
    const remote = { ...local, id: "remote-repo", repoRoot: "remote://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002", repoSlug: "web" };
    const malformed = { ...local, id: "remote:bad", repoRoot: "/repo/other", repoSlug: "other" };
    localStorage.setItem("zeros-projects-v1", JSON.stringify([local, remote, malformed]));
    localStorage.setItem("zeros-projects-v1-backup", JSON.stringify([local, remote]));
    expect(loadProjects()).toEqual([local]);
    expect(localStorage.getItem("zeros-projects-v1")).not.toContain("remote");
    expect(localStorage.getItem("zeros-projects-v1-backup")).not.toContain("remote");
    mocks.read.mockResolvedValue([local, remote]);
    mocks.push.mockClear();
    await syncProjectsToEngine();
    expect(JSON.stringify(mocks.push.mock.calls)).not.toContain("remote");
    expect(() => upsertProject({ repoRoot: remote.repoRoot })).toThrow();
    expect(loadProjects()).toEqual([local]);

    localStorage.setItem("zeros-projects-v1", "[]");
    localStorage.setItem("zeros-projects-v1-backup", JSON.stringify([remote]));
    expect(loadProjects()).toEqual([]);
    localStorage.setItem("zeros-projects-v1-backup", "null");
    mocks.read.mockResolvedValue([remote]);
    expect(await syncProjectsToEngine()).toBe(false);
    expect(loadProjects()).toEqual([]);
  });
});
