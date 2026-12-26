import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { checkoutReadResults, checkoutWriteResults, checkoutWrites } from "../../../../shared/remote-checkout-contract";
import { getWorkspaceById } from "../../git/state";
import type { HostGitActor } from "../git-actor";
import type { GitAuthor } from "../git-author";
import { RealHostEnginePort } from "../engine-port";
import { publishBinding } from "../publish-branch";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { profileRoot } from "./profile-fixtures";

export async function checkout(options = { publishing: true }) {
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
  const change = async (operation: string, params: Record<string, unknown>, gitActor?: HostGitActor, gitAuthor?: GitAuthor) => {
    const parsed = checkoutWrites[operation as keyof typeof checkoutWrites].parse(params);
    const result = await port.changeCheckout(nativeWorkspaceId, "web", { operation, params: parsed } as never, () => true, { ...scope, gitActor, gitAuthor });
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
  return { folder, repo, path, git, base, workspaceId, repositories, reopen, get host() { return host; }, get port() { return port; }, nativeWorkspaceId, scope, change, read, status, commitIn, publish, head: () => git(path, "rev-parse", "HEAD") };
}
