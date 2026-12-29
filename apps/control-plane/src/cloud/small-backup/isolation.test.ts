import { readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { captureSmallBackup } from "./capture.js";
import { fixture, git } from "./fixture.test-helper.js";
import { restoreBranches, restoreEdits } from "./restore.js";

function edited() {
  const f = fixture();
  writeFileSync(join(f.main, "file"), "ordinary edit");
  const recover = async (save: Awaited<ReturnType<typeof captureSmallBackup>>, branch = "main") => {
    const target = f.fresh("restored-" + branch);
    await restoreEdits(await restoreBranches(save, f.source.id, target), "recovered/" + branch);
    if (branch === "main") expect(readFileSync(join(target, "file"), "utf8")).toBe("ordinary edit");
    return target;
  };
  return { ...f, recover };
}

it("names a removed linked worktree without losing the main folder", async () => {
  const { second, source, recover } = edited();
  rmSync(second, { recursive: true });
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toContainEqual(expect.objectContaining({ tree: "topic", reason: "missing" }));
  await recover(save);
});

it("accepts a verified sibling in tmp and reads through leftover Git locks", async () => {
  const { main, second, source, recover } = edited();
  writeFileSync(join(second, "file"), "linked edit");
  for (const folder of [main, second]) writeFileSync(join(git(folder, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
  const save = await captureSmallBackup([{ ...source, workspaceRoot: main }]);
  expect(save.omitted).toEqual([]);
  await recover(save);
  expect(readFileSync(join(await recover(save, "topic"), "file"), "utf8")).toBe("linked edit");
});

it("escapes an invalid filename without interpreting it as a different valid path", async () => {
  const { main, source, recover } = edited();
  writeFileSync(Buffer.concat([Buffer.from(main + "/bad-"), Buffer.from([0xff])]), "excluded");
  writeFileSync(join(main, "bad-�"), "kept");
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toContainEqual({ repository: "repo", tree: "main", path: "bad-\\xff", reason: "encoding" });
  expect(readFileSync(join(await recover(save), "bad-�"), "utf8")).toBe("kept");
});

it("keeps the readable repository of a project if another checkout is gone", async () => {
  const { source, recover } = edited();
  const other = fixture();
  rmSync(other.main, { recursive: true });
  const missing = { ...other.source, id: "other" };
  const save = await captureSmallBackup([missing, source]);
  expect(save.omitted.some(o => o.repository === "other")).toBe(true);
  await recover(save);
  await expect(captureSmallBackup([missing])).rejects.toThrow("backup_inconsistent");
});

it("keeps symbolic link text even for an external or missing target, without capturing target bytes", async () => {
  const { main, second, source, root, recover } = edited();
  writeFileSync(join(root, "external"), "never include this content");
  symlinkSync("../external", join(main, ".env"));
  symlinkSync("../main/.env", join(second, ".env"));
  symlinkSync("missing", join(second, "broken"));
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toEqual([]);
  expect(save.repositories[0]?.trees[0]?.edits.find(e => e.path === ".env")?.file?.kind).toBe("link");
  expect([...save.data.values()].some(p => p.bytes.includes("never include this content"))).toBe(false);
  const first = await recover(save);
  const linked = await recover(save, "topic");
  expect(readlinkSync(join(first, ".env"))).toBe("../external");
  expect(readlinkSync(join(linked, ".env"))).toBe("../main/.env");
  expect(readlinkSync(join(linked, "broken"))).toBe("missing");
});
