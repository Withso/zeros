import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { SyncRepositorySchema, type SyncRepository } from "@zeros/protocol/workspace-sync";
import { SyncRootError } from "./engine-errors";

/**
 * sync-repositories-v1: the top level of a mirror of several repositories, on this Mac and in `zeros connect --cloud`
 * alike. It holds only this index and one subfolder per repository, and names each subfolder the mirror created with
 * the repository it holds: no other repository is ever synced into one. A subfolder whose repository left the
 * workspace stays, unsynced. The workspace and account name the mirror as a single repository's
 * `.zeros-sync/root.json` does.
 */
export const PROJECT_INDEX = ".zeros-sync-project.json";
export const ProjectIndexSchema = z.strictObject({
  version: z.literal(1), workspaceId: z.uuid(), accountId: z.string().min(1).max(256),
  // Every subfolder this mirror ever created, a moved repository's old one too.
  repositories: z.array(SyncRepositorySchema).max(1000),
});
export type ProjectIndex = z.infer<typeof ProjectIndexSchema>;

const MAX_INDEX_BYTES = 1024 * 1024;
/** What an empty sync folder may already hold. */
const IGNORED_IN_EMPTY = new Set([".DS_Store"]);

/**
 * A sync folder's layout as its own metadata names it: `single` (a `.zeros-sync` at its top), `several` (the project
 * index), or undefined while it is still empty and the workspace decides. Throws SyncRootError: not_directory,
 * not_empty, unsafe_root (unreadable or malformed index), other_workspace (another workspace's or account's index).
 */
export async function inspectSyncFolder(folder: string, identity: { workspaceId: string; accountId: string }):
Promise<{ root: string; layout?: "single" | "several" }> {
  const root = await realpath(folder).catch(() => { throw new SyncRootError("not_directory"); });
  if (!(await stat(root)).isDirectory()) throw new SyncRootError("not_directory");
  if (await lstat(join(root, ".zeros-sync")).catch(() => null)) return { root, layout: "single" };
  if (await readProjectIndex(root, identity)) return { root, layout: "several" };
  if ((await readdir(root)).some(name => !IGNORED_IN_EMPTY.has(name))) throw new SyncRootError("not_empty");
  return { root };
}

/** This workspace's index at `root`, or undefined when there is none. */
export async function readProjectIndex(root: string, identity: { workspaceId: string; accountId: string }): Promise<ProjectIndex | undefined> {
  let handle;
  try { handle = await open(join(root, PROJECT_INDEX), "r"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SyncRootError("unsafe_root");
  }
  let index: ProjectIndex;
  try {
    const info = await handle.stat();
    // A link or a second name could make another folder's index read as this one's.
    const named = await lstat(join(root, PROJECT_INDEX));
    if (!info.isFile() || !named.isFile() || named.ino !== info.ino || info.nlink !== 1 || info.size > MAX_INDEX_BYTES) throw new SyncRootError("unsafe_root");
    index = ProjectIndexSchema.parse(JSON.parse(await handle.readFile("utf8")));
  } catch (error) { throw error instanceof SyncRootError ? error : new SyncRootError("unsafe_root"); }
  finally { await handle.close(); }
  if (index.workspaceId !== identity.workspaceId || index.accountId !== identity.accountId) throw new SyncRootError("other_workspace");
  return index;
}

/** Replaces the index at `root` in one rename, so a stop never leaves half of one. */
export async function writeProjectIndex(root: string, identity: { workspaceId: string; accountId: string }, repositories: readonly SyncRepository[]): Promise<void> {
  const temporary = join(root, `.zeros-sync-project.${randomUUID()}.tmp`);
  const text = JSON.stringify({ version: 1, workspaceId: identity.workspaceId, accountId: identity.accountId, repositories: [...repositories] } satisfies ProjectIndex);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, join(root, PROJECT_INDEX));
  } finally { await rm(temporary, { force: true }); }
}
