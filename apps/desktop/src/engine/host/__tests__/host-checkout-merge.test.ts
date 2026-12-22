import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { checkoutReadResults, checkoutWriteResults, checkoutWrites } from "../../../../shared/remote-checkout-contract";
import { workspaceOwnsManagedCheckout } from "../../git/worktree";
import { getWorkspaceById } from "../../git/state";
import { RealHostEnginePort } from "../engine-port";
import { publishBinding } from "../publish-branch";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { profileRoot, windowsTimeout } from "./profile-fixtures";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// Where the temporary folder is case-sensitive, lstat inside `fs.folded` answers as a case-insensitive volume would.
const fs = vi.hoisted(() => ({ folded: undefined as string | undefined, lstats: [] as string[] }));
vi.mock("node:fs", async load => {
  const real = await load<typeof import("node:fs")>();
  const lstatSync = ((target: string, options?: object) => {
    fs.lstats.push(String(target));
    const root = fs.folded, rest = root ? relative(root, target) : "";
    if (!root || !rest || rest.startsWith("..")) return real.lstatSync(target, options as never);
    let found = root;
    for (const part of rest.split(/[\\/]/)) {
      const match = real.existsSync(found) && real.lstatSync(found).isDirectory()
        ? real.readdirSync(found).find(name => name.toLowerCase() === part.toLowerCase()) : undefined;
      if (!match) return real.lstatSync(target, options as never);
      found = join(found, match);
    }
    return real.lstatSync(found, options as never);
  }) as typeof real.lstatSync;
  return { ...real, lstatSync, default: { ...real, lstatSync } };
});

async function checkout(options = { publishing: true }) {
  const folder = mkdtempSync(join(realpathSync.native(tmpdir()), "hm-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const root = profileRoot(join(folder, "host"));
  const repo = join(folder, "web");
  mkdirSync(repo);
  // The fixture's own commits carry an identity whatever the host repository's config says.
  const env = { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
  // Paths go on stdin: thousands of them overflow the Windows command line.
  const gitPaths = (cwd: string, paths: string[], ...args: string[]) =>
    execFileSync("git", [...args, "--pathspec-from-file=-", "--pathspec-file-nul"], { cwd, encoding: "utf8", env, input: paths.join("\0") }).trim();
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
  let host = openHostProfile({ root });
  onTestFinished(() => host.release());
  const repositories = new HostRepositories(host.hostDb, { profileRoot: root, desktopRoots: host.desktopRoots });
  repositories.approve("web", repo);
  const workspaceId = randomUUID();
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1, workspaceId, bindingGeneration: 1 };
  const publishing = publishBinding.parse({ scope: { ...scope, repositoryId: "web" }, target: { kind: "loopback", port: 65535 } });
  const makePort = (repos: HostRepositories) =>
    new RealHostEnginePort(repos, () => {}, Date.now, undefined, undefined, undefined, options.publishing ? publishing : undefined);
  let port = makePort(repositories);
  const reopen = () => {
    host.release();
    host = openHostProfile({ root });
    port = makePort(new HostRepositories(host.hostDb, { profileRoot: root, desktopRoots: host.desktopRoots }));
  };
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
    const removed = Object.keys(files).filter(name => files[name] === null);
    const written = Object.keys(files).filter(name => files[name] !== null);
    if (removed.length) gitPaths(cwd, removed, "rm", "-q");
    for (const name of written) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), files[name]!);
    }
    if (written.length) gitPaths(cwd, written, "add");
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
  return { folder, repo, path, git, base, workspaceId, reopen, get port() { return port; }, nativeWorkspaceId, scope, change, read, status, commitIn, publish, head: () => git(path, "rev-parse", "HEAD") };
}

it("stops a diverged merge at its conflicts, shows each side, and records the reviewed resolution", async () => {
  const c = await checkout();
  const ours = c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  const target = c.publish({ "shared.txt": "theirs\n", "added.txt": "added\n" });
  const merge = { mode: "merge", expectedHead: ours, expectedTarget: target };

  expect(await c.change("git.merge", { ...merge, mode: "ff-only" })).toEqual({ state: "diverged", sha: ours });
  expect(await c.change("git.merge", { ...merge, expectedHead: c.base })).toBeNull();
  writeFileSync(join(c.path, "README.md"), "changed here\n");
  expect(await c.change("git.merge", merge)).toEqual({ state: "dirty", sha: ours });
  c.git(c.path, "checkout", "--", "README.md");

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
}, windowsTimeout(60_000));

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
  for (const [files, paths] of [[{ "secret.txt": "published\n" }, ["secret.txt"]], [{ "build/out.txt": "published\n" }, ["build"]]] as const) {
    const blocked = c.publish({ "doomed.txt": null, ...files });
    const merge = { mode: "merge", expectedHead: ours, expectedTarget: blocked };
    expect(await c.change("git.merge", merge)).toEqual({ state: "dirty", sha: ours });
    expect(await c.change("git.merge", { ...merge, includeUntracked: true })).toEqual({ state: "untracked", sha: ours, paths, truncated: false });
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

it("merges past untracked files and reports only those the merge would overwrite", async () => {
  const c = await checkout();
  writeFileSync(join(c.path, "notes.txt"), "mine\n");
  writeFileSync(join(c.path, "added.txt"), "mine too\n");
  const ahead = c.publish({ "added.txt": "added\n", "nested/deep/file.txt": "deep\n" });
  const ff = { mode: "ff-only", expectedHead: c.base, expectedTarget: ahead };
  expect(await c.change("git.merge", ff)).toEqual({ state: "dirty", sha: c.base });
  expect(await c.change("git.merge", { ...ff, includeUntracked: true })).toEqual({ state: "untracked", sha: c.base, paths: ["added.txt"], truncated: false });
  mkdirSync(join(c.path, "nested"));
  writeFileSync(join(c.path, "nested", "deep"), "a file where a folder arrives\n");
  expect(await c.change("git.merge", { ...ff, mode: "merge", includeUntracked: true }))
    .toEqual({ state: "untracked", sha: c.base, paths: ["added.txt", "nested/deep"], truncated: false });
  expect(c.head()).toBe(c.base);
  expect(readFileSync(join(c.path, "added.txt"), "utf8")).toBe("mine too\n");

  rmSync(join(c.path, "added.txt"));
  rmSync(join(c.path, "nested"), { recursive: true });
  // Git refuses to replace a tracked folder that holds files it does not track: those are named, a folder of them once.
  c.commitIn(c.path, { "kept/a.txt": "kept\n" }, "folder");
  const folder = c.head();
  const replacing = c.publish({ "kept/a.txt": null, kept: "now a file\n" }, folder);
  writeFileSync(join(c.path, "kept", "b.txt"), "untracked inside\n");
  mkdirSync(join(c.path, "kept", "cache"));
  writeFileSync(join(c.path, "kept", "cache", "x"), "untracked deeper\n");
  const replace = { ...ff, expectedHead: folder, expectedTarget: replacing, includeUntracked: true };
  expect(await c.change("git.merge", replace)).toEqual({ state: "untracked", sha: folder, paths: ["kept/b.txt", "kept/cache"], truncated: false });
  expect(c.head()).toBe(folder);
  rmSync(join(c.path, "kept", "b.txt"));
  rmSync(join(c.path, "kept", "cache", "x"));
  // Git removes empty folders in the way, as it does an untracked one where a file arrives.
  mkdirSync(join(c.path, "loose", "empty"), { recursive: true });
  const arriving = c.publish({ loose: "a file\n" }, replacing);
  const both = { ...replace, expectedTarget: arriving };
  writeFileSync(join(c.path, "loose", "empty", "x"), "mine\n");
  expect(await c.change("git.merge", both)).toEqual({ state: "untracked", sha: folder, paths: ["loose"], truncated: false });
  rmSync(join(c.path, "loose", "empty", "x"));
  expect(await c.change("git.merge", both)).toEqual({ state: "merged", sha: arriving });
  c.git(c.path, "reset", "-q", "--hard", c.base);
  c.git(c.repo, "update-ref", "refs/remotes/zeros/" + c.workspaceId, ahead);
  expect(await c.change("git.merge", { ...ff, includeUntracked: true })).toEqual({ state: "merged", sha: ahead });
  expect(readFileSync(join(c.path, "notes.txt"), "utf8")).toBe("mine\n");

  // Staged or modified tracked files still block, untracked ones beside them do not.
  const ours = c.commitIn(c.path, { "README.md": "ours\n" }, "ours");
  const target = c.publish({ "shared.txt": "theirs\n" }, ahead);
  const merge = { mode: "merge", expectedHead: ours, expectedTarget: target, includeUntracked: true };
  writeFileSync(join(c.path, "staged.txt"), "staged\n");
  c.git(c.path, "add", "staged.txt");
  expect(await c.change("git.merge", merge)).toEqual({ state: "dirty", sha: ours });
  c.git(c.path, "rm", "-q", "--cached", "staged.txt");
  const created = await c.change("checkout.create", { path: "created.txt", text: "intent to add\n" }) as { digest: string };
  expect(await c.change("git.merge", merge)).toEqual({ state: "dirty", sha: ours });
  await c.change("checkout.delete", { path: "created.txt", expectedDigest: created.digest });
  const merged = await c.change("git.merge", merge);
  expect(merged).toEqual({ state: "merged", sha: c.head() });
  expect(c.git(c.path, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([ours, target]);
  expect(c.git(c.path, "status", "--porcelain")).toBe("?? notes.txt\n?? staged.txt");
});

it("compares names case-insensitively where the checkout ignores case", async () => {
  const c = await checkout();
  const probe = join(c.folder, "Probe");
  writeFileSync(probe, "");
  if (!existsSync(probe.toLowerCase())) {
    fs.folded = c.path;
    onTestFinished(() => { fs.folded = undefined; });
    c.git(c.repo, "config", "core.ignorecase", "true");
  }
  expect(c.git(c.repo, "config", "--bool", "core.ignorecase")).toBe("true");
  const ff = { mode: "ff-only", expectedHead: c.base, includeUntracked: true };

  // A case-only rename finds its own tracked file under the old name.
  const renamed = c.publish({ "README.md": null, "Readme.md": "fixture\n" });
  expect(await c.change("git.merge", { ...ff, expectedTarget: renamed })).toEqual({ state: "merged", sha: renamed });

  // A tracked folder replaced by a file of another case is an ordinary change.
  const folder = c.commitIn(c.path, { "build/out.txt": "built\n" }, "folder");
  const replacing = c.publish({ "build/out.txt": null, Build: "a file now\n" }, folder);
  expect(await c.change("git.merge", { ...ff, expectedHead: folder, expectedTarget: replacing })).toEqual({ state: "merged", sha: replacing });

  // An untracked file of another case is still in the way.
  writeFileSync(join(c.path, "notes.txt"), "mine\n");
  const arriving = c.publish({ "Notes.txt": "published\n" }, replacing);
  expect(await c.change("git.merge", { ...ff, expectedHead: replacing, expectedTarget: arriving }))
    .toEqual({ state: "untracked", sha: replacing, paths: ["Notes.txt"], truncated: false });
});

it("examines a missing folder once however many arriving files it holds", async () => {
  const c = await checkout();
  const files = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`gen/part-${i % 10}/f${i}.ts`, "generated\n"]));
  const ahead = c.publish(files);
  writeFileSync(join(c.path, "notes.txt"), "mine\n");
  fs.lstats = [];
  expect(await c.change("git.merge", { mode: "ff-only", expectedHead: c.base, expectedTarget: ahead, includeUntracked: true }))
    .toEqual({ state: "merged", sha: ahead });
  expect(fs.lstats.filter(target => target.startsWith(join(c.path, "gen")))).toEqual([join(c.path, "gen")]);
});

it("lists at most a page of colliding paths, found over several Git calls, and counts the rest", async () => {
  const c = await checkout();
  const files = Object.fromEntries(Array.from({ length: 605 }, (_, i) => [`f${String(i).padStart(3, "0")}.txt`, "published\n"]));
  const ahead = c.publish(files);
  for (const name of Object.keys(files)) writeFileSync(join(c.path, name), "mine\n");
  const reply = await c.change("git.merge", { mode: "ff-only", expectedHead: c.base, expectedTarget: ahead, includeUntracked: true });
  expect(reply).toEqual({ state: "untracked", sha: c.base, paths: Object.keys(files).slice(0, 200), truncated: true });
});

it("refuses a merge commit without a Git identity on the host, and still fast-forwards", async () => {
  const c = await checkout();
  // Without an identity in the repository's config, Git must not invent one from the machine.
  c.git(c.repo, "config", "user.useConfigOnly", "true");
  c.git(c.repo, "config", "--unset", "user.name");
  c.git(c.repo, "config", "--unset", "user.email");
  const ahead = c.publish({ "added.txt": "added\n" });
  expect(await c.change("git.merge", { mode: "merge", expectedHead: c.base, expectedTarget: ahead })).toEqual({ state: "merged", sha: ahead });

  writeFileSync(join(c.path, "shared.txt"), "ours\n");
  c.git(c.path, "commit", "-q", "-am", "ours");
  const ours = c.head();
  const clean = c.publish({ "README.md": "theirs\n" }, ahead);
  const refused = c.change("git.merge", { mode: "merge", expectedHead: ours, expectedTarget: clean });
  await expect(refused).rejects.toMatchObject({ code: "git-identity-missing" });
  await expect(refused).rejects.toThrow(/user\.name and user\.email/);
  expect(c.head()).toBe(ours);
  expect((await c.status()).operation).toBeNull();

  // A merge stopped at its conflicts is concluded only once an identity is set.
  const conflicting = c.publish({ "shared.txt": "theirs\n" }, ahead);
  expect(() => c.git(c.path, "merge", "--no-edit", conflicting)).toThrow();
  writeFileSync(join(c.path, "shared.txt"), "resolved\n");
  c.git(c.path, "add", "shared.txt");
  const continuing = { kind: "merge", expectedTarget: conflicting, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  await expect(c.change("git.continue", continuing)).rejects.toMatchObject({ code: "git-identity-missing" });
  expect(c.head()).toBe(ours);
  expect((await c.status()).operation).toEqual({ kind: "merge", target: conflicting });
  c.git(c.repo, "config", "user.name", "Fixture");
  c.git(c.repo, "config", "user.email", "test@example.invalid");
  expect(await c.change("git.continue", continuing)).toEqual({ state: "merged", sha: c.head() });
  expect(c.git(c.path, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([ours, conflicting]);
});

it("allows conflict repair only on a paused rebase of the registered workspace branch", async () => {
  const c = await checkout();
  const ours = c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  const target = c.publish({ "shared.txt": "theirs\n" });
  const rawStatus = () => c.port.readCheckout(c.nativeWorkspaceId, "web", { operation: "git.status", params: { includeOperation: true } });
  expect(() => c.git(c.path, "rebase", target)).toThrow();
  expect(c.head()).toBe(target);
  expect(await workspaceOwnsManagedCheckout(c.nativeWorkspaceId)).toBe(false);
  expect(await rawStatus()).toMatchObject({ operation: { kind: "rebase", target: ours } });
  const dir = c.git(c.path, "rev-parse", "--absolute-git-dir");
  for (const [name, other] of [["head-name", "refs/heads/main"], ["orig-head", target], ["stopped-sha", target]] as const) {
    const file = join(dir, "rebase-merge", name);
    const original = readFileSync(file);
    writeFileSync(file, other + "\n");
    expect(await rawStatus(), name).toBeNull();
    writeFileSync(file, original);
  }
  const branch = "refs/heads/" + getWorkspaceById(c.nativeWorkspaceId)!.branch;
  c.git(c.path, "update-ref", branch, target, ours);
  expect(await rawStatus()).toBeNull();
  c.git(c.path, "update-ref", branch, ours, target);
  expect(await c.change("git.createBranch", { name: "not-here", expectedHead: target })).toBeNull();
  const marked = await c.read("checkout.read", { path: "shared.txt" }) as { digest: string };
  expect(await c.change("checkout.write", { path: "shared.txt", text: "resolved\n", expectedDigest: marked.digest }))
    .toEqual({ path: "shared.txt", digest: sha256("resolved\n") });
  expect(await c.change("git.stage", { paths: ["shared.txt"] })).toEqual({ paths: ["shared.txt"] });
  c.git(c.path, "rebase", "--abort");
  c.git(c.path, "switch", "--detach", target);
  expect(await rawStatus()).toBeNull();
}, windowsTimeout(60_000));

type Fixture = Awaited<ReturnType<typeof checkout>>;
type Kind = "merge" | "rebase" | "cherry-pick" | "revert";

async function paused(kind: Kind, twice = false) {
  const c = await checkout({ publishing: false });
  const first = c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  if (kind === "revert" || twice) c.commitIn(c.path, { "shared.txt": "later\n" }, "later");
  const original = c.head();
  const target = kind === "revert" ? first : c.publish({ "shared.txt": "incoming\n" });
  expect(() => c.git(c.path, kind, target)).toThrow();
  const status = await c.status();
  expect(status.operation).toEqual({ kind, target: kind === "rebase" ? first : target });
  const reviewed = { kind, expectedTarget: status.operation!.target, expectedIndexFingerprint: status.indexFingerprint };
  return { c, original, reviewed };
}

function dispatch(c: Fixture, operation: string, params: Record<string, unknown>, authorize = () => true) {
  return c.port.changeCheckout(c.nativeWorkspaceId, "web", { operation, params } as never, authorize, c.scope);
}

it.each(["merge", "rebase", "cherry-pick", "revert"] as const)("continues the reviewed %s only after resolution", async kind => {
  const { c, reviewed } = await paused(kind);
  const head = c.head();
  expect(await dispatch(c, "git.continue", reviewed)).toEqual({ state: "conflicted", sha: head, conflicts: ["shared.txt"], truncated: false });
  await c.change("git.stage", { paths: ["shared.txt"] });
  expect(await dispatch(c, "git.continue", { ...reviewed, expectedIndexFingerprint: (await c.status()).indexFingerprint })).toBeNull();
  writeFileSync(join(c.path, "shared.txt"), "resolved\n");
  await c.change("git.stage", { paths: ["shared.txt"] });
  const ready = { ...reviewed, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await dispatch(c, "git.continue", reviewed)).toBeNull();
  expect(await dispatch(c, "git.continue", { ...ready, expectedTarget: c.base })).toBeNull();
  let checks = 0;
  await expect(dispatch(c, "git.continue", ready, () => ++checks === 1)).rejects.toMatchObject({ cause: { message: "Checkout or access changed." } });
  expect(c.head()).toBe(head);
  const result = await dispatch(c, "git.continue", ready);
  expect(result).toEqual({ state: kind === "merge" ? "merged" : "continued", sha: c.head() });
  expect(c.git(c.path, "show", "HEAD:shared.txt")).toBe("resolved");
  expect((await c.status()).operation).toBeNull();
  expect(await dispatch(c, "git.continue", ready)).toBeNull();
}, windowsTimeout(60_000));

it.each(["rebase", "cherry-pick", "revert"] as const)("aborts only the reviewed %s on its own branch", async kind => {
  const { c, original, reviewed } = await paused(kind);
  expect(await dispatch(c, "git.abort", { ...reviewed, kind: "merge" })).toBeNull();
  expect(await dispatch(c, "git.abort", { ...reviewed, expectedTarget: c.base })).toBeNull();
  await c.change("git.stage", { paths: ["shared.txt"] });
  expect(await dispatch(c, "git.abort", reviewed)).toBeNull();
  const request = { ...reviewed, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await dispatch(c, "git.abort", request)).toEqual({ state: "aborted", sha: original, kind });
  expect(c.head()).toBe(original);
  expect(c.git(c.path, "status", "--porcelain")).toBe("");
  expect((await c.status()).operation).toBeNull();
}, windowsTimeout(60_000));

it("reports a second rebase conflict and refuses the previous resolution", async () => {
  const { c, reviewed, original } = await paused("rebase", true);
  writeFileSync(join(c.path, "shared.txt"), "resolved first\n");
  await c.change("git.stage", { paths: ["shared.txt"] });
  const next = { ...reviewed, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  const progress = await dispatch(c, "git.continue", next);
  expect(progress).toEqual({ state: "conflicted", sha: c.head(), conflicts: ["shared.txt"], truncated: false });
  const status = await c.status();
  expect(status.operation).toEqual({ kind: "rebase", target: original });
  expect(await dispatch(c, "git.abort", next)).toBeNull();
  expect(await dispatch(c, "git.abort", { kind: "rebase", expectedTarget: original, expectedIndexFingerprint: status.indexFingerprint }))
    .toEqual({ state: "aborted", kind: "rebase", sha: original });
}, windowsTimeout(60_000));

it("refuses an unreviewed rebase instruction and never discards a new file on abort", async () => {
  const c = await checkout({ publishing: false });
  const ours = c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  const incoming = c.publish({ "shared.txt": "incoming\n", "doomed.txt": null });
  expect(() => c.git(c.path, "rebase", incoming)).toThrow();
  const todo = join(c.git(c.path, "rev-parse", "--absolute-git-dir"), "rebase-merge", "git-rebase-todo");
  writeFileSync(join(c.path, "shared.txt"), "resolved\n");
  await c.change("git.stage", { paths: ["shared.txt"] });
  const reviewed = { kind: "rebase", expectedTarget: ours, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  writeFileSync(todo, "break\n");
  expect(await dispatch(c, "git.continue", reviewed)).toBeNull();
  writeFileSync(todo, "");
  writeFileSync(join(c.path, "doomed.txt"), "new work\n");
  expect(await dispatch(c, "git.abort", reviewed)).toBeNull();
  expect(readFileSync(join(c.path, "doomed.txt"), "utf8")).toBe("new work\n");
  expect(c.head()).toBe(incoming);
}, windowsTimeout(60_000));

it("does not reset unrelated tracked edits when aborting a rebase", async () => {
  const { c, reviewed } = await paused("rebase");
  writeFileSync(join(c.path, "README.md"), "later edit\n");
  expect(await dispatch(c, "git.abort", reviewed)).toBeNull();
  expect(readFileSync(join(c.path, "README.md"), "utf8")).toBe("later edit\n");
}, windowsTimeout(60_000));

it("respects the repository's conflict marker size without blocking ordinary whitespace", async () => {
  const c = await checkout({ publishing: false });
  c.commitIn(c.path, { "shared.txt": "ours\n", ".gitattributes": "shared.txt conflict-marker-size=5\n" }, "ours");
  const target = c.publish({ "shared.txt": "incoming\n" });
  expect(() => c.git(c.path, "cherry-pick", target)).toThrow();
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toContain("<<<<< HEAD");
  const finish = async () => {
    await c.change("git.stage", { paths: ["shared.txt"] });
    return dispatch(c, "git.continue", { kind: "cherry-pick", expectedTarget: target, expectedIndexFingerprint: (await c.status()).indexFingerprint });
  };
  expect(await finish()).toBeNull();
  writeFileSync(join(c.path, "shared.txt"), "resolved  \n");
  expect(await finish()).toEqual({ state: "continued", sha: c.head() });
}, windowsTimeout(60_000));

async function review(c: Fixture, expectedTarget: string) {
  return { expectedHead: c.head(), expectedIndexFingerprint: (await c.status()).indexFingerprint, expectedTarget };
}

it.each(["git.rebase", "git.cherryPick", "git.revert"])("can recover a real %s conflict after reopening the host", async operation => {
  const c = await checkout({ publishing: false });
  const ours = c.commitIn(c.path, { "shared.txt": "first\n" }, "first");
  const target = operation === "git.revert" ? ours : c.publish({ "shared.txt": "other\n" });
  if (operation === "git.revert") c.commitIn(c.path, { "shared.txt": "later\n" }, "later");
  const request = await review(c, target);
  const result = await dispatch(c, operation, request);
  expect(result).toEqual({ state: "conflicted", sha: c.head(), conflicts: ["shared.txt"], truncated: false });
  c.reopen();
  const status = await c.status();
  const kind = operation === "git.cherryPick" ? "cherry-pick" : operation.slice(4);
  const expectedTarget = operation === "git.rebase" ? ours : target;
  expect(status.operation).toEqual({ kind, target: expectedTarget });
  expect(await dispatch(c, operation, request)).toBeNull();
  expect(await dispatch(c, "git.abort", { kind, expectedTarget, expectedIndexFingerprint: status.indexFingerprint }))
    .toEqual({ state: "aborted", sha: request.expectedHead, kind });
  expect(c.git(c.path, "status", "--porcelain")).toBe("");
  expect(c.head()).toBe(request.expectedHead);
}, windowsTimeout(60_000));

it.each(["git.rebase", "git.cherryPick", "git.revert"])("checks current head, index, worktree and access before %s", async operation => {
  const c = await checkout({ publishing: false });
  const ours = c.commitIn(c.path, { "ours.txt": "ours\n" }, "ours");
  const target = operation === "git.revert" ? ours : c.publish({ "extra.txt": "extra\n" });
  const request = await review(c, target);
  expect(await dispatch(c, operation, { ...request, expectedHead: c.base })).toBeNull();
  writeFileSync(join(c.path, "shared.txt"), "unsaved\n");
  c.git(c.path, "add", "shared.txt");
  expect(await dispatch(c, operation, request)).toBeNull();
  c.git(c.path, "restore", "--staged", "shared.txt");
  expect(await dispatch(c, operation, request)).toEqual({ state: "dirty", sha: ours });
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toBe("unsaved\n");
  c.git(c.path, "restore", "shared.txt");
  let checks = 0;
  await expect(dispatch(c, operation, request, () => ++checks === 1)).rejects.toMatchObject({ cause: { message: "Checkout or access changed." } });
  expect(c.head()).toBe(ours);
  const result = await dispatch(c, operation, request);
  const state = operation === "git.rebase" ? "rebased" : operation === "git.revert" ? "reverted" : "picked";
  expect(result).toEqual({ state, sha: c.head() });
  expect(c.git(c.path, "rev-parse", "HEAD^")).toBe(operation === "git.rebase" ? target : ours);
  expect(existsSync(join(c.path, "ours.txt"))).toBe(operation !== "git.revert");
  expect(existsSync(join(c.path, "extra.txt"))).toBe(operation !== "git.revert");
  expect(await dispatch(c, operation, request)).toBeNull();
}, windowsTimeout(60_000));

it("refuses to rewrite even one published commit or update other local branches on rebase", async () => {
  const c = await checkout({ publishing: false });
  const first = c.commitIn(c.path, { "first.txt": "first" }, "first");
  c.git(c.path, "branch", "preserve", first);
  c.git(c.path, "config", "rebase.updateRefs", "true");
  const head = c.commitIn(c.path, { "later.txt": "later" }, "later");
  c.git(c.path, "update-ref", "refs/remotes/origin/main", first);
  const request = await review(c, c.publish({ "extra.txt": "extra" }));
  expect(await dispatch(c, "git.rebase", request)).toBeNull();
  expect(c.head()).toBe(head);
  c.git(c.path, "update-ref", "-d", "refs/remotes/origin/main");
  expect(await dispatch(c, "git.rebase", request)).toEqual({ state: "rebased", sha: c.head() });
  expect(c.git(c.path, "rev-parse", "preserve")).toBe(first);
}, windowsTimeout(60_000));

it("rejects unreachable commits, merge picks and merge reverts", async () => {
  const c = await checkout({ publishing: false });
  const lost = c.publish({ "lost.txt": "old" });
  const target = c.publish({ "new.txt": "new" });
  for (const operation of ["git.cherryPick", "git.revert", "git.rebase"]) {
    expect(await dispatch(c, operation, await review(c, lost))).toBeNull();
  }
  expect(await dispatch(c, "git.revert", await review(c, target))).toBeNull();
  c.git(c.path, "merge", "--no-ff", "--no-edit", target);
  const merge = c.head();
  expect(await dispatch(c, "git.revert", await review(c, merge))).toBeNull();
  c.git(c.path, "branch", "other", merge);
  c.git(c.path, "reset", "--hard", c.base);
  expect(await dispatch(c, "git.cherryPick", await review(c, merge))).toBeNull();
  expect(c.head()).toBe(c.base);
}, windowsTimeout(60_000));

it.each(["git.rebase", "git.cherryPick", "git.revert"])("keeps ignored files safe during %s", async operation => {
  const c = await checkout({ publishing: false });
  const target = operation === "git.revert" ? c.commitIn(c.path, { "doomed.txt": null }, "remove") : c.publish({ "saved.txt": "remote" });
  const name = operation === "git.revert" ? "doomed.txt" : "saved.txt";
  writeFileSync(join(c.repo, ".git", "info", "exclude"), name + "\n");
  writeFileSync(join(c.path, name), "local\n");
  expect(await dispatch(c, operation, await review(c, target))).toEqual({ state: "dirty", sha: c.head() });
  expect(readFileSync(join(c.path, name), "utf8")).toBe("local\n");
}, windowsTimeout(60_000));

it("continues a host-started rebase after restarting on a conflict", async () => {
  const c = await checkout({ publishing: false });
  const head = c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  const target = c.publish({ "shared.txt": "incoming\n" });
  expect(await dispatch(c, "git.rebase", await review(c, target))).toMatchObject({ state: "conflicted" });
  c.reopen();
  const marked = await c.read("checkout.read", { path: "shared.txt" });
  expect(await c.change("checkout.write", { path: "shared.txt", text: "resolved\n", expectedDigest: marked.digest })).toMatchObject({ path: "shared.txt" });
  await c.change("git.stage", { paths: ["shared.txt"] });
  const request = { kind: "rebase", expectedTarget: head, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await dispatch(c, "git.continue", request)).toEqual({ state: "continued", sha: c.head() });
  expect(c.git(c.path, "rev-parse", "HEAD^")).toBe(target);
  expect(c.git(c.path, "show", "HEAD:shared.txt")).toBe("resolved");
}, windowsTimeout(60_000));

it("rejects a branch move during the final access check even if the index is unchanged", async () => {
  const c = await checkout({ publishing: false });
  const ours = c.commitIn(c.path, { "ours.txt": "ours\n" }, "ours");
  const target = c.publish({ "extra.txt": "extra\n" });
  let checks = 0;
  await expect(dispatch(c, "git.cherryPick", await review(c, target), () => {
    if (++checks === 2) c.git(c.path, "update-ref", "HEAD", c.base, ours);
    return true;
  })).rejects.toMatchObject({ cause: { message: "Checkout or access changed." } });
  expect(c.head()).toBe(c.base);
  expect(existsSync(join(c.path, "extra.txt"))).toBe(false);
}, windowsTimeout(60_000));

it("protects ignored files that only an intermediate replayed commit would add", async () => {
  const c = await checkout({ publishing: false });
  c.commitIn(c.path, { "transient.txt": "ours" }, "first");
  c.commitIn(c.path, { "transient.txt": null }, "remove");
  const target = c.publish({ "extra.txt": "extra\n" });
  writeFileSync(join(c.repo, ".git", "info", "exclude"), "transient.txt\n");
  writeFileSync(join(c.path, "transient.txt"), "ignored work\n");
  const request = await review(c, target);
  expect(await dispatch(c, "git.rebase", request)).toEqual({ state: "dirty", sha: request.expectedHead });
  expect(readFileSync(join(c.path, "transient.txt"), "utf8")).toBe("ignored work\n");
}, windowsTimeout(60_000));

it("refuses to rewrite history with a publisher that can push without updating the tracking ref", async () => {
  const c = await checkout();
  const head = c.commitIn(c.path, { "ours.txt": "ours" }, "ours");
  const target = c.publish({ "extra.txt": "extra" });
  expect(await dispatch(c, "git.rebase", await review(c, target))).toBeNull();
  expect(c.head()).toBe(head);
}, windowsTimeout(60_000));

it("still allows abort if commits are published during a paused rebase", async () => {
  const { c, original, reviewed } = await paused("rebase");
  c.git(c.path, "update-ref", "refs/remotes/origin/review", original);
  writeFileSync(join(c.path, "shared.txt"), "resolved\n");
  await c.change("git.stage", { paths: ["shared.txt"] });
  const ready = { ...reviewed, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await dispatch(c, "git.continue", ready)).toBeNull();
  expect(await dispatch(c, "git.abort", ready)).toEqual({ state: "aborted", sha: original, kind: "rebase" });
}, windowsTimeout(60_000));

it("accepts only one of two simultaneous requests against the same reviewed head", async () => {
  const c = await checkout();
  const request = await review(c, c.publish({ "extra.txt": "new" }));
  const apply = () => dispatch(c, "git.cherryPick", request);
  expect(await Promise.all([apply(), apply()])).toEqual(expect.arrayContaining([null, { state: "picked", sha: c.head() }]));
  expect(c.git(c.path, "rev-parse", "HEAD^")).toBe(c.base);
  expect((await c.status()).operation).toBeNull();
}, windowsTimeout(60_000));

it("keeps a new file at a staged deletion when the rebase abort would reset it", async () => {
  const { c, reviewed } = await paused("rebase");
  c.git(c.path, "rm", "--cached", "README.md");
  writeFileSync(join(c.path, "README.md"), "new work\n");
  const request = { ...reviewed, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await dispatch(c, "git.abort", request)).toBeNull();
  expect(readFileSync(join(c.path, "README.md"), "utf8")).toBe("new work\n");
}, windowsTimeout(60_000));

it("never continues extra picks queued outside a single reviewed cherry-pick", async () => {
  const c = await checkout({ publishing: false });
  c.commitIn(c.path, { "shared.txt": "ours" }, "ours");
  const first = c.publish({ "shared.txt": "incoming" });
  const next = c.publish({ "extra.txt": "extra" }, first);
  expect(() => c.git(c.path, "cherry-pick", first, next)).toThrow();
  writeFileSync(join(c.path, "shared.txt"), "resolved\n");
  await c.change("git.stage", { paths: ["shared.txt"] });
  const request = { kind: "cherry-pick", expectedTarget: first, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await dispatch(c, "git.continue", request)).toBeNull();
  expect(existsSync(join(c.path, "extra.txt"))).toBe(false);
}, windowsTimeout(60_000));

it("resolves a paused rebase by deleting the reviewed conflict on the host", async () => {
  const { c, reviewed } = await paused("rebase");
  const path = "shared.txt";
  const { digest } = await c.read("checkout.read", { path });
  expect(await c.change("checkout.delete", { path, expectedDigest: sha256("stale") })).toBeNull();
  expect(await c.change("checkout.delete", { path, expectedDigest: digest })).toMatchObject({ path });
  await c.change("git.stage", { paths: [path] });
  const request = { ...reviewed, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await dispatch(c, "git.continue", request)).toEqual({ state: "continued", sha: c.head() });
  expect(c.git(c.path, "ls-tree", "HEAD", path)).toBe("");
}, windowsTimeout(60_000));
