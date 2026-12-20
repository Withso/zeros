import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type * as Engine from "@zeros/design-engine/host/git-local-index-fingerprint";
import { resolveGitdir } from "../git-dir";

// The same observation the desktop takes: checkout and Git directory identity plus the index's stat, never file content.
export const localIndexFingerprint: typeof Engine.localIndexFingerprint = async root => {
  try {
    const gitDirectory = await resolveGitdir(root);
    const [physicalRoot, physicalGit, rootInfo, gitInfo] = await Promise.all([
      realpath(root), realpath(gitDirectory), stat(root, { bigint: true }), stat(gitDirectory, { bigint: true }),
    ]);
    let index: string;
    try {
      const info = await lstat(path.join(physicalGit, "index"), { bigint: true });
      if (!info.isFile()) return null;
      index = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(":");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      index = "missing";
    }
    return JSON.stringify([physicalRoot, physicalGit, String(rootInfo.dev), String(rootInfo.ino), String(gitInfo.dev), String(gitInfo.ino), index]);
  } catch {
    return null;
  }
};
