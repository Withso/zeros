import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isZerosDbOpen } from "../../db/database";
import { zerosDataDir, zerosStateRoot } from "../../db/paths";
import { hostGitEnvironment } from "../../git/host-git-environment";
import { getWorkspaceById, getWorkspaceLifecycle, getWorkspaceMeta, setStateRootForTesting } from "../../git/state";
import { createWorkspace, HOST_OPERATION_META_KEY } from "../../git/worktree";
import { HOST_SERVICES, hostServeSteps, serveHost } from "../serve";
import { hostProfileEnv, hostProfileLayout } from "../profile";
import { cleanUpHostProcesses, git, gitWorktrees, markFixtureProfile, tempDir } from "./host-process-fixtures";
import { itDirectHost } from "./profile-fixtures";

afterEach(async () => {
  setStateRootForTesting(null);
  await cleanUpHostProcesses();
});

/** A clone with an origin and the automation a desktop create runs: a setup script and a files-to-copy rule. */
function repository(t: string): string {
  const seed = path.join(t, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "x\n");
  fs.writeFileSync(path.join(seed, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(seed, ".worktreeinclude"), ".env\n");
  fs.mkdirSync(path.join(seed, ".zeros"));
  fs.writeFileSync(path.join(seed, ".zeros", "settings.toml"), `[scripts]\nsetup = "touch SETUP_RAN"\n`);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "x");
  const remote = path.join(t, "remote.git");
  git(t, "clone", "-q", "--bare", seed, remote);
  const repo = path.join(t, "repo");
  git(t, "clone", "-q", remote, repo);
  fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
  return repo;
}

/** The desktop's own create: automation on, files seeded, setup handed back, no host marker. */
async function expectDesktopCreate(repo: string) {
  const created = await createWorkspace({ repoRoot: repo, placement: "local" });
  expect(created.automation).toBeUndefined();
  expect(created.setupCommand).toBe("touch SETUP_RAN");
  expect(fs.readFileSync(path.join(created.path, ".env"), "utf8")).toBe("SECRET=1\n");
  expect(getWorkspaceLifecycle(created.workspaceId)).toBeNull();
  expect(getWorkspaceMeta(created.workspaceId, HOST_OPERATION_META_KEY)).toBeNull();
  expect(getWorkspaceById(created.workspaceId)).toMatchObject({
    placement: "local", organizationId: null, repoRoot: repo,
  });
  expect(gitWorktrees(repo)).toContain(created.path);
  return created;
}

describe.skipIf(process.platform === "win32")("the desktop outside a host profile", () => {
  it("creates personal workspaces with repository automation as before, and still refuses new organization-owned Local ones", async () => {
    const t = tempDir("zh-desktop-");
    setStateRootForTesting(path.join(t, "state"));
    const repo = repository(t);
    await expectDesktopCreate(repo);
    await expect(createWorkspace({ repoRoot: repo, placement: "local", organizationId: "org_regression" }))
      .rejects.toThrow(/Organization workspaces must be created in the cloud/);
    await expect(createWorkspace({ repoRoot: repo, placement: "cloud" }))
      .rejects.toThrow(/Organization workspaces must be created in the cloud/);
    expect(gitWorktrees(repo)).toHaveLength(1);
  }, 60_000);

  itDirectHost("is left as it was by a host that started and stopped in the same process", async () => {
    const t = tempDir("zh-desktop-");
    const names = [...Object.keys(hostProfileEnv(hostProfileLayout("/x"))), "HOME", "XDG_CONFIG_HOME"];
    const envBefore = Object.fromEntries(names.map(name => [name, process.env[name]]));
    const rootsBefore = { state: zerosStateRoot(), data: zerosDataDir() };
    expect(hostGitEnvironment()).toBeNull();
    expect(isZerosDbOpen()).toBe(false);

    const running = await serveHost(hostServeSteps({ root: markFixtureProfile(path.join(t, "profile")) }));
    expect(running.selection).toEqual(HOST_SERVICES);
    expect(process.env.ZEROS_HOST_PROFILE).toBe(path.join(t, "profile"));
    await running.stop();

    expect(Object.fromEntries(names.map(name => [name, process.env[name]]))).toEqual(envBefore);
    expect({ state: zerosStateRoot(), data: zerosDataDir() }).toEqual(rootsBefore);
    expect(hostGitEnvironment()).toBeNull();
    expect(isZerosDbOpen()).toBe(false);

    setStateRootForTesting(path.join(t, "state"));
    await expectDesktopCreate(repository(t));
  }, 60_000);
});
