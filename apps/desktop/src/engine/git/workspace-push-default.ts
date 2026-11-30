import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runFile } from "./git-exec";
import {
  getWorkspaceMeta, hasManagedWorkspaceLocation, WORKSPACE_OWNERSHIP_META_KEY, zerosStateRoot,
} from "./state";
import type { Workspace } from "./types";

const KEY = "push.autoSetupRemote";
const PROBE_ENV_NAMES = new Set([
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE",
  "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

async function pushDefaultConfigPath(): Promise<string> {
  const config = path.join(zerosStateRoot(), "workspace-push-default-v1.gitconfig");
  if (!existsSync(config)) {
    const temporary = config + "." + randomUUID();
    try {
      await writeFile(temporary, "[push]\n\tautoSetupRemote = true\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, config);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  return config;
}

/** Supply the default to a Local managed workspace process after probing the
 * Git configuration it inherits. The main checkout shares repository config. */
export async function workspacePushEnvironment(
  cwd: string,
  env: Record<string, string>,
  workspace: Workspace | null,
): Promise<Record<string, string>> {
  if (
    !workspace || workspace.placement === "cloud" ||
    !hasManagedWorkspaceLocation(workspace) ||
    getWorkspaceMeta(workspace.id, WORKSPACE_OWNERSHIP_META_KEY) === "adopted"
  ) return env;

  const count = Number(env.GIT_CONFIG_COUNT || "0");
  if (!Number.isSafeInteger(count) || count < 0) return env;

  // Read settings without executing programs or inheriting launch controls
  // from workspace env overlays. GIT_CONFIG applies only to "git config".
  const probeEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  Object.assign(probeEnv, Object.fromEntries(Object.entries(env).filter(([name]) =>
    PROBE_ENV_NAMES.has(name) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name),
  )));
  let root: string;
  try {
    root = realpathSync(workspace.path);
    const repo = realpathSync(workspace.repoRoot);
    const folder = realpathSync(cwd);
    if (root === repo || (folder !== root && !folder.startsWith(root + path.sep))) return env;
  } catch {
    return env;
  }

  try {
    await runFile("git", ["config", "--includes", "--get", KEY], {
      cwd, env: probeEnv, timeoutMs: 2000, maxBufferBytes: 64 * 1024,
    });
    return env;
  } catch (error) {
    // Exit 1 with no output is the missing-key status. Preserve the caller's
    // environment if the probe instead failed or had malformed config.
    const failure = error as { code?: unknown; stderr?: string };
    if (failure.code !== 1 || failure.stderr !== "") return env;
  }

  try {
    const { stdout } = await runFile("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: root,
      env: { PATH: probeEnv.PATH },
      timeoutMs: 2000,
      maxBufferBytes: 64 * 1024,
    });
    const gitDir = realpathSync(stdout.replace(/\r?\n$/, ""));
    if (gitDir === path.join(root, ".git")) return env;
    // Match the linked worktree's Git directory even after cd or git -C.
    const exactGitDir = gitDir.replace(/[\\*?[]/g, "\\$&");
    return {
      ...env,
      GIT_CONFIG_COUNT: String(count + 1),
      ["GIT_CONFIG_KEY_" + count]: "includeIf.gitdir:" + exactGitDir + ".path",
      ["GIT_CONFIG_VALUE_" + count]: await pushDefaultConfigPath(),
    };
  } catch {
    return env;
  }
}
