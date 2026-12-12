import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { openZerosDb } from "../db/database";
import { zerosDataDir } from "../db/paths";
import { readSettingsFileText, repoLocalSettingsPath, writeSettingsFileRaw } from "./files";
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
 * Both private names at once (an archive hook can create one after settings were checked) is refused: only one
 * would be kept, and the other could be removed with the checkout.
 */
function selectedWorkspaceSettingsFile(root: string): string {
  const checkout = personalWorkspaceRoot(root);
  const selected = workspaceSettingsPath(checkout);
  const legacy = repoLocalSettingsPath(checkout);
  if (selected === legacy || !existsSync(legacy)) return selected;
  if (existsSync(selected))
    throw new Error(
      "Both workspace settings.toml and settings.local.toml exist. Consolidate their overrides into settings.toml before removing the older personal file.",
    );
  return legacy;
}

/**
 * Keep workspace settings outside Git, including invalid TOML so archiving does not lose edits, and a save still
 * waiting for a held file: that is what the file should say. A waiting copy that cannot be read stops the archive.
 */
export function backupWorkspaceSettings(
  workspaceId: string,
  root: string,
): void {
  if (!existsSync(root)) return; // retain the pre-hook recovery copy
  const text = readSettingsFileText(selectedWorkspaceSettingsFile(root));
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

/**
 * A permanently deleted workspace takes its stored overrides and its file backup with it. `deleteRow` removes the
 * workspace record in the same transaction as its settings rows (no foreign key ties them), so a failed delete leaves
 * both, and the workspace can be deleted again. The file backup is removed after the commit.
 */
export function deleteWorkspaceWithSettings(workspaceId: string, deleteRow: () => void): void {
  openZerosDb().transaction(() => {
    deleteRow();
    deleteWorkspaceSettings(workspaceId);
  })();
  removeWorkspaceSettingsBackup(workspaceId);
}
