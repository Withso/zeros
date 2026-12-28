import { mkdtemp, mkdir, rm, writeFile, utimes, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { cleanTemporaryPacks, withGitActivity } from "../temporary-packs";

it("removes only abandoned pack files, outside creation and Git activity", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "idle-pack-"));
  const pack = path.join(root, ".git/objects/pack");
  const file = (name: string) => path.join(pack, name);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const idle = vi.fn(async () => true);
  try {
    await mkdir(pack, { recursive: true });
    for (const name of ["tmp_pack_old123", "tmp_pack_new123", "pack-a.pack", "tmp_idx_old123"]) {
      await writeFile(file(name), "");
      const then = new Date(now - (name.includes("new") ? 60_000 : 86_401_000));
      await utimes(file(name), then, then);
    }
    for (let i = 0; i < 10; i++) {
      const target = file(`tmp_pack_old00${i}`);
      await writeFile(target, "");
      const then = new Date(now - 86_401_000);
      await utimes(target, then, then);
    }
    const day = new Date(now - 86_400_000);
    await writeFile(file("tmp_pack_oneDay"), "");
    await utimes(file("tmp_pack_oneDay"), day, day);
    await symlink(file("pack-a.pack"), file("tmp_pack_link12"));
    await mkdir(file("tmp_pack_dir123"));
    await withGitActivity(() => cleanTemporaryPacks(root, idle));
    expect(idle).not.toHaveBeenCalled();
    await cleanTemporaryPacks(root, async () => false);
    expect(await readdir(pack)).toContain("tmp_pack_old123");
    await cleanTemporaryPacks(root, () => withGitActivity(async () => true));
    expect(await readdir(pack)).toContain("tmp_pack_old123");
    await cleanTemporaryPacks(root, idle);
    expect((await readdir(pack)).sort()).toEqual(["pack-a.pack", "tmp_idx_old123", "tmp_pack_dir123", "tmp_pack_link12", "tmp_pack_new123", "tmp_pack_oneDay"]);
    await cleanTemporaryPacks(root, idle);
    await cleanTemporaryPacks(path.join(root, "missing"), idle);
  } finally {
    clock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
