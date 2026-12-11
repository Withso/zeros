import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../db/paths";
import { readBoundedUtf8FileSync } from "../files/bounded-read-sync";
import { repoLocalSettingsPath, writeSettingsFileRaw } from "./files";
import { ensureLocalSettingsIgnored, personalWorkspaceRoot, workspaceSettingsPath } from "./personal-repo";
import { deleteWorkspaceSettings } from "./store";

/**
 * Workspace overrides live in zeros.db under the workspace id, so archive and restore keep them. A workspace's own
 * settings file can still hold MCP servers, so archiving keeps a copy and restoring puts it back.
 */

export function workspaceSettingsBackupPath(workspaceId: string): string {
  const name = createHash("sha256").update(workspaceId).digest("hex");
  return path.join(zerosDataDir(), "workspace-settings", `${name}.toml`);
}

/**
 * The checkout's private settings file, as the workspace layer reads it, without renaming anything: the selected
 * file (settings.local.toml when the branch tracks settings.toml), else an older settings.local.toml still in place.
 */
function selectedWorkspaceSettingsFile(root: string): string {
  const checkout = personalWorkspaceRoot(root);
  const selected = workspaceSettingsPath(checkout);
  const legacy = repoLocalSettingsPath(checkout);
  return selected !== legacy && !existsSync(selected) && existsSync(legacy) ? legacy : selected;
}

/** The file's bytes, opened once without following links; null when it does not exist. */
function readPrivateSettingsFile(file: string): string | null {
  try {
    return readBoundedUtf8FileSync(file, 4 * 1024 * 1024, { noFollow: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** Keep workspace settings outside Git, including invalid TOML so archiving does not lose edits. */
export function backupWorkspaceSettings(
  workspaceId: string,
  root: string,
): void {
  if (!existsSync(root)) return; // retain the pre-hook recovery copy
  const text = readPrivateSettingsFile(selectedWorkspaceSettingsFile(root));
  if (text !== null) writeSettingsFileRaw(workspaceSettingsBackupPath(workspaceId), text);
  else removeWorkspaceSettingsBackup(workspaceId);
}

export function restoreWorkspaceSettings(
  workspaceId: string,
  root: string,
): void {
  const source = workspaceSettingsBackupPath(workspaceId);
  // On resumed restore, leave the published file alone so edits since the first restore survive.
  if (!existsSync(source) || existsSync(selectedWorkspaceSettingsFile(root))) return;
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
