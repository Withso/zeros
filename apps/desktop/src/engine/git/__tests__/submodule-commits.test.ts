import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { submodulesWithOwnCommits } from "../submodule-commits";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", "-c", "advice.detachedHead=false", ...args],
  { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let count = 0, root: string;
const url = (name: string) => pathToFileURL(path.join(root, name)).href;
const commit = (cwd: string) => git(cwd, "commit", "-q", "--allow-empty", "-m", `made there ${++count}`);

function library(name: string, inner?: string) {
  const directory = path.join(root, name);
  mkdirSync(directory);
  git(directory, "init", "-q");
  git(directory, "config", "uploadpack.allowAnySHA1InWant", "true");
  if (inner) git(directory, "submodule", "--quiet", "add", url(inner), "deep");
  for (const line of ["1", "2", "3"]) {
    writeFileSync(path.join(directory, "file"), line + "\n");
    git(directory, "add", ".");
    git(directory, "commit", "-q", "-m", `${name} ${line}`);
  }
  // A commit that only a tag names.
  git(directory, "switch", "-q", "-c", "gone", "HEAD~1");
  commit(directory);
  git(directory, "tag", "kept");
  git(directory, "switch", "-q", "main");
  git(directory, "branch", "-qD", "gone");
}
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-submodule-commits-")));
  library("inner");
  library("library", "inner");
});
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

/** A checkout whose first commit records `recorded` for its submodule, which is then fetched. */
function checkout(recorded: string, fetch: string[] = [], name = "sub") {
  const top = path.join(root, `top-${++count}`), work = path.join(root, `work-${count}`);
  mkdirSync(top);
  git(top, "init", "-q");
  git(top, "submodule", "--quiet", "add", "--name", name, url("library"), "sub");
  git(path.join(top, "sub"), "checkout", "-q", recorded);
  git(top, "add", ".");
  git(top, "commit", "-q", "-m", "base");
  git(top, "switch", "-q", "-c", "without");
  git(top, "rm", "-qrf", "sub", ".gitmodules");
  git(top, "commit", "-q", "-m", "without it");
  git(top, "switch", "-q", "main");
  git(root, "clone", "-q", pathToFileURL(top).href, work);
  git(work, "submodule", "--quiet", "update", "--init", "--recursive", ...fetch);
  return { work, sub: path.join(work, "sub"), start: git(work, "rev-parse", "HEAD") };
}
type Checkout = ReturnType<typeof checkout>;

const nothing: string[] = [], older = "main~1";
it.each<[string, string[], () => Checkout, ((at: Checkout) => void)?]>([
  ["fetched, an older commit of a branch", nothing, () => checkout(older)],
  ["fetched with --depth=1, not the newest commit, nested too", nothing, () => checkout(older, ["--depth=1"])],
  ["fetched, a commit that only a tag names", nothing, () => checkout("kept")],
  ["another commit from the remote", nothing, () => checkout(older), ({ sub }) => { git(sub, "checkout", "-q", "origin/main"); }],
  ["a commit made there and dropped again", nothing, () => checkout(older), ({ sub }) => { commit(sub); git(sub, "reset", "-q", "--hard", "HEAD~1"); }],
  ["a commit made there and pushed", nothing, () => checkout(older), ({ sub }) => { git(sub, "switch", "-q", "-c", `pushed-${++count}`); commit(sub); git(sub, "push", "-q", "origin", "HEAD"); }],
  ["a commit made there", ["sub"], () => checkout(older), ({ sub }) => { commit(sub); }],
  ["a commit made there that the workspace's own commit names", ["sub"], () => checkout(older), ({ work, sub }) => { commit(sub); git(work, "add", "sub"); git(work, "commit", "-q", "-m", "names it"); }],
  ["a commit made there after --depth=1", ["sub"], () => checkout(older, ["--depth=1"]), ({ sub }) => { commit(sub); }],
  ["a commit on a branch there, then left again", ["sub"], () => checkout(older), ({ sub }) => { git(sub, "switch", "-q", "-c", "left"); commit(sub); git(sub, "checkout", "-q", older); }],
  ["a stash there", ["sub"], () => checkout(older), ({ sub }) => { appendFileSync(path.join(sub, "file"), "x\n"); git(sub, "stash", "-q"); }],
  ["a commit made there, with a tag", ["sub"], () => checkout(older), ({ sub }) => { commit(sub); git(sub, "tag", "v1"); }],
  ["a commit in a submodule of the submodule", ["sub/deep"], () => checkout(older), ({ sub }) => { commit(path.join(sub, "deep")); }],
  ["a submodule whose name has a slash", ["sub"], () => checkout(older, [], "libs/one"), ({ sub }) => { commit(sub); }],
  ["the same after switching to a branch without the submodule", ["sub"], () => checkout(older), ({ work, sub }) => { commit(sub); git(work, "switch", "-q", "without"); rmSync(sub, { recursive: true, force: true }); }],
  ["a clone that was interrupted", nothing, () => checkout(older), ({ work, sub }) => {
    rmSync(path.join(work, ".git", "modules", "sub"), { recursive: true });
    rmSync(path.join(sub, ".git"));
    git(work, "init", "-q", "--bare", ".git/modules/sub");
  }],
  ["a commit made there, in a linked worktree", ["sub"], () => {
    const { work, start } = checkout(older), linked = path.join(root, `linked-${++count}`);
    git(work, "worktree", "add", "-q", linked, "-b", "linked");
    git(linked, "submodule", "--quiet", "update", "--init");
    return { work: linked, sub: path.join(linked, "sub"), start };
  }, ({ sub }) => { commit(sub); }],
  ["Git data that can't be read", ["sub"], () => checkout(older), ({ work }) => { writeFileSync(path.join(work, ".git", "modules", "sub", "config"), "[broken\n"); }],
])("finds commits that exist only in a submodule: %s", async (_name, expected, make, change) => {
  const at = make();
  change?.(at);
  expect(await submodulesWithOwnCommits(at.work, async () => at.start)).toEqual(expected);
});

it("finds none in a repository without submodules", async () => {
  expect(await submodulesWithOwnCommits(path.join(root, "inner"), async () => { throw new Error("Nobody needs it here."); })).toEqual([]);
});
