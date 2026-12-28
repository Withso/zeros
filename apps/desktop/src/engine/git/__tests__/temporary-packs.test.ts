import { mkdtemp, mkdir, realpath, rm, writeFile, utimes, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { cleanTemporaryPacks, withGitActivity } from "../temporary-packs";

it("deletes only old temporary packs and only in idle repositories", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "idle-pack-")));
  const git = path.join(root, ".git"), pack = path.join(git, "objects/pack");
  const now = Math.floor(Date.now() / 1000);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  try {
    await mkdir(pack, { recursive: true });
    const old = Array.from({ length: 10 }, (_, i) => "tmp_pack_old" + i);
    for (const name of [...old, "tmp_pack_today", "tmp_pack_day", "pack-a.pack", "tmp_idx_old"]) {
      const file = path.join(pack, name);
      const time = now - (name.endsWith("_today") ? 60 : name.endsWith("_day") ? 86400 : 86401);
      await writeFile(file, "");
      await utimes(file, time, time);
    }
    await symlink("pack-a.pack", path.join(pack, "tmp_pack_link"));
    await withGitActivity(() => cleanTemporaryPacks(root), () => git);
    expect(await readdir(pack)).toContain(old[0]);
    await withGitActivity(() => cleanTemporaryPacks(root), () => "/another/.git");
    expect((await readdir(pack)).sort()).toEqual(["pack-a.pack", "tmp_idx_old", "tmp_pack_day", "tmp_pack_link", "tmp_pack_today"]);
    await cleanTemporaryPacks(path.join(root, "missing"));
  } finally {
    clock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
