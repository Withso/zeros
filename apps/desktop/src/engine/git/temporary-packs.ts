import { execFile } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import path from "node:path";

let active = 0;
let generation = 0;

export async function withGitActivity<T>(run: () => Promise<T>): Promise<T> {
  ++generation;
  ++active;
  try { return await run(); }
  finally { --active; }
}

// Also cover helpers in another process and linked worktrees. Skip the whole
// pass when process visibility is unavailable or another Git is running.
function gitIdle(): Promise<boolean> {
  return new Promise(resolve => {
    execFile("/usr/bin/pgrep", ["-x", "git|git-.*"], { timeout: 1_000 }, error => resolve(error?.code === 1));
  });
}

export async function cleanTemporaryPacks(root: string, idle = gitIdle): Promise<void> {
  if (active) return;
  const before = generation;
  const cutoff = Date.now() - 86_400_000;
  try {
    const pack = path.join(await realpath(root), ".git", "objects", "pack");
    if (await realpath(pack) !== pack) return;
    for (const entry of await readdir(pack, { withFileTypes: true })) {
      if (!entry.isFile() || !/^tmp_pack_[a-zA-Z0-9]+$/.test(entry.name)) continue;
      const file = path.join(pack, entry.name);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      if (before !== generation || !await idle()) return;
      const check = await lstat(file);
      if (stat.dev !== check.dev || stat.ino !== check.ino || stat.mtimeMs !== check.mtimeMs || !check.isFile()) continue;
      if (await realpath(pack) !== pack || before !== generation) return;
      // No yield between the last idle check and unlink: a new create must never queue behind maintenance.
      unlinkSync(file);
    }
  } catch { /* Best effort on a later idle pass. */ }
}

const scheduled = new Set<string>();
export function schedulePackCleanup(root: string): void {
  if (scheduled.has(root)) return;
  scheduled.add(root);
  setTimeout(() => {
    scheduled.delete(root);
    void cleanTemporaryPacks(root);
  }, 5_000).unref();
}
