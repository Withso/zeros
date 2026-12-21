import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { strict as assert } from "node:assert";
import { sealZerosDbForRuntimeHandoff } from "../../apps/desktop/src/engine/db/database";
import { zerosDataDir, zerosStateRoot, zerosWorkspacesRoot } from "../../apps/desktop/src/engine/db/paths";
import { claimProfile } from "../../apps/desktop/src/engine/profile-owner";
import { profileIdentity } from "../../apps/desktop/src/engine/profile-identity";
import { deleteKeychainKey, systemSecurity } from "../../apps/desktop/src/engine/host/platform-secrets";
import { readPrivateFile, removePrivateFile } from "../../apps/desktop/src/engine/host/private-file";

async function seed(home: string) {
  const { WorkspaceService } = await import("../../apps/desktop/src/engine/workspace/service");
  const repoRoot = join(home, "repo");
  mkdirSync(repoRoot, { mode: 0o700 });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, stdio: "ignore" });
  git("init", "-b", "main");
  writeFileSync(join(repoRoot, "README.md"), "initial\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  const service = new WorkspaceService(repoRoot);
  const project = { repoRoot, repoSlug: "existing" };
  await service.handle("project.upsert", project);
  const workspace = await service.handle("workspace.create", {
    ...project, baseBranch: "main", placement: "local", runRepoScripts: false, allowAutoSetup: false,
  }) as { path: string; workspaceId: string };
  assert(realpathSync(workspace.path).startsWith(zerosWorkspacesRoot() + "/"));
  const time = Date.now();
  await service.handle("chats.upsert", { chat: {
    folder: workspace.path, title: "Existing work", createdAt: time, updatedAt: time, id: randomUUID(),
  } });
  writeFileSync(join(workspace.path, "README.md"), workspace.workspaceId + "\n");
}

function cleanup(data: string) {
  const dir = join(data, "engine-service");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  assert(process.platform === "darwin" && realpathSync(dir) === dir);
  const raw = readPrivateFile(dir, "desktop.key", 16384);
  if (raw === null) return;
  const entry = JSON.parse(raw);
  const storage = profileIdentity(data, lstatSync(data, { bigint: true })).storage;
  assert(entry.kind === "keychain" && entry.profile === storage);
  deleteKeychainKey(entry.account, entry.digest, systemSecurity, {}, {
    service: "build.zeros.engine-service", name: "engine attachment key",
  });
  assert(removePrivateFile(dir, "desktop.key"));
}

async function main() {
  const home = realpathSync(process.env.HOME!);
  const scratch = realpathSync(process.env.TMPDIR!);
  const instance = basename(scratch).toLowerCase();
  assert(/^zeros-installed-[a-z0-9]{6}$/.test(instance));
  assert(process.env.ZEROS_INSTANCE === instance && process.env.ZEROS_CHANNEL === "dev");
  const data = zerosDataDir();
  if (process.platform === "darwin") {
    assert(data === join(home, "Library", "Application Support", "com.zeros.dev._installed." + instance));
    assert(zerosStateRoot() === join(home, ".zeros-dev-_installed." + instance));
    assert(zerosWorkspacesRoot() === join(home, "zeros-dev-_installed." + instance, "workspaces"));
  } else {
    assert(home === join(scratch, "home"));
    assert([data, zerosStateRoot(), zerosWorkspacesRoot()].every(root => root.startsWith(home + "/")));
  }
  const owner = claimProfile(data, "sidecar");
  try {
    assert(realpathSync(data) === data);
    if (process.argv[2] === "seed") await seed(scratch);
    else if (process.argv[2] === "cleanup") cleanup(data);
    else throw new Error("Unknown rehearsal action");
    sealZerosDbForRuntimeHandoff();
  } finally {
    owner.release();
  }
}
void main().catch(() => {
  console.error("Installed profile preparation or cleanup failed.");
  process.exitCode = 1;
});
