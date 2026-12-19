import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { checkoutReadResults, checkoutWriteResults, checkoutWrites } from "../../../../shared/remote-checkout-contract";
import { getWorkspaceById } from "../../git/state";
import { RealHostEnginePort } from "../engine-port";
import { publishBinding } from "../publish-branch";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function checkout() {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "hm-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, "host");
  const repo = join(folder, "web");
  mkdirSync(repo);
  const env = { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
  git(repo, "init", "-q", "-b", "main");
  // Host Git never reads a global config: commits take the approved repository's own identity.
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  writeFileSync(join(repo, "shared.txt"), "base\n");
  writeFileSync(join(repo, "doomed.txt"), "doomed\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "fixture");
  const base = git(repo, "rev-parse", "HEAD");
  const host = openHostProfile({ root });
  onTestFinished(() => host.release());
  const repositories = new HostRepositories(host.hostDb, { profileRoot: root, desktopRoots: host.desktopRoots });
  repositories.approve("web", repo);
  const workspaceId = randomUUID();
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1, workspaceId, bindingGeneration: 1 };
  const publishing = publishBinding.parse({ scope: { ...scope, repositoryId: "web" }, target: { kind: "loopback", port: 65535 } });
  const port = new RealHostEnginePort(repositories, () => {}, Date.now, undefined, undefined, undefined, publishing);
  const nativeWorkspaceId = port.allocateNativeWorkspaceId("merge");
  await port.createWorkspace({ operationId: randomUUID(), workspaceId, nativeWorkspaceId, repositoryId: "web" });
  const path = getWorkspaceById(nativeWorkspaceId)!.path;
  const change = async (operation: string, params: Record<string, unknown>) => {
    const parsed = checkoutWrites[operation as keyof typeof checkoutWrites].parse(params);
    const result = await port.changeCheckout(nativeWorkspaceId, "web", { operation, params: parsed } as never, () => true, scope);
    if (result !== null) checkoutWriteResults[operation as keyof typeof checkoutWriteResults].parse(result);
    return result as Record<string, unknown> | null;
  };
  const read = async (operation: string, params: Record<string, unknown>) => {
    const result = await port.readCheckout(nativeWorkspaceId, "web", { operation, params } as never);
    checkoutReadResults[operation as keyof typeof checkoutReadResults].parse(result);
    return result as Record<string, unknown>;
  };
  const commitIn = (cwd: string, files: Record<string, string | null>, message: string) => {
    for (const [name, text] of Object.entries(files)) {
      if (text === null) git(cwd, "rm", "-q", "--", name);
      else {
        mkdirSync(dirname(join(cwd, name)), { recursive: true });
        writeFileSync(join(cwd, name), text);
        git(cwd, "add", "--", name);
      }
    }
    git(cwd, "commit", "-q", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  // The published branch as a fetch would leave it: a commit on top of `from`, under the workspace's tracking ref.
  const publish = (files: Record<string, string | null>, from = base) => {
    const other = join(folder, "other-" + randomUUID());
    git(repo, "worktree", "add", "-q", "--detach", other, from);
    const sha = commitIn(other, files, "published");
    git(repo, "worktree", "remove", "--force", other);
    git(repo, "update-ref", "refs/remotes/zeros/" + workspaceId, sha);
    return sha;
  };
  const status = () => read("git.status", { includeOperation: true }) as Promise<{
    indexFingerprint: string; files: { path: string; index: string; worktree: string }[];
    operation: { kind: string; target: string | null } | null;
  }>;
  return { repo, path, git, base, workspaceId, change, read, status, commitIn, publish, head: () => git(path, "rev-parse", "HEAD") };
}

it("stops a diverged merge at its conflicts, shows each side, and records the reviewed resolution", async () => {
  const c = await checkout();
  const ours = c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  const target = c.publish({ "shared.txt": "theirs\n", "added.txt": "added\n" });
  const merge = { mode: "merge", expectedHead: ours, expectedTarget: target };

  expect(await c.change("git.merge", { ...merge, mode: "ff-only" })).toEqual({ state: "diverged", sha: ours });
  expect(await c.change("git.merge", { ...merge, expectedHead: c.base })).toBeNull();
  writeFileSync(join(c.path, "untracked.txt"), "in the way\n");
  expect(await c.change("git.merge", merge)).toEqual({ state: "dirty", sha: ours });
  rmSync(join(c.path, "untracked.txt"));

  expect(await c.change("git.merge", merge)).toEqual({ state: "conflicted", sha: ours, conflicts: ["shared.txt"], truncated: false });
  expect(c.head()).toBe(ours);
  const stopped = await c.status();
  expect(stopped.operation).toEqual({ kind: "merge", target });
  expect(stopped.files).toEqual(expect.arrayContaining([
    { path: "shared.txt", index: "U", worktree: "U" }, { path: "added.txt", index: "A", worktree: " " },
  ]));
  expect(await c.read("git.status", {})).not.toHaveProperty("operation");
  expect(await c.read("checkout.list", {})).toMatchObject({ paths: expect.arrayContaining(["shared.txt", "added.txt"]) });
  for (const [stage, text] of [[1, "base\n"], [2, "ours\n"], [3, "theirs\n"]] as const)
    expect(await c.read("git.show", { stage, path: "shared.txt" })).toEqual({ stage, path: "shared.txt", text, digest: sha256(text) });
  await expect(c.read("git.show", { stage: 1, path: "added.txt" })).rejects.toThrow();
  const marked = await c.read("checkout.read", { path: "shared.txt" }) as { text: string; digest: string };
  expect(marked.text).toMatch(/^<<<<<<< .*\nours\n=======\ntheirs\n>>>>>>> /);

  // Nothing else concludes it: a commit, a second merge or unstaging the conflict.
  await expect(c.change("git.commit", { message: "skip", expectedIndexFingerprint: stopped.indexFingerprint })).rejects.toThrow();
  expect(await c.change("git.merge", merge)).toBeNull();
  expect(await c.change("git.unstage", { paths: ["shared.txt"] })).toBeNull();
  const continuing = { kind: "merge", expectedTarget: target, expectedIndexFingerprint: stopped.indexFingerprint };
  expect(await c.change("git.continue", continuing)).toEqual({ state: "conflicted", sha: ours, conflicts: ["shared.txt"], truncated: false });

  expect(await c.change("checkout.write", { path: "shared.txt", text: "resolved\n", expectedDigest: marked.digest }))
    .toEqual({ path: "shared.txt", digest: sha256("resolved\n") });
  expect(await c.change("git.stage", { paths: ["shared.txt"] })).toEqual({ paths: ["shared.txt"] });
  const resolved = await c.status();
  expect(resolved.operation).toEqual({ kind: "merge", target });
  expect(await c.change("git.continue", continuing)).toBeNull();
  expect(await c.change("git.continue", { ...continuing, expectedIndexFingerprint: resolved.indexFingerprint, expectedTarget: ours }))
    .toBeNull();
  const merged = await c.change("git.continue", { ...continuing, expectedIndexFingerprint: resolved.indexFingerprint });
  expect(merged).toEqual({ state: "merged", sha: c.head() });
  expect(c.git(c.path, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([ours, target]);
  expect(c.git(c.path, "log", "-1", "--format=%B")).toBe(`Merge remote-tracking branch 'zeros/${c.workspaceId}'`);
  expect(c.git(c.path, "show", "HEAD:shared.txt")).toBe("resolved");
  expect(c.git(c.path, "show", "HEAD:added.txt")).toBe("added");
  expect(c.git(c.path, "status", "--porcelain")).toBe("");
  expect((await c.status()).operation).toBeNull();
  expect(await c.change("git.continue", { ...continuing, expectedIndexFingerprint: resolved.indexFingerprint })).toBeNull();
});

it("aborts only the operation and index the controller reviewed", async () => {
  const c = await checkout();
  const ours = c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  const target = c.publish({ "shared.txt": "theirs\n" });
  expect(await c.change("git.merge", { mode: "merge", expectedHead: ours, expectedTarget: target })).toMatchObject({ state: "conflicted" });
  const { indexFingerprint } = await c.status();
  const abort = { kind: "merge", expectedTarget: target, expectedIndexFingerprint: indexFingerprint };
  expect(await c.change("git.abort", { ...abort, kind: "cherry-pick" })).toBeNull();
  expect(await c.change("git.abort", { ...abort, expectedTarget: ours })).toBeNull();
  c.git(c.path, "add", "shared.txt");
  expect(await c.change("git.abort", abort)).toBeNull();
  expect(await c.change("git.abort", { ...abort, expectedIndexFingerprint: (await c.status()).indexFingerprint }))
    .toEqual({ state: "aborted", kind: "merge", sha: ours });
  expect(c.git(c.path, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toBe("ours\n");
  expect((await c.status()).operation).toBeNull();

  // A pick an agent left stopped on the host is abortable the same way.
  expect(() => c.git(c.path, "cherry-pick", target)).toThrow();
  const picking = await c.status();
  expect(picking.operation).toEqual({ kind: "cherry-pick", target });
  expect(await c.change("git.continue", { kind: "merge", expectedTarget: target, expectedIndexFingerprint: picking.indexFingerprint }))
    .toBeNull();
  expect(await c.change("git.abort", { kind: "cherry-pick", expectedTarget: target, expectedIndexFingerprint: picking.indexFingerprint }))
    .toEqual({ state: "aborted", kind: "cherry-pick", sha: ours });
  expect(c.git(c.path, "status", "--porcelain")).toBe("");
});

it("resolves a file deleted on one side by deleting it, and never overwrites an ignored file", async () => {
  const c = await checkout();
  const ours = c.commitIn(c.path, { "doomed.txt": "kept and changed\n", ".gitignore": "secret.txt\nbuild\n" }, "ours");
  writeFileSync(join(c.path, "secret.txt"), "local only\n");
  writeFileSync(join(c.path, "build"), "local build\n");
  for (const files of [{ "secret.txt": "published\n" }, { "build/out.txt": "published\n" }] as Record<string, string>[]) {
    const blocked = c.publish({ "doomed.txt": null, ...files });
    expect(await c.change("git.merge", { mode: "merge", expectedHead: ours, expectedTarget: blocked })).toBeNull();
    expect(c.head()).toBe(ours);
    expect((await c.status()).operation).toBeNull();
  }
  expect(readFileSync(join(c.path, "secret.txt"), "utf8")).toBe("local only\n");
  expect(readFileSync(join(c.path, "build"), "utf8")).toBe("local build\n");

  rmSync(join(c.path, "secret.txt"));
  rmSync(join(c.path, "build"));
  const target = c.publish({ "doomed.txt": null });
  expect(await c.change("git.merge", { mode: "merge", expectedHead: ours, expectedTarget: target }))
    .toEqual({ state: "conflicted", sha: ours, conflicts: ["doomed.txt"], truncated: false });
  expect((await c.status()).files).toContainEqual({ path: "doomed.txt", index: "U", worktree: "D" });
  await expect(c.read("git.show", { stage: 3, path: "doomed.txt" })).rejects.toThrow();
  const kept = await c.read("checkout.read", { path: "doomed.txt" }) as { digest: string };
  expect(await c.change("checkout.delete", { path: "doomed.txt", expectedDigest: kept.digest })).toMatchObject({ path: "doomed.txt" });
  expect(await c.change("git.stage", { paths: ["doomed.txt"] })).toEqual({ paths: ["doomed.txt"] });
  const { indexFingerprint } = await c.status();
  expect(await c.change("git.continue", { kind: "merge", expectedTarget: target, expectedIndexFingerprint: indexFingerprint }))
    .toMatchObject({ state: "merged" });
  expect(existsSync(join(c.path, "doomed.txt"))).toBe(false);
  expect(c.git(c.path, "ls-tree", "--name-only", "HEAD")).not.toContain("doomed.txt");
  expect(c.git(c.path, "status", "--porcelain")).toBe("");
});

it("fast-forwards, recognises a merged target and joins clean divergence with a merge commit", async () => {
  const c = await checkout();
  const ahead = c.publish({ "added.txt": "added\n" });
  expect(await c.change("git.merge", { mode: "merge", expectedHead: c.base, expectedTarget: ahead })).toEqual({ state: "merged", sha: ahead });
  const ours = c.commitIn(c.path, { "README.md": "ours\n" }, "ours");
  c.git(c.repo, "update-ref", "refs/remotes/zeros/" + c.workspaceId, ahead);
  expect(await c.change("git.merge", { mode: "merge", expectedHead: ours, expectedTarget: ahead })).toEqual({ state: "merged", sha: ours });
  const target = c.publish({ "shared.txt": "theirs\n" }, ahead);
  const merged = await c.change("git.merge", { mode: "merge", expectedHead: ours, expectedTarget: target });
  expect(merged).toEqual({ state: "merged", sha: c.head() });
  expect(c.git(c.path, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([ours, target]);
  expect(c.git(c.path, "show", "HEAD:shared.txt")).toBe("theirs");
  expect(c.git(c.path, "show", "HEAD:README.md")).toBe("ours");
});

it("deletes a tracked file whose timestamps changed while its content did not", async () => {
  const c = await checkout();
  // Git's porcelain diff would rewrite the index for this file, which a delete must not mistake for a concurrent change.
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(c.path, "doomed.txt"), later, later);
  expect(await c.change("checkout.delete", { path: "doomed.txt", expectedDigest: sha256("doomed\n") }))
    .toEqual({ path: "doomed.txt", digest: sha256("doomed\n") });
  expect(c.git(c.path, "status", "--porcelain")).toBe("D doomed.txt");
});
