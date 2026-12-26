import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { DesignDirectoryListing } from "@zeros/design-runtime/directories";
import {
  discoverDesignDirectories,
  openableDesignDirectories,
  previewDesignDirectoryForEnter,
  resolveDesignDirectoryPointerState,
} from "./directory";
import { designDirectoryNameFor, withoutDesignDirectoryNameLease } from "./directory-registry";
import { parseDesignManifest } from "./manifest";
import {
  copiedDesignDirectories,
  designDocumentMetadataPath,
  hiddenDesignManifests,
  readDesignDirectoryRegistry,
  readDesignStorageFile,
} from "./metadata";
import { stickyRecognizedDesignDirectories } from "./recognition-store";

/** The checkout a listing reads: a workspace, or a repository root before any workspace exists. */
export interface DesignDirectoryScope {
  path: string;
  repoRoot: string;
  workspacePath?: string;
}

function hasDocument(root: string, directory: string): boolean {
  return existsSync(designDocumentMetadataPath(root, directory));
}

/** Folders whose registration is set aside under its hidden name, with the ID
 * they keep, and copies of another folder, with the ID they share with it. */
export function hiddenDesignDirectories(root: string): Map<string, string> {
  const hidden = new Map(copiedDesignDirectories(root));
  for (const file of hiddenDesignManifests(root)) {
    const directory = file.split("/").slice(0, -2).join("/");
    const source = readDesignStorageFile(root, file);
    if (!directory || source === null) continue;
    let id: string | undefined;
    try {
      const manifest = parseDesignManifest(source);
      if (manifest?.version === 3) id = manifest.id;
    } catch {
      continue;
    }
    if (id && !hasDocument(root, directory)) hidden.set(directory, id);
  }
  return hidden;
}

/** Whether the folder is there in exactly this spelling: after a change of
 * letter case, HEAD still names the old one, and some disks find both. */
function isOnDisk(root: string, directory: string): boolean {
  let parent = root;
  return directory.split("/").every((segment) => {
    const found = readdirSync(parent, { withFileTypes: true }).some((entry) => entry.name === segment && entry.isDirectory());
    parent = path.join(parent, segment);
    return found;
  });
}

/** The Design folders this checkout has now. Discovery also names the ones only HEAD or the index still holds, and copies. */
export async function liveDesignDirectories(root: string): Promise<string[]> {
  return (await openableDesignDirectories(root)).filter((directory) => {
    if (!isOnDisk(root, directory)) return false;
    try {
      return hasDocument(root, directory);
    } catch {
      // Two registrations compete here: the folder stays listed, and opening it says what is wrong.
      return true;
    }
  });
}

/** Whether Git still names a folder that was renamed or deleted since the last commit. */
export async function hasDepartedDesignDirectory(root: string): Promise<boolean> {
  return (await discoverDesignDirectories(root)).some((directory) => !isOnDisk(root, directory));
}

/** The folder a Design read opens (see withDesignReadWorkspace), or null when none is chosen. */
export function activeDesignDirectory(
  root: string,
  pointer: { directory: string; configured: boolean; valid: boolean },
  live: readonly string[],
): string | null {
  if (pointer.valid && pointer.configured && live.includes(pointer.directory)) return pointer.directory;
  const registered = designDirectoryNameFor(root);
  if (live.includes(registered)) return registered;
  return live.length === 1 ? live[0]! : null;
}

/** The Design folder a person gets in this checkout, whichever one the caller works in. */
export async function openDesignDirectory(root: string, repoRoot: string): Promise<string | null> {
  return withoutDesignDirectoryNameLease(async () =>
    activeDesignDirectory(root, await resolveDesignDirectoryPointerState({ repoRoot, workspacePath: root }), await liveDesignDirectories(root)));
}

export async function readDesignDirectoryListing(scope: DesignDirectoryScope): Promise<DesignDirectoryListing> {
  const { path: root, repoRoot, workspacePath } = scope;
  const [directories, pointer, sticky] = await Promise.all([
    liveDesignDirectories(root),
    resolveDesignDirectoryPointerState({ repoRoot, ...(workspacePath ? { workspacePath } : {}) }),
    stickyRecognizedDesignDirectories(root),
  ]);
  let target: DesignDirectoryListing["target"] = null;
  try {
    const directory = await previewDesignDirectoryForEnter(
      { path: root, repoRoot },
      { strict: false, additionalRecognized: sticky },
    );
    // Code-agent admission may reserve an empty directory so a future Design
    // switch cannot race its sandbox boundary. That vnode is not a Design
    // document yet: only the canvas marker means it was created.
    target = { directory, exists: hasDocument(root, directory) };
  } catch {
    target = null;
  }
  return {
    directories,
    hidden: [...hiddenDesignDirectories(root).keys()].sort((left, right) => left.localeCompare(right)),
    directoryIds: Object.fromEntries(
      Object.entries(readDesignDirectoryRegistry(root)?.directories ?? {}).map(([id, entry]) => [entry.path, id]),
    ),
    pointer: pointer.directory,
    active: activeDesignDirectory(root, pointer, directories) ?? designDirectoryNameFor(root),
    target,
  };
}
