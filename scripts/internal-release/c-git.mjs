import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

export async function gitCases({ host, cwd, git, read, change, first, dest, mark, trace }, agent) {
  const head = () => git("rev-parse", "HEAD");
  const base = head(), path = "shared.txt", file = join(cwd, path);
  const text = () => readFileSync(file, "utf8");
  const digest = name => createHash("sha256").update(readFileSync(join(cwd, name))).digest("hex");
  const status = () => read("git.status", { includeOperation: true });
  const index = async () => ({ expectedIndexFingerprint: (await status()).indexFingerprint });
  const review = async expectedTarget => ({ ...await index(), expectedHead: head(), expectedTarget });
  const files = async name => ({ ...await index(), paths: [name], expectedDigests: [digest(name)] });
  const state = () => [git("status", "--porcelain=v2", "--branch"), git("ls-files", "-s"), git("show-ref", "--head"), text()];
  const stale = async (operation, params) => {
    const before = state();
    expect(await first.operate(operation, dest, params), operation).toMatchObject({ ok: false, reason: "failed" });
    expect(state(), operation).toEqual(before);
  };
  const stage = () => change("git.stage", { paths: [path] });
  const commit = async message => {
    await stage();
    const receipt = await change("git.commit", { message, ...await index() });
    expect(receipt.sha).toBe(head());
    return head();
  };
  const staleIndex = async (operation, params) => {
    writeFileSync(join(cwd, "README.md"), "meanwhile");
    git("add", "README.md");
    await stale(operation, params);
    git("restore", "--staged", "--worktree", "README.md");
  };
  const previous = async (operation, name = path) => {
    const params = await files(name);
    writeFileSync(join(cwd, name), "later\r\n");
    await stale(operation, { ...params, ...(operation === "git.restore" && { expectedSource: base, staged: false }) });
    expect(readFileSync(join(cwd, name), "utf8")).toBe("later\r\n");
    await change(operation, { ...await files(name), ...(operation === "git.restore" && { expectedSource: base, staged: false }) });
  };
  writeFileSync(file, "first\r\n");
  await previous("git.discard");
  expect(text()).toBe("base\n");
  const note = "new note.txt";
  writeFileSync(join(cwd, note), "first");
  await previous("git.clean", note);
  expect(existsSync(join(cwd, note))).toBe(false);
  writeFileSync(file, "committed\n");
  await staleIndex("git.commit", { message: "stale", ...await index() });
  expect(await read("git.changeCounts")).toMatchObject({ unstaged: 1 });
  expect((await status()).files[0].worktree).toBe("M");
  const second = await commit("second");
  expect(await read("git.changeLineCounts")).toMatchObject({ additions: 1, deletions: 1 });
  await previous("git.restore");
  expect(text()).toBe("base\n");
  expect(await read("git.hasChanges")).toEqual({ changed: true });
  expect(await read("git.show", { sha: second, path })).toMatchObject({ text: "committed\n" });
  expect(await read("git.blame", { sha: second, path })).toMatchObject({ lines: [{ sha: second }] });
  expect((await read("git.log")).commits[0].sha).toBe(second);
  await stale("git.stage", { paths: [note] });
  await stage();
  expect((await status()).files[0].index).toBe("M");
  await stale("git.unstage", { paths: [note] });
  await change("git.unstage", { paths: [path] });
  expect((await status()).files[0].index).toBe(" ");
  mark("files");

  const { patch } = await read("git.diff", { path });
  expect(patch).toContain("@@");
  for (const operation of ["git.stageHunk", "git.unstageHunk", "git.discardHunk"]) {
    const seen = { path, patch, expectedDigest: digest(path), ...await index() };
    writeFileSync(file, "later\n");
    await stale(operation, seen);
    writeFileSync(file, "base\n");
    await change(operation, seen);
    expect(git("show", ":" + path)).toBe(operation === "git.stageHunk" ? "base" : "committed");
  }
  expect(text()).toBe("committed\n");
  mark("hunks");

  const save = async () => {
    writeFileSync(file, "saved\n");
    await staleIndex("git.stashSave", await index());
    const { stashRef } = await change("git.stashSave", await index());
    expect(text()).toBe("committed\n");
    expect((await read("git.stashList")).stashes[0].sha).toBe(stashRef);
    return stashRef;
  };
  const expectedStash = await save();
  for (const operation of ["git.stashApply", "git.stashPop"]) {
    const params = { expectedStash, expectedHead: second, ...await index() };
    await staleIndex(operation, params);
    await change(operation, params);
    expect(text()).toBe("saved\n");
    await change("git.discard", await files(path));
  }
  expect((await read("git.stashList")).stashes).toEqual([]);
  const drop = { expectedStash: await save() };
  await change("git.stashDrop", drop);
  await stale("git.stashDrop", drop);
  expect((await read("git.stashList")).stashes).toEqual([]);
  mark("stash");

  const original = git("branch", "--show-current");
  const ref = async (operation, name) => {
    await stale(operation, { name, expectedHead: base });
    expect(await change(operation, { name, expectedHead: second })).toMatchObject({ name, sha: second });
  };
  await ref("git.tagCreate", "native-tag");
  await ref("git.createBranch", "topic");
  for (const [name, list] of [["topic", "git.branches"], ["native-tag", "git.tagList"]]) {
    const { names, targets } = await read(list, { includeTargets: true });
    expect(targets[names.indexOf(name)]).toBe(second);
  }
  expect((await read("git.listAllBranches")).local.names).toContain("topic");
  expect((await read("git.remoteBranches")).names).toContain("zeros/" + dest.workspaceId);
  const moved = async (op, params) => {
    const ref = (op === "git.tagDelete" ? "refs/tags/" : "refs/heads/") + params.name;
    const seen = { ...params, expectedTarget: git("rev-parse", ref) };
    git("update-ref", ref, base, second);
    await stale(op, seen);
    git("update-ref", ref, second, base);
    await change(op, { ...params, expectedTarget: second });
  };
  await moved("git.tagDelete", { name: "native-tag" });
  await moved("git.renameBranch", { name: "topic", to: "renamed" });
  for (const name of ["renamed", original]) {
    await moved("git.checkoutBranch", { name, expectedHead: second });
    expect(git("branch", "--show-current")).toBe(name);
  }
  await moved("git.deleteBranch", { name: "renamed" });
  expect(git("branch", "--list", "renamed")).toBe("");
  expect(git("tag", "--list", "native-tag")).toBe("");
  mark("refs");

  for (const mode of ["soft", "mixed"]) {
    const params = { mode, ...await review(base) };
    await staleIndex("git.reset", params);
    await change("git.reset", params);
    expect(head()).toBe(base);
    expect(git("show", ":" + path)).toBe(mode === "soft" ? "committed" : "base");
    expect(text()).toBe("committed\n");
    if (mode === "soft") await commit("reset again");
  }
  await change("git.discard", await files(path));
  mark("reset");

  const incoming = (name, contents) => {
    writeFileSync(join(host.repo, name), contents);
    host.git("add", name);
    host.git("commit", "-qm", "incoming");
    const target = host.git("rev-parse", "HEAD");
    host.git("update-ref", "refs/remotes/zeros/" + dest.workspaceId, target);
    return target;
  };
  const pick = incoming("from-main.txt", "one\n");
  for (const [op, target, expected] of [["cherryPick", pick, "picked"], ["revert", null, "reverted"]]) {
    const params = await review(target ?? head());
    await staleIndex("git." + op, params);
    expect(await change("git." + op, params)).toMatchObject({ state: expected, sha: head() });
    expect(existsSync(join(cwd, "from-main.txt"))).toBe(op === "cherryPick");
    mark(op);
  }
  const merge = { mode: "merge", expectedHead: head(), expectedTarget: pick };
  const merged = incoming("more.txt", "two\n");
  await stale("git.merge", merge);
  expect(await change("git.merge", { ...merge, expectedTarget: merged })).toMatchObject({ state: "merged", sha: head() });
  expect(git("show", "HEAD:more.txt")).toBe("two");
  mark("merge");

  writeFileSync(file, "ours\n");
  const ours = await commit("ours");
  const rebase = await review(incoming(path, "theirs\n"));
  await staleIndex("git.rebase", rebase);
  for (const finish of ["git.abort", "git.continue"]) {
    expect(await change("git.rebase", rebase)).toMatchObject({ state: "conflicted", conflicts: [path] });
    const { operation, indexFingerprint } = await status();
    expect(operation.kind).toBe("rebase");
    const pending = { kind: "rebase", expectedTarget: operation.target, expectedIndexFingerprint: indexFingerprint };
    if (finish === "git.abort") {
      await staleIndex(finish, pending);
      expect(await change(finish, pending)).toMatchObject({ state: "aborted", sha: ours });
      mark("abort");
    } else {
      expect(text()).toContain("<<<<<<<");
      await agent("Resolve the conflict", "git checkout --theirs -- shared.txt");
      if (text() !== "ours\n") trace.effect(text() === "ours\r\n" ? "crlf" : text().includes("<<<<<<<") ? "conflict-remains" : "different-text");
      expect(text()).toBe("ours\n");
      await stage();
      await stale(finish, pending);
      expect(await change(finish, { ...pending, ...await index() })).toMatchObject({ state: "continued", sha: head() });
      expect(git("merge-base", "HEAD", rebase.expectedTarget)).toBe(rebase.expectedTarget);
      expect(git("log", "-1", "--format=%s")).toBe("ours");
      expect(text()).toBe("ours\n");
      mark("rebase");
    }
  }
}

export async function paging({ git, cwd, read, mark }) {
  const names = Array.from({ length: 201 }, (_, n) => "part-" + String(n).padStart(3, "0") + ".txt");
  const nested = ["part-200", ...Array(4).fill("LongCase".repeat(7))].join("/");
  mkdirSync(join(cwd, nested), { recursive: true });
  names[200] = nested + "/Last.txt";
  if (process.platform === "win32") expect(join(cwd, names[200]).length).toBeGreaterThan(260);
  const big = "large.txt";
  const all = [big, ...names];
  for (const name of all) writeFileSync(join(cwd, name), "old\r\n");
  git("add", "--", ".");
  git("commit", "-qm", "paging fixture");
  for (const name of names) writeFileSync(join(cwd, name), name + "\r\n");
  writeFileSync(join(cwd, big), "x".repeat(400_000) + "\r\n");
  const page = offset => read("git.status", { limit: 200, offset });
  const a = await page(0), b = await page(200);
  expect([a.files.length, a.truncated, b.files.length, b.truncated]).toEqual([200, true, 2, false]);
  expect([...a.files, ...b.files].map(f => f.path)).toEqual(all);
  expect(b.indexFingerprint).toBe(a.indexFingerprint);
  expect((await read("git.diff", { path: big })).truncated).toBe(true);
  for (const path of [names[0], names.at(-1)]) {
    const diff = await read("git.diff", { path });
    expect(diff.truncated).toBe(false);
    expect(diff.files.map(row => row.path)).toEqual([path]);
    expect(diff.patch).toContain("+" + path + "\r\n");
    expect(diff.patch).not.toContain(big);
  }
  mark("paging");
}
