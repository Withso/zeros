import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../db/paths";
import { writeSettingsFileRaw } from "./files";
import {
  migrateWorkspaceSettings,
  ensureLocalSettingsIgnored,
  initializeWorkspaceSettings,
} from "./personal-repo";

export function workspaceSettingsBackupPath(workspaceId: string): string {
  const name = createHash("sha256").update(workspaceId).digest("hex");
  return path.join(zerosDataDir(), "workspace-settings", `${name}.toml`);
}

/** Keep workspace settings outside Git, including invalid TOML so archiving does not lose edits. */
export function backupWorkspaceSettings(
  workspaceId: string,
  root: string,
): void {
  if (!existsSync(root)) return; // retain the pre-hook recovery copy
  const source = migrateWorkspaceSettings(root);
  ensureLocalSettingsIgnored(
    root,
    `.zeros/${path.basename(source)}` as
      | ".zeros/settings.toml"
      | ".zeros/settings.local.toml",
  );
  if (existsSync(source))
    writeSettingsFileRaw(workspaceSettingsBackupPath(workspaceId), readFileSync(source, "utf8"));
  else removeWorkspaceSettingsBackup(workspaceId);
}

export function restoreWorkspaceSettings(
  workspaceId: string,
  root: string,
): void {
  const target = migrateWorkspaceSettings(root);
  ensureLocalSettingsIgnored(
    root,
    `.zeros/${path.basename(target)}` as
      | ".zeros/settings.toml"
      | ".zeros/settings.local.toml",
  );
  const source = workspaceSettingsBackupPath(workspaceId);
  // On resumed restore, leave the published file alone so edits since the first restore survive.
  if (existsSync(source) && !existsSync(target))
    writeSettingsFileRaw(target, readFileSync(source, "utf8"));
  else if (!existsSync(target)) initializeWorkspaceSettings(root);
}

export function removeWorkspaceSettingsBackup(workspaceId: string): void {
  rmSync(workspaceSettingsBackupPath(workspaceId), { force: true });
}
