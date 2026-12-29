import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { FileHandle } from "node:fs/promises";
import { relativeDrive } from "./folder-io";

// Compare the exact bytes that went into the scratch index, including any
// Git filters. If staging saw a later edit it stays in the checkpoint.
export type ArchivedDrive = ReadonlyMap<string, { sha256: string; git: string; git256: string }>;
export async function archiveDigest(data: Uint8Array, sha256: string) {
  const header = "blob " + data.length + "\0";
  const git = createHash("sha1").update(header),
    git256 = createHash("sha256").update(header);
  const block = 256 * 1024;
  for (let i = 0; i < data.length; i += block) {
    if (i) await setImmediate();
    const chunk = data.subarray(i, i + block);
    git.update(chunk);
    git256.update(chunk);
  }
  return { sha256, git: git.digest("hex"), git256: git256.digest("hex") };
}

export function storedPaths(stored: ArchivedDrive, index: string) {
  const paths: string[] = [];
  for (const row of index.split("\0")) {
    const tab = row.indexOf("\t"),
      path = row.slice(tab + 1);
    if (!path.startsWith(relativeDrive + "/")) continue;
    const file = stored.get(path.slice(relativeDrive.length + 1));
    const [mode, id] = row.slice(0, tab).split(" ");
    if (file && mode.startsWith("100") && (file.git === id || file.git256 === id)) paths.push(path);
  }
  return paths;
}

export async function storedCopy(stored: ArchivedDrive, path: string, file: FileHandle, size: number) {
  if (!path.startsWith("drive/")) return false;
  const expected = stored.get(path.slice("drive/".length));
  if (!expected) return false;
  const hash = createHash("sha256"),
    buffer = Buffer.allocUnsafe(65536);
  for (let at = 0; at < size; ) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(size - at, buffer.length), at);
    if (!bytesRead) return false;
    hash.update(buffer.subarray(0, bytesRead));
    at += bytesRead;
  }
  return hash.digest("hex") === expected.sha256;
}
