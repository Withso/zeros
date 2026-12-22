import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect } from "vitest";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

/** Arun's private work, made with the host's own operations and with Git in his checkout, as an agent would. */
async function world() {
  const host = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean));
  const his = await host.workspace("arun"), hers = await host.workspace("priya"), checkout = host.checkout(his);
  const head = git(checkout, "rev-parse", "HEAD");
  await host.must(host.operate("arun", "git.createBranch", his, { name: "secret-merger", expectedHead: head }));
  await host.must(host.operate("arun", "git.tagCreate", his, { name: "secret-tag", expectedHead: head }));
  git(checkout, "branch", "secret-by-agent");
  fs.writeFileSync(path.join(checkout, "plan.md"), "secret plan");
  git(checkout, "add", "plan.md");
  git(checkout, "stash", "push", "-q", "-m", "secret-stash");
  const names = async (who: "arun" | "priya", id: string) => {
    const [branches, all, tags, stashes, remote] = await Promise.all(["git.branches", "git.listAllBranches", "git.tagList", "git.stashList", "git.remoteBranches"]
      .map(op => host.must<Record<string, unknown>>(host.read(who, op, id, {}))));
    return { branches, all, tags, stashes, remote };
  };
  return { ...host, his, hers, checkout, head, names, own: (id: string) => git(host.checkout(id), "branch", "--show-current") };
}

describe("names other people's work left in the shared repository", () => {
  itDirectHost("are absent for someone who can't see that work, not refused and not counted", async () => {
    const w = await world();
    const hers = await w.names("priya", w.hers);
    expect(JSON.stringify(hers)).not.toContain("secret");
    expect(JSON.stringify(hers)).not.toContain(w.own(w.his));
    expect(hers.branches).toEqual({ names: ["main", w.own(w.hers)].sort(), truncated: false });
    expect(hers.all).toMatchObject({ local: hers.branches });
    expect(hers.tags).toEqual({ names: [], truncated: false });
    expect(hers.stashes).toEqual({ stashes: [], truncated: false });
    expect(JSON.stringify(hers.remote)).toContain("origin/released");
    const his = await w.names("arun", w.his);
    expect(his.branches).toEqual({ names: ["main", "secret-merger", w.own(w.his)].sort(), truncated: false });
    expect(his.tags).toEqual({ names: ["secret-tag"], truncated: false });
  }, 60_000);

  itDirectHost("come with the work once it is shared, and go with it", async () => {
    const w = await world();
    await w.share("arun", w.his, "shared", ["priya"]);
    expect((await w.names("priya", w.hers)).branches).toEqual({ names: ["main", "secret-merger", w.own(w.his), w.own(w.hers)].sort(), truncated: false });
    await w.share("arun", w.his, "private");
    expect(JSON.stringify(await w.names("priya", w.hers))).not.toContain("secret");
  }, 60_000);

  itDirectHost("never change what a full list says", async () => {
    const w = await world();
    git(w.repo, "pack-refs", "--all");
    const lines = Array.from({ length: 260 }, (_, n) => `create refs/heads/secret-${String(n).padStart(4, "0")} ${w.head}\n`).join("");
    fs.writeFileSync(path.join(w.parent, "refs"), lines);
    git(w.repo, "-c", "core.logAllRefUpdates=false", "for-each-ref", "--count=1");
    for (const line of lines.trim().split("\n")) git(w.repo, "update-ref", line.split(" ")[1]!, w.head);
    expect((await w.names("priya", w.hers)).branches).toEqual({ names: ["main", w.own(w.hers)].sort(), truncated: false });
  }, 90_000);

  itDirectHost("cannot open a private branch tip remembered from a withdrawn share", async () => {
    const w = await world();
    const create = (branch: string) => w.operate("priya", "workspace.createFromBranch", null, { branch, expectedTarget: w.head });
    await w.share("arun", w.his, "shared", ["priya"]);
    expect((await w.names("priya", w.hers)).branches.names).toContain("secret-merger");
    await w.share("arun", w.his, "private");
    const missing = await create("missing");
    expect(missing).toMatchObject({ ok: false });
    const before = git(w.repo, "worktree", "list", "--porcelain");
    expect(await create("secret-merger")).toEqual(missing);
    expect(await create("secret-by-agent")).toEqual(missing);
    expect(git(w.repo, "worktree", "list", "--porcelain")).toBe(before);
    await w.share("arun", w.his, "shared", ["priya"]);
    expect(await create("secret-merger")).toMatchObject({ ok: true });
  }, 60_000);

  itDirectHost("can't be opened by guessing, and answer as a branch that does not exist", async () => {
    const w = await world();
    const open = (name: string) => w.operate("priya", "git.checkoutBranch", w.hers, { name, expectedHead: w.head, expectedTarget: w.head });
    const missing = await open("never-made");
    expect(missing).toMatchObject({ ok: false });
    for (const name of ["secret-merger", "secret-by-agent"]) expect(await open(name)).toEqual(missing);
    expect(w.own(w.hers)).not.toContain("secret");
    // Making one with a hidden name says no more than any other failure.
    expect(await w.operate("priya", "git.createBranch", w.hers, { name: "secret-merger", expectedHead: w.head })).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    expect(await w.operate("arun", "git.checkoutBranch", w.his, { name: "secret-merger", expectedHead: w.head, expectedTarget: w.head })).toMatchObject({ ok: true });
  }, 60_000);
});
