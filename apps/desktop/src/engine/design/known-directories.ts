// ──────────────────────────────────────────────────────────
// Which folder has each Design ID in this workspace
// ──────────────────────────────────────────────────────────
//
// Two folders can have one ID: somebody copied a folder, or Git brought one
// back after a rename. Neither the ID nor a file's age then says which one the
// person works in: a checkout writes both anew, and an edit can write the
// registration of the first one again. So the engine keeps the folder it knew
// by this ID beside the workspace's other private Design state.
//
// It decides between two folders that are both there, and nothing else. A lost
// or damaged file only means that their age and name decide.
// ──────────────────────────────────────────────────────────

import { isDeepStrictEqual } from "node:util";
import { designPrivateStorageDirectory, readDesignStorageFile, writePrivateDesignState } from "./metadata-storage";

const FILE = "known-directories.json";
/** Folders of other branches stay known; past this only today's do. */
const MAX_KNOWN = 256;

export function knownDesignDirectories(workspace: string): Record<string, string> {
  try {
    const value = JSON.parse(readDesignStorageFile(designPrivateStorageDirectory(workspace), FILE) ?? "null") as
      { version?: unknown; directories?: unknown } | null;
    if (value?.version !== 1 || !value.directories || typeof value.directories !== "object") return {};
    return Object.fromEntries(Object.entries(value.directories).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

export function rememberKnownDesignDirectories(workspace: string, current: Record<string, string>): void {
  const known = knownDesignDirectories(workspace);
  const next = { ...known, ...current };
  if (isDeepStrictEqual(next, known)) return;
  const directories = Object.keys(next).length > MAX_KNOWN ? current : next;
  try {
    writePrivateDesignState(workspace, FILE, `${JSON.stringify({ version: 1, directories })}\n`);
  } catch {
    // A full disk must not keep anybody from reading a design.
  }
}
