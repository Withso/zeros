import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GitService } from "../git";
import { repositoryFixture } from "./repository-fixture";

const files = (result: unknown) => [...new Set((result as { hunks: { filePath: string }[] }).hunks.map(hunk => hunk.filePath))].sort();

it("answers All Commits and a commit range from Git, as Local does, without turn history", async () => {
  const { root, scope, git } = await repositoryFixture(), service = new GitService(scope);
  await writeFile(join(root, "one.txt"), "one\n"); await git("add", "."); await git("commit", "-m", "one");
  const first = await git("rev-parse", "HEAD");
  await writeFile(join(root, "two.txt"), "two\n"); await git("add", "."); await git("commit", "-m", "two");
  const second = await git("rev-parse", "HEAD");
  await writeFile(join(root, "uncommitted.txt"), "not a commit\n"); await git("add", ".");

  const all = await service.handle("git.diff", { history: { kind: "commits" }, base: "main", rawPatch: true, summaryLimit: 1000 });
  expect(files(all)).toEqual(["one.txt", "two.txt"]);
  expect((all as { patch?: string }).patch).toContain("+two");

  const only = await service.handle("git.diff", { history: { kind: "commit-range", from: second, to: second }, summaryLimit: 1000 });
  expect(files(only)).toEqual(["two.txt"]);
  const both = await service.handle("git.diff", { history: { kind: "commit-range", from: first, to: second }, summaryLimit: 1000 });
  expect(files(both)).toEqual(["one.txt", "two.txt"]);
});

it("includes the root commit's files in a range that starts at it", async () => {
  const { scope, git } = await repositoryFixture(), service = new GitService(scope);
  const root = await git("rev-list", "--max-parents=0", "HEAD");
  const result = await service.handle("git.diff", { history: { kind: "commit-range", from: root, to: root }, summaryLimit: 1000 });
  expect(files(result)).toEqual(["readme.txt"]);
});
