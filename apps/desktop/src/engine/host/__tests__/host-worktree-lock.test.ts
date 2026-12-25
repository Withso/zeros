import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { getWorkspaceById } from "../../git/state";
import { HostWorkspaceBindings } from "../bindings";
import { HostCredentialTripwire } from "../credential-sources";
import { HostWorkspaceAdmin } from "../workspace-removal";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function world() {
  const refresh = vi.spyOn(HostCredentialTripwire.prototype, "refresh").mockImplementation(() => {});
  cleanups.push(() => refresh.mockRestore());
  const host = await peopleOnOneHost(["arun"], clean => cleanups.push(clean));
  const locked = (id: string) => join(git(host.checkout(id), "rev-parse", "--absolute-git-dir"), "locked");
  /** As an agent in `from` sees it, which is shown no other workspace: to Git a folder that is hidden is one that is gone. */
  const cleansUp = (from: string, hidden: string, ...command: string[]) => {
    const folder = host.checkout(hidden);
    renameSync(folder, folder + "-hidden");
    try { return git(host.checkout(from), ...command); } finally { renameSync(folder + "-hidden", folder); }
  };
  const admin = new HostWorkspaceAdmin({ bindings: new HostWorkspaceBindings(host.db), identity: host.running.profile.identity, port: host.services.port as never });
  const remove = async (id: string) => { expect(admin.retire(id, 1)).toBe(true); return admin.remove(id, 1, { deleteBranch: false, discardChanges: true }); };
  return { ...host, locked, cleansUp, remove };
}

itDirectHost("keeps a workspace that an agent in another one can't see when Git cleans up there", async () => {
  const w = await world(), one = await w.workspace("arun"), two = await w.workspace("arun"), there = w.checkout(two);
  writeFileSync(join(there, "new.txt"), "staged\n");
  git(there, "add", "new.txt");
  w.cleansUp(one, two, "worktree", "prune");
  w.cleansUp(one, two, "-c", "gc.worktreePruneExpire=now", "gc", "-q");
  expect(git(there, "status", "--short")).toBe("A  new.txt");
  expect(readFileSync(w.locked(two), "utf8")).toBe("Zeros workspace\n");
  expect(w.cleansUp(one, two, "worktree", "list", "--porcelain")).not.toContain("prunable");
  // Zeros itself still removes one, and only its own.
  expect(await w.remove(two)).toMatchObject({ state: "removed" });
  expect([existsSync(there), git(w.repo, "worktree", "list").includes(there), existsSync(w.locked(one))]).toEqual([false, false, true]);
}, 60_000);

itDirectHost("locks those made before at its next start, and leaves a lock that somebody else made", async () => {
  const w = await world(), one = await w.workspace("arun"), two = await w.workspace("arun"), there = w.checkout(two);
  rmSync(w.locked(one)); writeFileSync(w.locked(two), "on a USB disk\n");
  const files = [w.locked(one), w.locked(two)];
  await w.running.stop();
  const next = await w.boot();
  cleanups.push(() => next.stop());
  expect(files.map(file => readFileSync(file, "utf8"))).toEqual(["Zeros workspace\n", "on a USB disk\n"]);
  const native = next.profile.hostDb.prepare("SELECT native_workspace_id FROM remote_workspace_bindings WHERE workspace_id = ?").pluck().get(two) as string;
  const admin = new HostWorkspaceAdmin({ bindings: new HostWorkspaceBindings(next.profile.hostDb), identity: next.profile.identity, port: next.services.port as never });
  expect(admin.retire(two, 1)).toBe(true);
  expect(await admin.remove(two, 1, { deleteBranch: false, discardChanges: true })).toEqual({ state: "incomplete" });
  expect([readFileSync(files[1]!, "utf8"), git(w.repo, "worktree", "list").includes(there), getWorkspaceById(native) !== null]).toEqual(["on a USB disk\n", true, true]);
}, 60_000);
