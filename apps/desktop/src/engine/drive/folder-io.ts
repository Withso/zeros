import { lstatSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openBoundedDirectorySync } from "@zeros/drive-machine/directory";
import { mark } from "@zeros/drive-machine/folder-io";
import { excludeLocalGitPath } from "../git/local-path-exclude";
export * from "@zeros/drive-machine/folder-io";

export const relativeDrive = ".context/drive";
export type Place = {
  key: string;
  root: string;
  drive: string;
  workspace?: string;
  exclusion?: () => boolean;
  retiring?: boolean;
};

export async function prepare(place: Place) {
  if (place.workspace) {
    const workspace = dirname(dirname(place.root));
    const held = openBoundedDirectorySync(workspace);
    try {
      if (!place.exclusion?.() || !lstatSync(join(held.path, relativeDrive, mark), { throwIfNoEntry: false })) {
        place.exclusion = excludeLocalGitPath(workspace, relativeDrive, true) || undefined;
        if (!place.exclusion) return false;
      }
      for (const name of [".context", relativeDrive]) {
        const path = join(held.path, name);
        await mkdir(path, { mode: 0o700 }).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
        if (!(await lstat(path)).isDirectory()) return false;
      }
    } finally {
      held.close();
    }
  } else openBoundedDirectorySync(place.root, !place.retiring).close();
  return true;
}

/** Where a shared Drive keeps the files only its owner sees. */
export const relativePrivateDrive = ".context/drive-private";

/** Prepares the private folder the way `prepare` does the project's. */
export async function preparePrivate(place: Place) {
  const workspace = dirname(dirname(place.root));
  const held = openBoundedDirectorySync(workspace);
  try {
    if (!place.exclusion?.() || !lstatSync(join(held.path, relativePrivateDrive, mark), { throwIfNoEntry: false })) {
      place.exclusion = excludeLocalGitPath(workspace, relativePrivateDrive, true) || undefined;
      if (!place.exclusion) return false;
    }
    for (const name of [".context", relativePrivateDrive]) {
      const path = join(held.path, name);
      await mkdir(path, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await lstat(path)).isDirectory()) return false;
    }
  } finally {
    held.close();
  }
  return true;
}
