import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  computerOrg,
  computerUser,
  deferred,
  otherComputerOrg,
} from "./cloud-computer-fixtures";
import type { CloudSourceBranch as GithubBranch } from "../../../platform/cloud-source-direct";
const transport = vi.hoisted(() => ({ branches: vi.fn(), prs: vi.fn(), local: vi.fn() }));
vi.mock("../../../platform/cloud-source-direct", async original => ({
  ...await original<object>(),
  readCloudSourceBranches: transport.branches,
  readCloudSourcePrs: transport.prs,
}));
// B10: the Local engine's GitHub method is never asked for a cloud create's sources.
vi.mock("../../../platform/git", () => ({ ghBranchList: transport.local, ghPrList: transport.local, isGitErrorShape: () => false }));
import {
  computerBranchesCache,
  computerPrsCache,
} from "../../../state/read-caches";
import {
  computerBranchRows,
  computerSourceReadKey,
  readComputerBranches,
  readComputerPrs,
  warmComputerSources,
} from "../cloud-computer-source";
const repository = { id: "example/project", owner: "example", name: "project", defaultBranch: "main" };
const key = computerSourceReadKey(
  JSON.stringify([computerUser, computerOrg]),
  repository,
);
beforeEach(() => {
  for (const cache of [computerBranchesCache, computerPrsCache])
    for (const key of cache.keys()) cache.forget(key);
  transport.branches
    .mockReset()
    .mockResolvedValue([{ name: "main", isDefault: true }]);
  transport.prs.mockReset().mockResolvedValue([]);
});
describe("checkout-free source caches", () => {
  it("shares intent with reads, derives every request from its exact key, and preserves warm rows on failure", async () => {
    const pending = deferred<GithubBranch[]>();
    transport.branches.mockReturnValueOnce(pending.promise);
    warmComputerSources(key);
    const read = computerBranchesCache.load(key, () =>
      readComputerBranches(key),
    );
    await Promise.resolve();
    expect(transport.branches).toHaveBeenCalledOnce();
    expect(transport.branches).toHaveBeenCalledWith(computerOrg, "example/project");
    expect(transport.prs).toHaveBeenCalledWith(computerOrg, "example/project");
    pending.resolve([{ name: "main", isDefault: true }]);
    const rows = await read;
    const b = computerSourceReadKey(
      JSON.stringify([computerUser, otherComputerOrg]),
      { ...repository, name: "second" },
    );
    await computerBranchesCache.load(b, () => readComputerBranches(b));
    expect(transport.branches).toHaveBeenLastCalledWith(otherComputerOrg, "example/second");
    expect(computerBranchesCache.getSnapshot(key).data).toBe(rows);
    transport.branches.mockRejectedValueOnce(new Error("offline"));
    await expect(
      computerBranchesCache.load(key, () => readComputerBranches(key), {
        force: true,
      }),
    ).rejects.toThrow("offline");
    expect(computerBranchesCache.getSnapshot(key).data).toBe(rows);
    expect(computerPrsCache.keys()).toContain(key);
    expect(transport.local).not.toHaveBeenCalled();
  });
  it("reads a project repository's branches for the project's organization", async () => {
    const projectKey = computerSourceReadKey(JSON.stringify([JSON.stringify([computerUser, otherComputerOrg]), "project"]), repository);
    await readComputerBranches(projectKey);
    expect(transport.branches).toHaveBeenCalledWith(otherComputerOrg, "example/project");
    expect(transport.local).not.toHaveBeenCalled();
  });
  it("isolates late A responses from B, preserves references, and bounds inactive source owners", async () => {
    const pending = deferred<GithubBranch[]>();
    transport.branches.mockReturnValueOnce(pending.promise);
    const a = computerBranchesCache.load(key, () => readComputerBranches(key));
    const b = computerSourceReadKey(
      JSON.stringify([otherComputerOrg, computerOrg]),
      repository,
    );
    const confirmed = await computerBranchesCache.load(b, () =>
      readComputerBranches(b),
    );
    pending.resolve([{ name: "old-a", isDefault: false }]);
    await a;
    expect(computerBranchesCache.getSnapshot(b).data).toBe(confirmed);
    await computerBranchesCache.load(b, () => readComputerBranches(b), {
      force: true,
    });
    expect(computerBranchesCache.getSnapshot(b).data).toBe(confirmed);
    for (let i = 0; i < 35; i++) {
      const next = computerSourceReadKey(
        JSON.stringify([computerUser, computerOrg]),
        { ...repository, id: `example/project-${i}` },
      );
      await computerBranchesCache.load(next, () => readComputerBranches(next));
      await computerPrsCache.load(next, () => readComputerPrs(next));
    }
    expect(computerBranchesCache.keys()).toHaveLength(32);
    expect(computerPrsCache.keys()).toHaveLength(32);
  });
  it("shows the Cloud Computer default even outside the first GitHub page, within the row bound", () => {
    const rows = computerBranchRows(
      Array.from({ length: 100 }, (_, i) => ({
        name: `branch-${i}`,
        isDefault: false,
      })),
      "trunk",
    );
    expect(rows).toHaveLength(100);
    expect(rows[0]).toEqual({ name: "trunk", isDefault: true });
  });
});
