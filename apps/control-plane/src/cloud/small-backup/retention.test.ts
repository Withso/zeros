import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { captureSmallBackup } from "./capture.js";
import { fixture } from "./fixture.test-helper.js";
import type { SmallBackup } from "./format.js";
import { restoreBranches, restoreEdits, restoreProjectFiles } from "./restore.js";
import { remember, olderParts } from "./retention.js";

const large = Buffer.alloc(5_100_000);

it("keeps a verified linked tree through a timeout even when every save skips a large file", async () => {
  const { source, main, second, fresh } = fixture();
  writeFileSync(join(main, "large"), large);
  writeFileSync(join(second, "file"), "Monday");
  const monday = await captureSmallBackup([source]);
  monday.madeAt = Date.UTC(2026, 11, 3);
  const tuesday: SmallBackup = {
    ...monday, madeAt: Date.UTC(2026, 11, 4),
    repositories: monday.repositories.map(r => ({ ...r, trees: r.trees.filter(t => t.name !== "topic") })),
    omitted: [...monday.omitted, { repository: source.id, tree: "topic", path: "", reason: "timeout" }],
  };
  const pair = remember(remember(undefined, monday, 1), tuesday, 2);
  expect(pair.older === monday).toBe(true);
  const target = fresh();
  const restored = await restoreBranches(tuesday, source.id, target, pair.older);
  expect(restored.olderMadeAt).toBe(Date.UTC(2026, 11, 3));
  await restoreEdits(restored, "recovered/older-topic");
  expect(readFileSync(join(target, "file"), "utf8")).toBe("Monday");
  expect(remember(pair, await captureSmallBackup([source]), 3).older).toBeUndefined();
});

it("retains the last 4.9 MB copy across repeated 5.1 MB writes, even with another omission", async () => {
  const { main, source, fresh } = fixture();
  writeFileSync(join(main, "large"), large);
  const small = Buffer.alloc(4_900_000, 42);
  writeFileSync(join(main, "growing"), small);
  const prior = await captureSmallBackup([source]);
  writeFileSync(join(main, "growing"), large);
  const next = await captureSmallBackup([source]);
  const pair = remember(remember(remember(undefined, prior, 1), next, 2), await captureSmallBackup([source]), 3);
  expect(pair.older === prior).toBe(true);
  const target = fresh();
  await restoreEdits(await restoreBranches(pair.latest, source.id, target, pair.older), "recovered/older-main");
  expect(readFileSync(join(target, "growing")).equals(small)).toBe(true);
});

it("counts distinct gaps across two partial saves and prefers the newer on a tie", async () => {
  const { main, source } = fixture();
  async function save(...skips: string[]) {
    for (const name of ["a", "b", "c"]) writeFileSync(join(main, name), skips.includes(name) ? large : "small");
    return captureSmallBackup([source]);
  }
  const first = await save("c"), second = await save("a", "b");
  const pair = remember(remember(undefined, first, 1), second, 2);
  const third = await save("a", "b", "c");
  third.omitted.push({ ...third.omitted.find(o => o.path === "c")!, reason: "unreadable" });
  expect(remember(pair, third, 3).older === first).toBe(true);
  const tie = remember(pair, await save("a", "c"), 3);
  expect(tie.older === second).toBe(true);
  expect(olderParts(tie.latest, second, source.id)?.trees[0]?.edits.map(e => e.path)).toEqual(["c"]);
});

it("never revives a removed tree or counts Drive, even when another gap needs the prior save", async () => {
  const { main, second, source } = fixture();
  writeFileSync(join(second, "file"), "removed");
  writeFileSync(join(main, "note"), "kept");
  const prior = await captureSmallBackup([source]);
  rmSync(second, { recursive: true });
  const gone = await captureSmallBackup([source]);
  gone.omitted.push({ repository: source.id, tree: "main", path: "note", reason: "drive" });
  expect(remember(remember(undefined, prior, 1), gone, 2).older).toBeUndefined();
  writeFileSync(join(main, "note"), large);
  const partial = await captureSmallBackup([source]);
  expect(olderParts(partial, prior, source.id)?.trees.map(t => t.name)).toEqual(["main"]);
});

it("can restore an unreadable repository and a project file from the same partial save", async () => {
  const { root, main, source, fresh } = fixture();
  const sibling = { ...source, id: "sibling", root: fresh("sibling") };
  writeFileSync(join(main, "large"), large);
  writeFileSync(join(root, ".env"), "project");
  writeFileSync(join(sibling.root, "note"), "sibling");
  const monday = await captureSmallBackup([source, sibling], { projectRoot: root });
  rmSync(sibling.root, { recursive: true });
  writeFileSync(join(root, ".env"), large);
  const today = await captureSmallBackup([source, sibling], { projectRoot: root });
  const pair = remember(remember(undefined, monday, 1), today, 2);
  expect(pair.older === monday).toBe(true);
  const output = join(root, "older-project");
  mkdirSync(output);
  expect(monday.madeAt).toBeGreaterThan(0);
  expect(await restoreProjectFiles(today, output, pair.older)).toBe(monday.madeAt);
  expect(readFileSync(join(output, ".env"), "utf8")).toBe("project");
  const target = fresh();
  await restoreEdits(await restoreBranches(today, sibling.id, target, pair.older), "recovered/older-main");
  expect(readFileSync(join(target, "note"), "utf8")).toBe("sibling");
});

it("keeps a tree whose history was flattened when the next scan misses the whole tree", async () => {
  const { main, source } = fixture();
  writeFileSync(join(main, "note"), "saved");
  const prior = await captureSmallBackup([source]);
  prior.omitted.push({ repository: source.id, tree: "main", path: "", reason: "history" });
  const today = await captureSmallBackup([source]);
  today.repositories[0]!.trees = today.repositories[0]!.trees.filter(t => t.name !== "main");
  today.omitted.push({ repository: source.id, tree: "main", path: "", reason: "timeout" });
  expect(remember(remember(undefined, prior, 1), today, 2).older === prior).toBe(true);
});
