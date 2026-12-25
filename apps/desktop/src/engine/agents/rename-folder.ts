import { chmod, lstat, rename } from "node:fs/promises";

/**
 * Renames a folder that was made read-only. macOS before 26 allows that only while its owner may write in it, also inside the
 * same parent, so there it can be written to for that moment. What lies in it stays read-only.
 */
export async function renameReadOnlyFolder(from: string, to: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const info = await lstat(from), opens = platform === "darwin" && info.isDirectory() && !(info.mode & 0o200);
  if (opens) await chmod(from, 0o755);
  await rename(from, to);
  if (opens) await chmod(to, 0o555);
}
