import * as path from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const opened = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async original => {
  const real = await original<typeof import("node:fs")>();
  const openSync = ((file: string, ...rest: [number]) => {
    if (/[\\/]logs[\\/]/.test(String(file))) opened.push(String(file));
    return real.openSync(file, ...rest);
  }) as typeof real.openSync;
  return { ...real, openSync, default: { ...real, openSync } };
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

describe("what a request costs in a repository with long logs", () => {
  itDirectHost("reads none of them for files, status, tags or stashes, and only what changed for a second list of branches", async () => {
    const w = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean));
    const his = await w.workspace("arun"), hers = await w.workspace("priya"), at = w.checkout(his), own = git(at, "branch", "--show-current");
    git(at, "switch", "-q", "-c", "his-one");
    git(at, "switch", "-q", own);
    opened.length = 0;
    const read = (op: string, params: object = {}) => w.must(w.read("arun", op, his, params));
    for (const [op, params] of [["checkout.read", { path: "README.md" }], ["checkout.list", {}], ["git.status", {}], ["git.hasChanges", {}], ["git.changeCounts", {}], ["git.log", {}], ["git.diff", {}],
      ["git.tagList", {}], ["git.stashList", {}], ["git.remoteBranches", {}]] as const) await read(op, params);
    await w.must(w.operate("arun", "workspace.create", null, {}));
    expect(opened).toEqual([]);

    await read("git.branches");
    expect(opened.length).toBeGreaterThan(0);
    opened.length = 0;
    await read("git.branches");
    await read("git.listAllBranches");
    expect(opened).toEqual([]);
    const theirs = w.checkout(hers), first = git(theirs, "branch", "--show-current");
    git(theirs, "switch", "-q", "-c", "hers");
    git(theirs, "switch", "-q", first);
    expect(JSON.stringify(await read("git.branches"))).not.toContain("hers");
    expect(opened.map(file => path.relative(path.join(w.repo, ".git"), file)).sort()).toEqual([
      // Her checkout's log changed, and names two branches nobody asked about before.
      path.join("logs/refs/heads", "hers"), path.join("logs/refs/heads", first), path.join("worktrees", path.basename(theirs), "logs/HEAD"),
    ].sort());
  }, 60_000);
});
