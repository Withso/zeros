import { AGENT_PROVIDERS, isAgentProviderId } from "@zeros/protocol/agent-providers";

import type { DriveCode, DriveFile, DriveSource, DriveUnavailable, DriveUpload } from "../../platform/drive";
import { formatBytes } from "../settings/local-storage-format";

export function driveFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function driveFileFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** `who` is "person", "app" or an agent's id. */
export function writerName(who: string): string {
  if (who === "person") return "You";
  if (who === "app") return "Zeros";
  return isAgentProviderId(who) ? AGENT_PROVIDERS[who].name : "Agent";
}

/** Notes and log lines are often smaller than the kilobyte `formatBytes` starts at. */
export function driveSize(bytes: number): string {
  return bytes < 1000 ? `${bytes} B` : formatBytes(bytes);
}

export function fileCount(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "file" : "files"}`;
}

export interface DriveDeletion {
  groupId: string;
  /** All it deleted, more than the listed files when they run over a page. */
  count: number;
  files: DriveFile[];
}

export function groupDriveBin(files: readonly DriveFile[]): DriveDeletion[] {
  const groups = new Map<string, DriveFile[]>();
  for (const file of files) {
    const group = groups.get(file.groupId!);
    if (group) group.push(file);
    else groups.set(file.groupId!, [file]);
  }
  return [...groups].map(([groupId, entries]) => ({
    groupId,
    count: entries[0]!.groupCount ?? entries.length,
    files: entries,
  }));
}

export function deletionTitle(deletion: DriveDeletion): string {
  if (deletion.files[0]?.groupFolder) return driveFileName(deletion.files[0].groupFolder);
  return deletion.count === 1 ? driveFileName(deletion.files[0]!.path) : fileCount(deletion.count);
}

const REFUSALS: Record<DriveCode, string> = {
  key: "looks like it holds a key or password",
  size: "is over 100 MB",
  name: "has a name the Drive can’t use",
  taken: "shares its name with another file or folder",
  full: "didn’t fit, the Drive holds 10,000 files",
  gone: "is no longer there",
  reused: "couldn’t be read",
  text: "isn’t plain text",
  conflict: "changed in the meantime",
  io: "couldn’t be read",
  invalid: "couldn’t be read",
};

export function refusalText(path: string, code: DriveCode): string {
  return `${driveFileName(path)} ${REFUSALS[code]}.`;
}

/** Why nothing of a whole drop was added. */
export function uploadFailureText(reason: DriveUnavailable["reason"]): string | undefined {
  return reason === "full" ? "The Drive holds up to 10,000 files." : (unavailableText(reason) ?? undefined);
}

/** The files a person was asked about, by folder, with the answer for each. */
export function answeredUploads(
  files: readonly DriveUpload[],
  choice: "replace" | "both",
): { folder: string; sources: DriveSource[] }[] {
  const folders = new Map<string, DriveSource[]>();
  for (const { source, path, versionId } of files) {
    const folder = driveFileFolder(path);
    folders.set(folder, [
      ...(folders.get(folder) ?? []),
      choice === "replace" ? { source, replace: versionId } : { source, keepBoth: true },
    ]);
  }
  return [...folders].map(([folder, sources]) => ({ folder, sources }));
}

/** Why a project has no Drive here, or null when something went wrong. */
export function unavailableText(reason: DriveUnavailable["reason"]): string | null {
  if (reason === "organization") return "This project belongs to an organization. Its Drive isn’t ready yet.";
  if (reason === "cloud") return "This project is in the cloud. Its Drive isn’t ready yet.";
  if (reason === "remote") return "This project is on another computer. Open its Drive there.";
  return null;
}
