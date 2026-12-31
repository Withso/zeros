import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { bringBack } from "./bring-back.js";
import { captureSmallBackup } from "./capture.js";
import { fixture, git } from "./fixture.test-helper.js";
import type { SmallBackup } from "./format.js";

const binary = Buffer.from([0, 255, 13, 10, 0, 128]);
function write(root: string, path: string, bytes: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
}

// One workspace with every kind of work. Its branch was never pushed.
async function lost() {
  const f = fixture();
  git(f.main, "switch", "-qc", "work");
  write(f.main, "src/old/gone.ts", "gone");
  write(f.main, "committed", "never pushed");
  git(f.main, "add", ".");
  git(f.main, "commit", "-qm", "unpushed");
  write(f.main, "file", "staged");
  git(f.main, "add", "file");
  write(f.main, "file", "staged, then changed again");
  write(f.main, "with space ü.txt", "a name with spaces");
  write(f.main, "new/deep/image.bin", binary);
  write(f.main, "run.sh", "#!/bin/sh\n");
  chmodSync(join(f.main, "run.sh"), 0o755);
  symlinkSync("file", join(f.main, "link"));
  rmSync(join(f.main, "removed"));
  rmSync(join(f.main, "src/old/gone.ts"));
  write(f.main, ".env", "SECRET=main");
  write(f.main, ".context/note.md", "a note");
  write(f.second, "file", "second");
  git(f.second, "commit", "-qam", "second branch");
  write(f.second, "file", "second, staged");
  git(f.second, "add", "file");
  write(f.second, "file", "second, not staged");
  write(f.second, "second new", binary);
  rmSync(join(f.second, "removed"));
  write(f.second, ".env", "SECRET=second");
  return { ...f, save: await captureSmallBackup([f.source]) };
}
const plan = (root: string, inPlace = true) => ({ sources: [{ id: "repo", root, branch: "work" }], inPlace });
const status = (root: string) => git(root, "status", "--porcelain", "--untracked-files=all");
const refs = (root: string) => git(root, "for-each-ref", "--format=%(refname) %(objectname)");
const files = ["file", "committed", "with space ü.txt", "new/deep/image.bin", "run.sh", ".env", ".context/note.md"];
function sameFiles(from: string, to: string) {
  for (const path of files) expect(readFileSync(join(to, path)), path).toEqual(readFileSync(join(from, path)));
  expect(readlinkSync(join(to, "link"))).toBe("file");
  expect(statSync(join(to, "run.sh")).mode & 0o111).toBeTruthy();
  for (const path of ["removed", "src/old/gone.ts"]) expect(existsSync(join(to, path)), path).toBe(false);
}

it("puts every kind of work back on a rebuilt machine, letter by letter", async () => {
  const { main, second, save, fresh } = await lost();
  const root = fresh();
  expect(await bringBack({ latest: save }, plan(root))).toEqual({ placed: 1, beside: 1, failed: 0 });
  expect(git(root, "symbolic-ref", "HEAD")).toBe("refs/heads/work");
  expect(git(root, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "HEAD"));
  expect(status(root)).toBe(status(main));
  expect(git(root, "ls-files", "--stage")).toBe(git(main, "ls-files", "--stage"));
  sameFiles(main, root);
  expect(statSync(join(root, ".env")).mode & 0o777).toBe(0o600);

  // The second worktree isn't built again. Its commits are a branch, its edits a stash and its secrets plain files.
  expect(git(root, "rev-parse", "recovered/topic")).toBe(git(second, "rev-parse", "HEAD"));
  expect(readFileSync(join(root, ".context/recovered/topic/.env"), "utf8")).toBe("SECRET=second");
  expect(git(root, "stash", "list", "--format=%gs")).toBe("recovered/topic");
  expect(git(root, "show", "--name-only", "--format=", "stash@{0}^3")).not.toContain(".env");
  const other = join(dirname(root), "opened");
  git(root, "worktree", "add", "-q", other, "recovered/topic");
  git(other, "stash", "apply", "-q", "--index");
  expect(status(other)).toBe(status(second));
  expect(git(other, "ls-files", "--stage")).toBe(git(second, "ls-files", "--stage"));
  for (const path of ["file", "second new"]) expect(readFileSync(join(other, path))).toEqual(readFileSync(join(second, path)));
});

it("creates nothing twice and still says what lies beside when it runs again", async () => {
  const { save, fresh } = await lost();
  const root = fresh();
  await bringBack({ latest: save }, plan(root));
  const before = [refs(root), status(root), git(root, "stash", "list", "--format=%H")];
  expect(await bringBack({ latest: save }, plan(root))).toEqual({ placed: 0, beside: 1, failed: 0 });
  expect([refs(root), status(root), git(root, "stash", "list", "--format=%H")]).toEqual(before);
  expect(existsSync(join(root, ".context/recovered/topic-2"))).toBe(false);
});

it("leaves everything alone when the old recovery brought the same state", async () => {
  const f = fixture();
  write(f.main, "file", "changed");
  write(f.main, ".env", "one");
  git(f.main, "worktree", "remove", "--force", f.second);
  git(f.main, "branch", "-q", "-D", "topic");
  const save = await captureSmallBackup([f.source]);
  const root = f.fresh();
  write(root, "file", "changed");
  write(root, ".env", "one");
  const before = refs(root);
  expect(await bringBack({ latest: save }, { sources: [{ id: "repo", root, branch: "main" }], inPlace: true }))
    .toEqual({ placed: 0, beside: 0, failed: 0 });
  expect(refs(root)).toBe(before);
});

it.each(["a newer branch on GitHub", "another branch's history", "an edit", "an untracked file", "an ignored file in the way", "a save older than the last stop"])(
  "never writes over %s", async kind => {
  const f = await lost();
  const { root: base, main, fresh } = f;
  if (kind === "an ignored file in the way") {
    write(main, ".gitignore", ".env\n.context/\n");
    write(main, "build.log", "saved");
    f.save = await captureSmallBackup([f.source]);
  }
  const root = fresh();
  if (kind === "a newer branch on GitHub") {
    git(main, "push", "-q", join(base, "remote"), "work");
    git(root, "fetch", "-q", "origin", "work:refs/remotes/origin/work");
    git(root, "switch", "-qc", "work", "refs/remotes/origin/work");
    git(root, "commit", "-q", "--allow-empty", "-m", "newer");
  } else if (kind === "another branch's history") {
    git(root, "switch", "-qc", "work");
    git(root, "commit", "-q", "--allow-empty", "-m", "other");
  } else if (kind === "an edit") write(root, "file", "existing");
  else if (kind === "an untracked file") write(root, "mine", "existing");
  else if (kind === "an ignored file in the way") {
    appendFileSync(join(root, ".git/info/exclude"), "build.log\n");
    write(root, "build.log", "existing");
  }
  write(root, ".env", "SECRET=existing");
  const before = { status: status(root), head: git(root, "rev-parse", "HEAD"), branch: git(root, "symbolic-ref", "HEAD"),
    refs: refs(root).split("\n"), file: readFileSync(join(root, "file"), "utf8") };
  const result = await bringBack({ latest: f.save }, plan(root, kind !== "a save older than the last stop"));
  expect(result).toEqual({ placed: 0, beside: 2, failed: 0 });
  expect({ status: status(root), head: git(root, "rev-parse", "HEAD"), branch: git(root, "symbolic-ref", "HEAD"), file: readFileSync(join(root, "file"), "utf8") })
    .toEqual({ status: before.status, head: before.head, branch: before.branch, file: before.file });
  expect(refs(root).split("\n")).toEqual(expect.arrayContaining(before.refs));
  expect(readFileSync(join(root, ".env"), "utf8")).toBe("SECRET=existing");
  if (existsSync(join(root, "build.log"))) expect(readFileSync(join(root, "build.log"), "utf8")).toBe("existing");
  expect(readFileSync(join(root, ".context/recovered/work/.env"), "utf8")).toBe("SECRET=main");

  // Nothing of the save is missing either. Opening it beside gives the same tree.
  const other = join(base, "opened");
  git(root, "worktree", "add", "-q", other, "recovered/work");
  const stash = git(root, "stash", "list", "--format=%gd %gs").split("\n").find(line => line.endsWith(" recovered/work"))!.split(" ")[0]!;
  git(other, "stash", "apply", "-q", "--index", stash);
  expect(git(other, "ls-files", "--stage")).toBe(git(main, "ls-files", "--stage"));
  for (const path of files.filter(path => !path.startsWith("."))) expect(readFileSync(join(other, path)), path).toEqual(readFileSync(join(main, path)));
  expect(existsSync(join(other, "removed"))).toBe(false);
});

it("follows the workspace's own branch forward and leaves GitHub's part of it as it was", async () => {
  const { main, save, fresh, root: base } = await lost();
  const root = fresh();
  git(main, "push", "-q", join(base, "remote"), git(main, "rev-parse", "HEAD~1") + ":refs/heads/work");
  git(root, "fetch", "-q", "origin", "work:refs/remotes/origin/work");
  git(root, "branch", "-q", "--no-track", "work", "refs/remotes/origin/work");
  expect(await bringBack({ latest: save }, plan(root))).toEqual({ placed: 1, beside: 1, failed: 0 });
  expect(git(root, "rev-parse", "work")).toBe(git(main, "rev-parse", "HEAD"));
  sameFiles(main, root);
});

it("keeps the workspace's branch when the main folder was on another one", async () => {
  const { main, save, fresh } = await lost();
  const root = fresh();
  const result = await bringBack({ latest: save }, { sources: [{ id: "repo", root, branch: "topic" }], inPlace: true });
  expect(result).toEqual({ placed: 0, beside: 2, failed: 0 });
  expect(git(root, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(status(root)).toBe("");
  expect(git(root, "rev-parse", "recovered/work")).toBe(git(main, "rev-parse", "HEAD"));
});

it("keeps saved secrets out of Git where the repository doesn't ignore .context", async () => {
  const f = fixture();
  write(f.main, ".gitignore", "");
  git(f.main, "commit", "-qam", "ignores nothing");
  git(f.main, "push", "-q", join(f.root, "remote"), "main");
  write(f.second, ".env", "SECRET=second");
  const save = await captureSmallBackup([{ ...f.source, bases: [git(f.main, "rev-parse", "HEAD")] }]);
  const root = f.fresh();
  expect(await bringBack({ latest: save }, { sources: [{ id: "repo", root, branch: "main" }], inPlace: true })).toEqual({ placed: 0, beside: 1, failed: 0 });
  expect(readFileSync(join(root, ".context/recovered/topic/.env"), "utf8")).toBe("SECRET=second");
  expect(status(root)).toBe("");
  expect(git(root, "stash", "list")).toBe("");
});

it("brings the other repositories and the project folder back when one repository can't be", async () => {
  const { root: base, save, main, fresh, source } = await lost();
  const project = join(base, "project");
  mkdirSync(project);
  const root = fresh("project/app");
  write(base, ".env", "SECRET=project");
  write(base, ".context/plan.md", "plan");
  write(project, ".context/plan.md", "existing plan");
  const whole = await captureSmallBackup([source], { projectRoot: base });
  const both: SmallBackup = { ...whole, repositories: [{ ...save.repositories[0]!, id: "gone" }, ...whole.repositories] };
  const result = await bringBack({ latest: both }, { inPlace: true, projectRoot: project, sources: [
    { id: "gone", root: join(project, "missing"), branch: "work" }, { id: "repo", root, branch: "work" }] });
  expect(result).toEqual({ placed: 1, beside: 2, failed: 1 });
  sameFiles(main, root);
  expect(readFileSync(join(project, ".env"), "utf8")).toBe("SECRET=project");
  expect(readFileSync(join(project, ".context/plan.md"), "utf8")).toBe("existing plan");
  expect(readFileSync(join(project, ".context/recovered/project/.context/plan.md"), "utf8")).toBe("plan");
});

it("keeps both sides of a conflict and the first tip of a paused rebase", async () => {
  const f = fixture();
  for (const [root, value] of [[f.main, "left"], [f.second, "right"]] as const) {
    writeFileSync(join(root, "file"), value);
    git(root, "commit", "-qam", value);
  }
  // During a rebase the folder is detached and its branch still names the first tip.
  const tip = git(f.second, "rev-parse", "HEAD");
  expect(() => git(f.second, "rebase", "main")).toThrow();
  const save = await captureSmallBackup([f.source]);
  const root = f.fresh();
  expect(await bringBack({ latest: save }, { sources: [{ id: "repo", root, branch: "main" }], inPlace: true })).toEqual({ placed: 1, beside: 2, failed: 0 });
  expect(git(root, "rev-parse", "recovered/topic")).toBe(tip);
  const name = "recovered/detached-" + git(f.second, "rev-parse", "HEAD").slice(0, 12);
  expect(git(root, "rev-parse", name + "-original")).toBe(tip);
  expect(git(root, "show", "stash@{0}:file")).toBe(readFileSync(join(f.second, "file"), "utf8").trimEnd());
});

it("lays what only the older save still holds beside the newest one", async () => {
  const f = fixture();
  write(f.main, "notes", "small enough");
  const older = await captureSmallBackup([f.source]);
  write(f.main, "notes", Buffer.alloc(5_000_001));
  write(f.main, "file", "newest");
  const latest = await captureSmallBackup([f.source]);
  const root = f.fresh();
  expect(await bringBack({ latest, older }, { sources: [{ id: "repo", root, branch: "main" }], inPlace: true })).toEqual({ placed: 1, beside: 1, failed: 0 });
  expect(readFileSync(join(root, "file"), "utf8")).toBe("newest");
  expect(existsSync(join(root, "notes"))).toBe(false);
  expect(git(root, "stash", "list", "--format=%gs")).toBe("recovered/older-main");
  expect(git(root, "show", "stash@{0}^3:notes")).toBe("small enough");
});

it("brings the person's own stashes back once, in their order", async () => {
  const f = fixture();
  for (const value of ["one", "two"]) {
    writeFileSync(join(f.main, "file"), value);
    git(f.main, "stash", "push", "-qm", value);
  }
  const save = await captureSmallBackup([f.source]);
  const root = f.fresh();
  for (let i = 0; i < 2; i++) await bringBack({ latest: save }, { sources: [{ id: "repo", root, branch: "main" }], inPlace: true });
  expect(git(root, "stash", "list", "--format=%H")).toBe(git(f.main, "stash", "list", "--format=%H"));
});

it("never follows a link out of the checkout", async () => {
  const { save, fresh, root: base } = await lost();
  const root = fresh(), outside = join(base, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(root, ".context"));
  const result = await bringBack({ latest: save }, plan(root));
  expect(result.failed).toBeGreaterThan(0);
  expect(lstatSync(join(root, ".context")).isSymbolicLink()).toBe(true);
  expect(existsSync(join(outside, "recovered")) || existsSync(join(outside, "note.md"))).toBe(false);
});

it("finishes what an interrupted run began, without losing or doubling anything", async () => {
  const { main, save, fresh } = await lost();
  const root = fresh();
  // The machine stopped after the branch and half of the files.
  await bringBack({ latest: { ...save, repositories: [{ ...save.repositories[0]!, trees: [], branches: [], stashes: [] }] } }, plan(root));
  git(root, "switch", "-qc", "work", git(main, "rev-parse", "HEAD"));
  write(root, "file", readFileSync(join(main, "file")));
  expect(await bringBack({ latest: save }, plan(root))).toEqual({ placed: 0, beside: 2, failed: 0 });
  expect(readFileSync(join(root, "file"))).toEqual(readFileSync(join(main, "file")));
  expect(git(root, "stash", "list", "--format=%gs").split("\n").sort()).toEqual(["recovered/topic", "recovered/work"]);
  const stash = git(root, "stash", "list", "--format=%H %gs").split("\n").find(line => line.endsWith(" recovered/work"))!.split(" ")[0]!;
  expect(git(root, "show", stash + "^3:with space ü.txt")).toBe("a name with spaces");
});

it("lets a file take the place of a folder and the other way round", async () => {
  const f = fixture();
  write(f.main, "folder/inside", "a");
  write(f.main, "plain", "b");
  git(f.main, "add", ".");
  git(f.main, "commit", "-qm", "both");
  const base = git(f.main, "rev-parse", "HEAD");
  git(f.main, "push", "-q", join(f.root, "remote"), "main");
  rmSync(join(f.main, "folder"), { recursive: true });
  rmSync(join(f.main, "plain"));
  write(f.main, "folder", "now a file");
  write(f.main, "plain/inside", "now a folder");
  const save = await captureSmallBackup([{ ...f.source, bases: [base] }]);
  expect(save.omitted).toEqual([]);
  const main = { sources: [{ id: "repo", root: "", branch: "main" }], inPlace: true };
  const root = f.fresh(), blocked = f.fresh("blocked");
  appendFileSync(join(blocked, ".git/info/exclude"), "*.log\n");
  write(blocked, "folder/mine.log", "existing");
  expect(await bringBack({ latest: save }, { ...main, sources: [{ ...main.sources[0]!, root: blocked }] })).toEqual({ placed: 0, beside: 1, failed: 0 });
  expect(readFileSync(join(blocked, "folder/mine.log"), "utf8")).toBe("existing");
  expect(status(blocked)).toBe("");
  expect(await bringBack({ latest: save }, { ...main, sources: [{ ...main.sources[0]!, root }] })).toEqual({ placed: 1, beside: 0, failed: 0 });
  expect(readFileSync(join(root, "folder"), "utf8")).toBe("now a file");
  expect(readFileSync(join(root, "plain/inside"), "utf8")).toBe("now a folder");
  expect(status(root)).toBe(status(f.main));
});

it("brings hundreds of commits back in a few seconds", async () => {
  const f = fixture();
  git(f.main, "worktree", "remove", "--force", f.second);
  const stream = Array.from({ length: 500 }, (_, i) =>
    `commit refs/heads/work\ncommitter Fixture <test@example.invalid> ${1_700_000_000 + i} +0000\ndata 1\nx\n${i ? "" : `from ${f.base}\n`}M 100644 inline many/${i}\ndata ${String(i).length}\n${i}\n`).join("");
  writeFileSync(join(f.root, "stream"), stream);
  execFileSync("bash", ["-c", "git fast-import --quiet < ../stream && git switch -q work"], { cwd: f.main });
  const save = await captureSmallBackup([f.source]);
  const root = f.fresh(), started = performance.now();
  expect(await bringBack({ latest: save }, plan(root))).toMatchObject({ placed: 1, failed: 0 });
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(git(root, "rev-parse", "HEAD")).toBe(git(f.main, "rev-parse", "HEAD"));
  expect(status(root)).toBe("");
});

it("keeps an earlier recovered secret when another one follows it", async () => {
  const f = fixture(), root = f.fresh(), place = { sources: [{ id: "repo", root, branch: "main" }], inPlace: true };
  for (const value of ["one", "two", "two"]) {
    write(f.second, ".env", value);
    await bringBack({ latest: await captureSmallBackup([f.source]) }, place);
  }
  expect(readFileSync(join(root, ".context/recovered/topic/.env"), "utf8")).toBe("one");
  expect(readFileSync(join(root, ".context/recovered/topic-2/.env"), "utf8")).toBe("two");
  expect(existsSync(join(root, ".context/recovered/topic-3"))).toBe(false);
});

it("tells branches that were already recovered from ones GitHub has, and never moves one", async () => {
  const f = fixture();
  git(f.main, "worktree", "remove", "--force", f.second);
  git(f.main, "switch", "-qc", "extra/one");
  git(f.main, "commit", "-q", "--allow-empty", "-m", "never pushed");
  git(f.main, "switch", "-q", "main");
  const save = await captureSmallBackup([f.source]), root = f.fresh(), place = { sources: [{ id: "repo", root, branch: "main" }], inPlace: true };
  const mine = git(root, "commit-tree", "-m", "mine", "HEAD^{tree}");
  git(root, "branch", "recovered/extra-one", mine);
  for (let i = 0; i < 2; i++) expect(await bringBack({ latest: save }, place)).toEqual({ placed: 0, beside: 1, failed: 0 });
  expect(git(root, "rev-parse", "recovered/extra-one")).toBe(mine);
  expect(git(root, "rev-parse", "recovered/extra-one-2")).toBe(git(f.main, "rev-parse", "extra/one"));
  expect(git(root, "branch", "--list", "recovered/*").split("\n")).toHaveLength(2);
});

it("lays content beside when its own commits were too big to save", async () => {
  const f = fixture();
  git(f.main, "switch", "-qc", "work");
  write(f.main, "big", Buffer.alloc(5_000_001));
  write(f.main, "small", "committed beside it");
  git(f.main, "add", ".");
  git(f.main, "commit", "-qm", "too big");
  const save = await captureSmallBackup([f.source]), root = f.fresh();
  expect(save.omitted).toContainEqual({ repository: "repo", tree: "work", path: "", reason: "history" });
  expect(await bringBack({ latest: save }, plan(root))).toEqual({ placed: 0, beside: 1, failed: 0 });
  expect(git(root, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(root, "show", "stash@{0}:small")).toBe("committed beside it");
});

it("never uses the repository of a folder above a missing checkout", async () => {
  const { save, fresh } = await lost();
  const above = fresh(), before = refs(above);
  mkdirSync(join(above, "missing"));
  expect(await bringBack({ latest: save }, plan(join(above, "missing")))).toEqual({ placed: 0, beside: 0, failed: 1 });
  expect(refs(above)).toBe(before);
  expect(status(above)).toBe("");
  expect(existsSync(join(above, "missing/.git"))).toBe(false);
});

it("brings a submodule's work back beside it, though its Git folder lies elsewhere", async () => {
  const { main, save, fresh, root: base } = await lost();
  const parent = fresh(), root = join(parent, "lib");
  mkdirSync(join(parent, ".git/modules"));
  git(parent, "clone", "-q", "--no-local", "--separate-git-dir=" + join(parent, ".git/modules/lib"), join(base, "remote"), root);
  git(root, "switch", "-q", "--detach");
  const before = refs(parent);
  expect(await bringBack({ latest: save }, { sources: [{ id: "repo", root, branch: "" }], inPlace: true })).toEqual({ placed: 0, beside: 2, failed: 0 });
  expect(git(root, "rev-parse", "recovered/work")).toBe(git(main, "rev-parse", "HEAD"));
  expect(git(root, "stash", "list").split("\n")).toHaveLength(2);
  expect(refs(parent)).toBe(before);
  expect(status(root)).toBe("");
});

it("asks for setup like a new workspace and keeps a copy of a secret that setup may write over", async () => {
  const { main, save, fresh, root: base } = await lost();
  const created = fresh(), pushed = fresh("pushed");
  git(main, "push", "-q", join(base, "remote"), "work");
  git(pushed, "fetch", "-q", "origin", "work:refs/remotes/origin/work");
  git(pushed, "branch", "-q", "--no-track", "work", "refs/remotes/origin/work");
  for (const root of [created, pushed]) {
    expect(await bringBack({ latest: save }, plan(root))).toEqual({ placed: 1, beside: 1, failed: 0 });
    sameFiles(main, root);
    const waits = root === created;
    expect(existsSync(join(root, ".git/zeros-setup-required"))).toBe(waits);
    expect(existsSync(join(root, ".context/recovered/work/.env"))).toBe(waits);
    expect(existsSync(join(root, ".context/recovered/work/.context"))).toBe(false);
  }
  writeFileSync(join(created, ".env"), "SECRET=example");
  expect(readFileSync(join(created, ".context/recovered/work/.env"), "utf8")).toBe("SECRET=main");
});
