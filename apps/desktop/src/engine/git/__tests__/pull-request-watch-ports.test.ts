import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeZerosDb, openZerosDb } from "../../db";
import { recordFamilyWorkspace } from "../../db/local-orchestration";
import { seedGithubCredential } from "../engine-token-store";
import { pullRequestWatchPorts } from "../pull-request-watch-ports";
import { getWorkspaceById, getWorkspaceMeta, insertWorkspace, setStateRootForTesting, updateWorkspace } from "../state";
import type { Workspace } from "../types";

let root: string, repo: string, other: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
  encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" },
}).trim();
const commit = (cwd: string, name: string) => {
  writeFileSync(path.join(cwd, name), name);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", name);
  return git(cwd, "rev-parse", "HEAD");
};
const row = (id: string, extra: Partial<Workspace> = {}): Workspace => ({
  id, repoSlug: "app", repoRoot: repo, branch: "work", baseBranch: "main", baseSha: "", path: repo, agentId: null, status: "in-progress",
  prNumber: null, prState: null, prUrl: null, stack: null, createdAt: 1, archivedAt: null, notes: null, placement: "local", organizationId: null, ...extra,
} as Workspace);
const ORGANIZATION = "11111111-1111-4111-8111-111111111111";
const host = (...organizations: string[]) => ({ changed: vi.fn(), rowsChanged: vi.fn(), notify: vi.fn(), log: vi.fn(), hasOrganization: (id: string) => organizations.includes(id) });

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-pr-watch-")));
  setStateRootForTesting(root);
  openZerosDb();
  const remote = path.join(root, "remote.git");
  repo = path.join(root, "repo");
  other = path.join(root, "other");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "remote", "add", "origin", remote);
  commit(repo, "one");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "switch", "-qc", "work");
  execFileSync("git", ["clone", "-q", remote, other]);
});
afterEach(() => {
  seedGithubCredential(null, null);
  closeZerosDb();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

describe("which workspaces are read", () => {
  it("takes Local ones of both owners and leaves archived and Cloud ones alone", () => {
    insertWorkspace(row("personal", { path: `${repo}/1`, branch: "personal" }));
    insertWorkspace(row("organization", { path: `${repo}/2`, branch: "organization", organizationId: ORGANIZATION }));
    insertWorkspace(row("archived", { path: `${repo}/3`, branch: "archived", archivedAt: 5 }));
    insertWorkspace(row("cloud", { path: `${repo}/4`, branch: "cloud", placement: "cloud", organizationId: ORGANIZATION }));
    const elsewhere = path.join(root, "removed");
    insertWorkspace(row("removed", { path: `${elsewhere}/1`, branch: "removed", repoRoot: elsewhere }));
    openZerosDb().prepare("INSERT INTO repos (id, root_path, name, hidden) VALUES ('r', ?, 'removed', 1)").run(elsewhere);
    const read = (to: ReturnType<typeof host>) => pullRequestWatchPorts(to).workspaces().map((workspace) => workspace.id).sort();
    expect(read(host(ORGANIZATION))).toEqual(["organization", "personal"]);
    // An organization the signed-in person isn't in, or nobody signed in.
    expect(read(host("22222222-2222-4222-8222-222222222222"))).toEqual(["personal"]);
    expect(read(host())).toEqual(["personal"]);
  });

  it("reads nothing without a GitHub credential, and tells one from the next", () => {
    const ports = pullRequestWatchPorts(host());
    expect(ports.connection()).toBeNull();
    seedGithubCredential({ method: "pat", accessToken: "one", gitHost: "github.com", gitHttpUsername: "x-access-token" });
    const first = ports.connection();
    expect(first).not.toBeNull();
    seedGithubCredential({ method: "pat", accessToken: "one", gitHost: "github.com", gitHttpUsername: "x-access-token" });
    expect(ports.connection()).toBe(first);
    seedGithubCredential({ method: "pat", accessToken: "two", gitHost: "github.com", gitHttpUsername: "x-access-token" });
    expect(ports.connection()).not.toBe(first);
  });
});

describe("the newest pushed commit", () => {
  it("is what this workspace pushed, not what it only committed", async () => {
    const ports = pullRequestWatchPorts(host());
    commit(repo, "two");
    await expect(ports.pushedHead(row("a"))).resolves.toBeNull();
    git(repo, "push", "-q", "origin", "work");
    const pushed = git(repo, "rev-parse", "HEAD");
    commit(repo, "three");
    await expect(ports.pushedHead(row("a"))).resolves.toBe(pushed);
  });

  it("isn't someone else's branch of the same name, unless its pull request is this workspace's", async () => {
    const ports = pullRequestWatchPorts(host());
    git(other, "switch", "-qc", "work");
    const theirs = commit(other, "theirs");
    git(other, "push", "-q", "origin", "work");
    git(repo, "fetch", "-q");
    await expect(ports.pushedHead(row("a"))).resolves.toBeNull();
    await expect(ports.pushedHead(row("a", { prNumber: 7 }))).resolves.toBe(theirs);
  });

  it("follows the branch a workspace continues, and never a fork's", async () => {
    const ports = pullRequestWatchPorts(host());
    git(repo, "push", "-q", "origin", "work:their-branch");
    git(repo, "config", "branch.work.zerosPushBranch", "their-branch");
    git(repo, "config", "branch.work.remote", "origin");
    await expect(ports.pushedHead(row("a"))).resolves.toBe(git(repo, "rev-parse", "HEAD"));
    git(repo, "config", "branch.work.zerosPushFork", "someone/app");
    await expect(ports.pushedHead(row("a", { prNumber: 7 }))).resolves.toBeNull();
  });
});

it("records a merge and leaves a row in review to the check that archives", () => {
  const merged = { number: 1, state: "merged", url: "https://github.com/o/r/pull/1", title: "PR 1", baseBranch: "main", mergeableState: "unknown", isMergeable: null, mergedAt: 1 } as const;
  for (const status of ["in-review", "in-progress"] as const) {
    insertWorkspace(row(status, { path: `${repo}/${status}`, branch: status, status, prNumber: 1, prState: "ready", lastActiveAt: 123 }));
    pullRequestWatchPorts(host()).record(getWorkspaceById(status)!, merged);
  }
  expect(getWorkspaceById("in-review")).toMatchObject({ lastActiveAt: 123, prState: "merged", status: "in-review" });
  expect(getWorkspaceById("in-progress")).toMatchObject({ lastActiveAt: 123, prState: "merged", status: "done" });
});

it("remembers the told commit in the database", () => {
  insertWorkspace(row("a"));
  pullRequestWatchPorts(host()).tellCommit("a", "o/r#1@abc");
  expect(pullRequestWatchPorts(host()).toldCommit("a")).toBe("o/r#1@abc");
  expect(getWorkspaceMeta("a", "pr_checks_told")).toBe("o/r#1@abc");
});

it("names each workspace in the notice as the sidebar does", () => {
  insertWorkspace(row("named", { path: `${repo}/1`, branch: "named" }));
  updateWorkspace("named", { title: "Fix the login" } as never);
  insertWorkspace(row("plain", { path: `${repo}/2`, branch: "plain" }));
  insertWorkspace(row("child", { path: `${repo}/3`, branch: "zeros/Cream" }));
  openZerosDb().prepare("INSERT INTO chats (id, folder, workspace_id, title) VALUES ('parent-chat', ?, 'named', 'Parent')").run(`${repo}/1`);
  recordFamilyWorkspace({ workspaceId: "child", rootChatId: "parent-chat", createdByChatId: "parent-chat" });
  const to = host();
  pullRequestWatchPorts(to).notify({ commit: "o/r#1@abc", prNumber: 1, workspaceIds: ["named", "plain", "child", "gone"], checks: ["test"] });
  expect(to.notify).toHaveBeenCalledWith({
    commit: "o/r#1@abc", prNumber: 1, checks: ["test"],
    workspaces: [{ id: "named", name: "Fix the login" }, { id: "plain", name: "Untitled" }, { id: "child", name: "Cream" }],
  });
});
