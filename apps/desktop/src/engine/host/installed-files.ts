import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { verifiedExecutable } from "./pinned-executable";

/** The files of an agent that is many files, and the checksum of all of them. */
export type HostAgentFiles = { folder: string; sha256: string };

/**
 * One checksum of every file below `folder`, by name and content: what `sha256sum` prints for them, in the order of
 * their names. Null when it can't be told, or when anything else than files and folders is there.
 */
export function filesDigest(folder: string): string | null {
  try {
    const names: string[] = [], all = createHash("sha256");
    for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
      if (entry.isDirectory()) continue;
      if (!entry.isFile()) return null;
      names.push(relative(folder, join(entry.parentPath, entry.name)).split(sep).join("/"));
    }
    for (const name of names.sort()) all.update(`${createHash("sha256").update(readFileSync(join(folder, name))).digest("hex")}  ${name}\n`);
    return all.digest("hex");
  } catch { return null; }
}

/** Right before it is used: throws unless a runtime is still the one that was pinned, with every file it has. */
export function verifiedRuntime({ files, ...executable }: { executable: string; sha256: string; files?: HostAgentFiles }): void {
  verifiedExecutable(executable);
  if (files && filesDigest(files.folder) !== files.sha256) throw new Error("Changed agent files");
}
