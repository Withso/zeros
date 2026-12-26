import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git, peopleOnOneHost } from "./people-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

/** Two people's agents at work in one repository: `as` runs Git where that person's agent does, under their identity. */
async function world() {
  const w = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean));
  const ids = { arun: await w.workspace("arun"), priya: await w.workspace("priya") };
  type Who = keyof typeof ids;
  const as = (who: Who, ...args: string[]) => git(w.checkout(ids[who]), "-c", `user.name=${who}`, "-c", `user.email=${who}@users.noreply.github.com`, ...args);
  const commit = (who: Who, file: string) => { fs.writeFileSync(path.join(w.checkout(ids[who]), file), "private\n"); as(who, "add", file); as(who, "commit", "-q", "-m", file); };
  const names = async (who: Who) => (await w.must<{ names: string[] }>(w.read(who, "git.branches", ids[who], {}))).names;
  const own = (who: Who) => as(who, "branch", "--show-current");
  return { ...w, ids, as, commit, names, own, first: { arun: own("arun"), priya: own("priya") } };
}

describe("branches an agent made with Git itself", () => {
  it("are listed for its person, also while others work, and for nobody else", async () => {
    const w = await world();
    w.as("priya", "switch", "-q", "-c", "hers");
    w.as("arun", "switch", "-q", "-c", "his-one");
    w.commit("arun", "one.md");
    w.as("arun", "checkout", "-q", "-b", "his-two");
    w.as("arun", "switch", "-q", w.first.arun);
    w.as("priya", "switch", "-q", w.first.priya);
    expect(await w.names("arun")).toEqual(["his-one", "his-two", "main", w.first.arun].sort());
    expect(await w.names("priya")).toEqual(["hers", "main", w.first.priya].sort());
    w.as("arun", "switch", "-q", "his-two");
    w.as("arun", "branch", "-m", "his-three");
    w.as("arun", "switch", "-q", w.first.arun);
    expect(await w.names("arun")).toEqual(["his-one", "his-three", "main", w.first.arun].sort());
    expect(await w.names("priya")).not.toContain("his-three");
    const made = await w.operate("arun", "workspace.create", null, { baseBranch: "his-one" });
    expect(fs.readdirSync(w.checkout((await w.must<{ workspaceId: string }>(Promise.resolve(made))).workspaceId))).toContain("one.md");
  }, 60_000);

  it("stay someone else's when an agent only opens or copies them", async () => {
    const w = await world();
    w.as("arun", "switch", "-q", "-c", "his-one");
    w.as("arun", "switch", "-q", w.first.arun);
    await w.names("arun");
    w.as("priya", "switch", "-q", "his-one");
    w.as("priya", "switch", "-q", w.first.priya);
    expect(await w.names("priya")).toEqual(["main", w.first.priya].sort());
    expect(await w.names("arun")).toContain("his-one");
  }, 60_000);
});

describe("a name used again after its branch was deleted", () => {
  it("is the new person's branch, and its commits are not the first one's to read", async () => {
    const w = await world(), head = w.as("arun", "rev-parse", "HEAD");
    await w.must(w.operate("arun", "git.createBranch", w.ids.arun, { name: "fix-login", expectedHead: head }));
    expect(await w.names("arun")).toContain("fix-login");
    w.as("arun", "branch", "-D", "fix-login");
    await new Promise(resolve => setTimeout(resolve, 1_100));
    w.as("priya", "switch", "-q", "-c", "fix-login");
    w.commit("priya", "private.md");
    w.as("priya", "switch", "-q", w.first.priya);
    expect(await w.operate("arun", "workspace.create", null, { baseBranch: "fix-login" })).toMatchObject({ ok: false });
    expect(await w.names("arun")).not.toContain("fix-login");
    expect(await w.names("priya")).toContain("fix-login");
    const expectedTarget = w.as("priya", "rev-parse", "fix-login");
    expect(await w.operate("arun", "workspace.createFromBranch", null, { branch: "fix-login", expectedTarget })).toMatchObject({ ok: false });
    expect(await w.operate("arun", "git.renameBranch", w.ids.arun, { name: "fix-login", expectedTarget, to: "taken" })).toMatchObject({ ok: false });
    expect(await w.operate("arun", "git.deleteBranch", w.ids.arun, { name: "fix-login", expectedTarget })).toMatchObject({ ok: false });
    expect(w.as("priya", "rev-parse", "fix-login")).toBe(expectedTarget);
    expect(await w.operate("priya", "git.renameBranch", w.ids.priya, { name: "fix-login", expectedTarget, to: "fix-login-2" })).toMatchObject({ ok: true });
  }, 60_000);

  /** Every way Git's logs can stop saying who made a branch. */
  const LOST: Array<[string, (w: Awaited<ReturnType<typeof world>>) => void]> = [
    ["they expired", w => { git(w.repo, "reflog", "expire", "--expire=now", "--all"); }],
    ["they expired and her checkout is gone", w => {
      git(w.repo, "reflog", "expire", "--expire=now", "--all");
      git(w.repo, "worktree", "remove", "-f", "-f", w.checkout(w.ids.priya));
    }],
    ["they grew past what is read", w => {
      const line = `${"1".repeat(40)} ${"1".repeat(40)} priya <priya@users.noreply.github.com> 1 +0000\tcommit: ${"x".repeat(900)}\n`.repeat(4_800);
      const admin = fs.readFileSync(path.join(w.checkout(w.ids.priya), ".git"), "utf8").slice("gitdir: ".length).trim();
      for (const log of [path.join(w.repo, ".git/logs/refs/heads/fix-login"), path.join(admin, "logs/HEAD")]) fs.appendFileSync(log, line);
    }],
    ["they were deleted", w => { fs.rmSync(path.join(w.repo, ".git/logs"), { recursive: true }); }],
  ];
  it.each(LOST)("is not the first one's to read once Git no longer says who made it: %s", async (_how, lose) => {
    const w = await world(), head = w.as("arun", "rev-parse", "HEAD");
    await w.must(w.operate("arun", "git.createBranch", w.ids.arun, { name: "fix-login", expectedHead: head }));
    w.as("arun", "branch", "-D", "fix-login");
    await new Promise(resolve => setTimeout(resolve, 1_100));
    w.as("priya", "switch", "-q", "-c", "fix-login");
    w.commit("priya", "private.md");
    w.as("priya", "switch", "-q", w.first.priya);
    lose(w);
    expect(await w.operate("arun", "workspace.create", null, { baseBranch: "fix-login" })).toMatchObject({ ok: false });
    expect(await w.names("arun")).toEqual(["main", w.first.arun].sort());
  }, 60_000);

  it("is not the first one's to read when it was made again in the main folder", async () => {
    const w = await world(), head = w.as("arun", "rev-parse", "HEAD");
    await w.must(w.operate("arun", "git.createBranch", w.ids.arun, { name: "fix-login", expectedHead: head }));
    git(w.repo, "branch", "-D", "fix-login");
    git(w.repo, "switch", "-q", "-c", "fix-login");
    fs.writeFileSync(path.join(w.repo, "private.md"), "private\n");
    git(w.repo, "add", "private.md");
    git(w.repo, "commit", "-q", "-m", "private");
    git(w.repo, "switch", "-q", "main");
    git(w.repo, "reflog", "expire", "--expire=now", "--all");
    expect(await w.operate("arun", "workspace.create", null, { baseBranch: "fix-login" })).toMatchObject({ ok: false });
    expect(await w.names("arun")).not.toContain("fix-login");
  }, 60_000);

  it("stays someone's own while they have it open, whatever Git still says", async () => {
    const w = await world();
    w.as("arun", "switch", "-q", "-c", "his-one");
    git(w.repo, "reflog", "expire", "--expire=now", "--all");
    const second = await w.workspace("arun");
    expect((await w.must<{ names: string[] }>(w.read("arun", "git.branches", second, {}))).names).toContain("his-one");
    expect(await w.operate("arun", "workspace.create", null, { baseBranch: "his-one" })).toMatchObject({ ok: true });
    expect(await w.names("priya")).not.toContain("his-one");
  }, 60_000);

  it("can't be claimed by pointing a checkout at someone else's log", async () => {
    const w = await world();
    w.as("arun", "switch", "-q", "-c", "his-one");
    w.commit("arun", "private.md");
    const link = path.join(w.checkout(w.ids.priya), ".git"), own = fs.readFileSync(link, "utf8");
    // Git hides this file on Windows, and nobody can write over a hidden one there.
    const point = (text: string) => { fs.rmSync(link); fs.writeFileSync(link, text); };
    point(fs.readFileSync(path.join(w.checkout(w.ids.arun), ".git"), "utf8"));
    await w.read("priya", "git.branches", w.ids.priya, {});
    expect(await w.operate("priya", "workspace.create", null, { baseBranch: "his-one" })).toMatchObject({ ok: false });
    point(own);
    expect(await w.names("priya")).not.toContain("his-one");
  }, 60_000);
});
