import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";

// Resolve linked worktrees to the common Git directory only for a deletion,
// never as an extra filesystem probe on a normal Git call.
const active = new Set<() => string | undefined>();
export async function withGitActivity<T>(run: () => Promise<T>, owner: () => string | undefined): Promise<T> {
  active.add(owner);
  try { return await run(); }
  finally { active.delete(owner); }
}

export async function cleanTemporaryPacks(root: string): Promise<void> {
  try {
    const git = path.join(await realpath(root), ".git");
    const pack = path.join(git, "objects", "pack");
    const cutoff = Date.now() - 86_400_000;
    for (const name of await readdir(pack)) {
      if (!/^tmp_pack_[a-zA-Z0-9]+$/.test(name)) continue;
      const file = path.join(pack, name);
      if (await realpath(pack) !== pack) return;
      const stat = await lstat(file);
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      if ([...active].some(owner => owner() === git)) return;
      await unlink(file);
    }
  } catch { /* A later idle pass can try again. */ }
}
