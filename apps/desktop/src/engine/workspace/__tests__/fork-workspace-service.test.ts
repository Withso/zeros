// The renderer names the workspace to fork and nothing else. The engine checks
// every field itself, and only for a client on this computer.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { archiveWorkspace, closeState, createWorkspace, listWorkspaces, setStateRootForTesting } from "../../git";
import { upsertRepoByRoot } from "../../db/projects";
import { WorkspaceService } from "../service";

let root: string, repoRoot: string, workspaceId: string, folder: string, service: WorkspaceService;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
});

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-fork-service-")));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "private"));
  setStateRootForTesting(path.join(root, "state"));
  repoRoot = path.join(root, "repo");
  mkdirSync(repoRoot);
  git(repoRoot, "init", "-q", "-b", "main");
  writeFileSync(path.join(repoRoot, "file"), "one\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-qm", "first");
  upsertRepoByRoot({ repoRoot });
  ({ workspaceId, path: folder } = await createWorkspace({ repoRoot, repoSlug: "repo" }));
  writeFileSync(path.join(folder, "file"), "changed\n");
  service = new WorkspaceService(repoRoot);
});
afterEach(() => {
  closeState();
  setStateRootForTesting(null);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("forks through the ordinary create, prepared identity and setup included", async () => {
  const prepared = await service.handle("workspace.prepareCreate", { repoRoot, repoSlug: "repo" }) as { workspaceId: string; branch: string; path: string };
  const created = await service.handle("workspace.create", {
    repoRoot, repoSlug: "repo", preparedId: prepared.workspaceId, preparedBranch: prepared.branch, fork: { workspaceId },
  }) as { workspaceId: string; path: string };
  expect(created).toMatchObject({ workspaceId: prepared.workspaceId, path: prepared.path, setupCommand: null });
  expect(readFileSync(path.join(created.path, "file"), "utf8")).toBe("changed\n");
});

it("says what stays behind, and whether an agent is working there", async () => {
  mkdirSync(path.join(folder, "other"));
  git(path.join(folder, "other"), "init", "-q");
  expect(await service.handle("workspace.forkCheck", { workspaceId })).toEqual({ repositories: ["other"], agentsWorking: false });
  service.setAgentsAtWork((id) => id === workspaceId);
  expect(await service.handle("workspace.forkCheck", { workspaceId })).toEqual({ repositories: ["other"], agentsWorking: true });
  expect(await service.handle("workspace.forkCheck", { workspaceId, agentsOnly: true })).toEqual({ repositories: [], agentsWorking: true });
  await expect(service.handle("workspace.create", { repoRoot, repoSlug: "repo", fork: { workspaceId } })).rejects.toThrow("separate Git repository");
  const created = await service.handle("workspace.create", { repoRoot, repoSlug: "repo", fork: { workspaceId, leaveBehind: ["other"] } }) as { path: string };
  expect(existsSync(path.join(created.path, "other"))).toBe(false);
});

it.each([
  ["no workspace", { fork: {} }],
  ["a bare name", { fork: "ws" }],
  ["a list", { fork: [] }],
  ["null", { fork: null }],
  ["a base branch of its own", { baseBranch: "main" }],
  ["a pull request", { basePullRequest: { number: 1, remote: "origin", targetBranch: "main" } }],
  ["paths to copy", { copyPaths: ["../secret"] }],
  ["paths to link", { symlinkPaths: ["../secret"] }],
  ["a setup script", { setupScript: "evil.sh" }],
  ["Design", { kind: "design" }],
  ["an organization", { organizationId: "org_1" }],
  ["Cloud", { placement: "cloud" }],
  ["a cloud workspace", { fork: { workspaceId: "cloud://org/ws" } }],
  ["an unknown workspace", { fork: { workspaceId: "ws_000000-none" } }],
])("refuses a fork with %s", async (_name, params) => {
  await expect(service.handle("workspace.create", { repoRoot, repoSlug: "repo", fork: { workspaceId }, ...params })).rejects.toThrow();
  expect(listWorkspaces({})).toHaveLength(1);
});

it("is not offered to a client on another device", async () => {
  expect(service.isRemoteAllowed("workspace.forkCheck")).toBe(false);
  await expect(service.handle("workspace.forkCheck", { workspaceId }, { remote: true })).rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
  await expect(service.handle("workspace.create", { repoRoot, repoSlug: "repo", fork: { workspaceId } }, { remote: true })).rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
  expect(listWorkspaces({})).toHaveLength(1);
});

it("holds the forked workspace's checkout, as other work in it does", async () => {
  expect(service.lifecycleMutationWorkspaceId("workspace.create", { repoRoot, repoSlug: "repo", fork: { workspaceId } })).toBe(workspaceId);
  expect(service.lifecycleMutationWorkspaceId("workspace.create", { repoRoot })).toBeNull();
  await archiveWorkspace({ workspaceId, stashUncommitted: true });
  await expect(service.handle("workspace.create", { repoRoot, repoSlug: "repo", fork: { workspaceId } })).rejects.toThrow("archived");
});
