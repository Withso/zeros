import { fstatSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { captureSmallBackup } from "./capture.js";
import { fixture } from "./fixture.test-helper.js";
import { restoreBranches, restoreEdits, restoreProjectFiles } from "./restore.js";

// Put a second writer at an exact boundary, without scheduling or sleeping.
const hooks = vi.hoisted(() => ({} as { written?: () => void; writing?: (fd: number) => void; inspected?: () => void; removed?: () => void }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs,
    writeFileSync(...args: Parameters<typeof fs.writeFileSync>) {
      if (typeof args[0] === "number") hooks.writing?.(args[0]);
      fs.writeFileSync(...args);
      hooks.written?.();
    },
    lstatSync(...args: Parameters<typeof fs.lstatSync>) {
      const result = fs.lstatSync(...args);
      if (String(args[0]).endsWith("/file")) hooks.inspected?.();
      return result;
    },
    unlinkSync(path: string) { fs.unlinkSync(path); hooks.removed?.(); },
  };
});
afterEach(() => { delete hooks.inspected; delete hooks.written; delete hooks.writing; delete hooks.removed; });

async function prepared() {
  const f = fixture();
  writeFileSync(join(f.main, "file"), "restored");
  const target = f.fresh();
  const branches = await restoreBranches(await captureSmallBackup([f.source]), f.source.id, target);
  const other = join(f.root, "other");
  writeFileSync(other, "second writer", { mode: 0o600 });
  return { target: join(target, "file"), other, restore: () => restoreEdits(branches, "recovered/main") };
}

it.each(["inspected", "removed", "written"] as const)("leaves a concurrent writer's file and mode alone after the original is %s", async when => {
  const f = await prepared();
  hooks[when] = () => { delete hooks[when]; renameSync(f.other, f.target); };
  await expect(f.restore()).rejects.toThrow();
  expect(readFileSync(f.target, "utf8")).toBe("second writer");
  expect(statSync(f.target).mode & 0o777).toBe(0o600);
});

it("closes the exclusive file even when writing fails", async () => {
  const f = await prepared();
  let file: number | undefined;
  hooks.writing = fd => { file = fd; throw new Error("write failed"); };
  await expect(f.restore()).rejects.toThrow();
  expect(file).toBeDefined();
  expect(() => fstatSync(file!)).toThrow(/EBADF/);
});

it("restores the executable mode and gives checkout and project private files exactly 0600", async () => {
  const f = fixture();
  for (const root of [f.root, f.main]) writeFileSync(join(root, ".env"), "private", { mode: 0o755 });
  writeFileSync(join(f.main, "tool"), "run", { mode: 0o755 });
  const save = await captureSmallBackup([f.source], { projectRoot: f.root });
  const target = f.fresh(), project = f.fresh("project");
  await restoreEdits(await restoreBranches(save, f.source.id, target), "recovered/main");
  await restoreProjectFiles(save, project);
  for (const root of [project, target]) expect(statSync(join(root, ".env")).mode & 0o777).toBe(0o600);
  expect(statSync(join(target, "tool")).mode & 0o777).toBe(0o755);
});
