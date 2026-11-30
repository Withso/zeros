import { realpathSync } from "node:fs";
import path from "node:path";
import { runFile } from "./git-exec";
import { getWorkspaceMeta, isManagedWorktreePath, WORKSPACE_OWNERSHIP_META_KEY } from "./state";
import type { Workspace } from "./types";

const KEY = "push.autoSetupRemote";
const PROBE_ENV_NAMES = new Set([
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE",
  "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

/** Supply the default to a Local managed workspace process after probing the
 * Git configuration it inherits. The main checkout shares repository config. */
export async function workspacePushEnvironment(
  cwd: string,
  env: Record<string, string>,
  workspace: Workspace | null,
): Promise<Record<string, string>> {
  if (
    !workspace || workspace.placement === "cloud" ||
    !isManagedWorktreePath(workspace.path) ||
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
  try {
    const root = realpathSync(workspace.path);
    const repo = realpathSync(workspace.repoRoot);
    const folder = realpathSync(cwd);
    if (root === repo || (folder !== root && !folder.startsWith(root + path.sep))) return env;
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

  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: KEY,
    [`GIT_CONFIG_VALUE_${count}`]: "true",
  };
}
