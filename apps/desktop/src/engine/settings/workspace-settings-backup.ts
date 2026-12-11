import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../db/paths";
import { repoLocalSettingsPath, repoSettingsPath, writeSettingsFileRaw } from "./files";
import { ensureLocalSettingsIgnored, workspaceSettingsPath } from "./personal-repo";
import { deleteWorkspaceSettings } from "./store";

/**
 * Workspace overrides live in zeros.db under the workspace id, so archive and restore keep them. A workspace's own
 * settings file can still hold MCP servers, so archiving keeps a copy and restoring puts it back.
 */

export function workspaceSettingsBackupPath(workspaceId: string): string {
  const name = createHash("sha256").update(workspaceId).digest("hex");
  return path.join(zerosDataDir(), "workspace-settings", `${name}.toml`);
}

/** The checkout's settings file as it is; never renamed or created. */
function existingWorkspaceSettingsFile(root: string): string | null {
  for (const file of [repoSettingsPath(root), repoLocalSettingsPath(root)]) if (existsSync(file)) return file;
  return null;
}

/** Keep workspace settings outside Git, including invalid TOML so archiving does not lose edits. */
export function backupWorkspaceSettings(
  workspaceId: string,
  root: string,
): void {
  if (!existsSync(root)) return; // retain the pre-hook recovery copy
  const source = existingWorkspaceSettingsFile(root);
  if (source)
    writeSettingsFileRaw(workspaceSettingsBackupPath(workspaceId), readFileSync(source, "utf8"));
  else removeWorkspaceSettingsBackup(workspaceId);
}

export function restoreWorkspaceSettings(
  workspaceId: string,
  root: string,
): void {
  const source = workspaceSettingsBackupPath(workspaceId);
  // On resumed restore, leave the published file alone so edits since the first restore survive.
  if (!existsSync(source) || existingWorkspaceSettingsFile(root)) return;
  const target = workspaceSettingsPath(root);
  ensureLocalSettingsIgnored(
    root,
    `.zeros/${path.basename(target)}` as
      | ".zeros/settings.toml"
      | ".zeros/settings.local.toml",
  );
  writeSettingsFileRaw(target, readFileSync(source, "utf8"));
}

export function removeWorkspaceSettingsBackup(workspaceId: string): void {
  rmSync(workspaceSettingsBackupPath(workspaceId), { force: true });
}

/** A permanently deleted workspace takes its stored overrides and its file backup with it. */
export function removeWorkspaceSettings(workspaceId: string): void {
  removeWorkspaceSettingsBackup(workspaceId);
  try {
    deleteWorkspaceSettings(workspaceId);
  } catch (error) {
    console.warn("[Zeros] could not remove a deleted workspace's settings:", error instanceof Error ? error.message : String(error));
  }
}
