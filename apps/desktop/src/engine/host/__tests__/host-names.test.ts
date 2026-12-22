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
  return { ...host, his, hers, at: checkout, head, names, own: (id: string) => git(host.checkout(id), "branch", "--show-current") };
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

  itDirectHost("shows only the published target and cannot open a newer private tip of that name", async () => {
    const w = await world(), name = "secret-merger";
    const cwd = w.at;
    git(cwd, "update-ref", "refs/remotes/origin/" + name, w.head);
    fs.writeFileSync(path.join(cwd, "unpublished.md"), "private");
    git(cwd, "add", "unpublished.md");
    git(cwd, "commit", "-qm", "private");
    const tip = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/heads/" + name, tip);
    const refs = await w.must<{ names: string[]; targets: string[] }>(w.read("priya", "git.branches", w.hers, { includeTargets: true }));
    expect.soft(refs.targets[refs.names.indexOf(name)]).toBe(w.head);
    const create = (branch: string) => w.operate("priya", "workspace.createFromBranch", null, { branch, expectedTarget: tip });
    expect(await create(name)).toEqual(await create("missing"));
  }, 60_000);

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

describe("a new workspace's base on a computer several people share", () => {
  const create = (w: Awaited<ReturnType<typeof world>>, baseBranch?: string) => w.operate("priya", "workspace.create", null, baseBranch === undefined ? {} : { baseBranch });
  const files = async (w: Awaited<ReturnType<typeof world>>, reply: Awaited<ReturnType<typeof create>>) =>
    fs.readdirSync(w.checkout((await w.must<{ workspaceId: string }>(Promise.resolve(reply))).workspaceId)).filter(name => name !== ".git").sort();
  const commit = (at: string, file: string) => { fs.writeFileSync(path.join(at, file), `${file}\n`); git(at, "add", file); git(at, "commit", "-q", "-m", file); };

  itDirectHost("is never someone else's private work, however it is named", async () => {
    const w = await world();
    commit(w.at, "private.md");
    const own = w.own(w.his), head = git(w.at, "rev-parse", "HEAD");
    git(w.at, "tag", "his-tag");
    const missing = await create(w, "never-made");
    expect(missing).toMatchObject({ ok: false, reason: "failed" });
    for (const name of [own, `refs/heads/${own}`, `heads/${own}`, "his-tag", "refs/tags/his-tag", "secret-by-agent", head, head.slice(0, 12), "HEAD", "refs/stash", `worktrees/${path.basename(w.at)}/HEAD`])
      expect({ name, reply: await create(w, name) }).toEqual({ name, reply: missing });
    expect((await w.must<{ workspaces: unknown[] }>(w.read("priya", "workspace.list"))).workspaces).toHaveLength(1);
    // The one it belongs to, and whoever they share it with, still start from it.
    expect(fs.readdirSync(w.at)).toContain("private.md");
    expect(await w.operate("arun", "workspace.create", null, { baseBranch: own })).toMatchObject({ ok: true });
    await w.share("arun", w.his, "shared", ["priya"]);
    expect(await files(w, await create(w, own))).toEqual(["README.md", "private.md"]);
  }, 90_000);

  itDirectHost("is only what was pushed of a branch whose newer commits are private", async () => {
    const w = await world(), own = w.own(w.his);
    commit(w.at, "pushed.md");
    git(w.at, "push", "-q", "origin", own);
    commit(w.at, "private.md");
    expect(await files(w, await create(w, own))).toEqual(["README.md", "pushed.md"]);
    git(w.at, "switch", "-q", "--detach");
    const tip = git(w.repo, "rev-parse", own);
    expect(await w.operate("priya", "git.checkoutBranch", w.hers, { name: own, expectedHead: w.head, expectedTarget: tip })).toMatchObject({ ok: false });
  }, 90_000);

  itDirectHost("is the branch that was named, not a hidden tag of the same name", async () => {
    const w = await world();
    commit(w.at, "private.md");
    git(w.at, "tag", "topic");
    await w.must(w.operate("priya", "git.createBranch", w.hers, { name: "topic", expectedHead: w.head }));
    expect(await files(w, await create(w, "topic"))).toEqual(["README.md"]);
    expect(await files(w, await create(w, "released"))).toEqual(["README.md"]);
    expect(await files(w, await create(w, "main"))).toEqual(["README.md"]);
    expect(await files(w, await create(w))).toEqual(["README.md"]);
  }, 90_000);

  itDirectHost("is no hidden branch when it is opened as it is, even by someone who knows its commit", async () => {
    const w = await world();
    const open = (branch: string, expectedTarget: string) => w.operate("priya", "workspace.createFromBranch", null, { branch, expectedTarget });
    git(w.at, "switch", "-q", "secret-by-agent");
    commit(w.at, "private.md");
    const tip = git(w.at, "rev-parse", "HEAD");
    git(w.at, "switch", "-q", "secret-merger");
    expect(await open("secret-by-agent", tip)).toMatchObject({ ok: false, reason: "failed" });
    expect(await open("secret-merger", w.head)).toMatchObject({ ok: false });
    git(w.at, "push", "-q", "origin", `${w.head}:refs/heads/secret-by-agent`);
    expect(await open("secret-by-agent", tip)).toMatchObject({ ok: false });
    git(w.at, "push", "-q", "origin", "secret-by-agent");
    expect(await files(w, await open("secret-by-agent", tip))).toEqual(["README.md", "private.md"]);
  }, 90_000);
});
