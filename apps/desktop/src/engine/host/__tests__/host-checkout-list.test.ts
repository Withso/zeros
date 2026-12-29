import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as gitExec from "../../git/git-exec";
import { windowsTimeout } from "./profile-fixtures";
import { git, peopleOnOneHost } from "./people-fixtures";

type Page = { paths: string[]; truncated: boolean };

it("reads tracked names once across pages, checks each person's access and sees new files", async () => {
  const host = await peopleOnOneHost(["ann", "ben"], clean => onTestFinished(async () => { await clean(); }));
  const id = await host.workspace("ann"), root = host.checkout(id);
  await host.share("ann", id, "shared", ["ben"]);
  const count = 452;
  mkdirSync(join(root, "src"));
  for (let i = 0; i < count - 1; i++) writeFileSync(join(root, "src", "file-" + i + ".ts"), "file");
  git(root, "add", "src");
  const reads = vi.spyOn(gitExec, "runGitRead");
  onTestFinished(() => { reads.mockRestore(); });
  const scans = () => reads.mock.calls.filter(([cwd, args]) => cwd === root && args.join(" ") === "ls-files --stage -z --").length;
  const page = (offset: number) => host.must<Page>(host.read("ann", "checkout.list", id, { offset, limit: 200 }));
  const first = await page(0);
  expect(first.truncated).toBe(true);
  const second = await host.must<Page>(host.read("ben", "checkout.list", id, { offset: 200 }));
  await host.share("ann", id, "private");
  expect((await host.read("ben", "checkout.list", id, { offset: 400 })).ok).toBe(false);
  const end = await page(400);
  expect(end.truncated).toBe(false);
  expect([...first.paths, ...second.paths, ...end.paths]).toEqual(git(root, "ls-files").split("\n"));
  expect(scans()).toBe(1);

  writeFileSync(join(root, "added.md"), "new");
  git(root, "add", "added.md");
  expect((await page(0)).paths).toContain("added.md");
  expect(scans()).toBe(2);
  git(root, "rm", "-q", "-f", "added.md");
  expect((await page(0)).paths).not.toContain("added.md");
  expect(scans()).toBe(3);
}, windowsTimeout(60_000));
