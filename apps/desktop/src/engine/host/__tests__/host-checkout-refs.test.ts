import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { gitHost } from "./host-git-fixture";
import { windowsTimeout } from "./profile-fixtures";

const cases = ["git.deleteBranch", "git.renameBranch", "git.tagDelete", "git.stashSave", "git.stashPop", "git.stashApply", "git.stashDrop"];
const named = "topic";
const edits = "saved work\n";
type Host = Awaited<ReturnType<typeof gitHost>>;
const owner = (host: Host, kind: string, name: string) => host.c.host.hostDb.prepare(
  "SELECT workspace_id FROM host_workspace_refs WHERE repository_id = 'web' AND kind = ? AND name = ?").pluck().get(kind, name);

async function prepare(operation: string) {
  const host = await gitHost();
  const { c, run } = host;
  const file = join(c.path, "shared.txt");
  const isStash = operation.includes("stash");
  const kind = isStash ? "stash" : operation === "git.tagDelete" ? "tag" : "branch";
  const params: Record<string, unknown> = {};
  const tip = () => c.git(c.path, "stash", "list", "--format=%H");
  if (isStash) {
    host.consent();
    host.consent(host.other);
    writeFileSync(file, edits);
    const save = { message: "first", expectedIndexFingerprint: (await c.status()).indexFingerprint };
    if (operation === "git.stashSave") Object.assign(params, save);
    else {
      expect((await run("git.stashSave", save)).ok).toBe(true);
      expect(owner(host, kind, tip())).toBe(c.workspaceId);
      params.expectedStash = tip();
      if (operation !== "git.stashDrop") Object.assign(params, { expectedHead: c.base, expectedIndexFingerprint: (await c.status()).indexFingerprint });
    }
  } else {
    expect((await run(kind === "tag" ? "git.tagCreate" : "git.createBranch", { name: named, expectedHead: c.base })).ok).toBe(true);
    expect(owner(host, kind, named)).toBe(c.workspaceId);
    Object.assign(params, { name: named, expectedTarget: c.base, ...(operation === "git.renameBranch" && { to: "moved" }) });
  }
  const verify = () => {
    if (isStash) {
      const kept = operation === "git.stashApply" || operation === "git.stashSave";
      expect(!!tip()).toBe(kept);
      expect(owner(host, kind, String(params.expectedStash ?? tip()))).toBe(kept ? c.workspaceId : undefined);
      expect(readFileSync(file, "utf8")).toBe(operation === "git.stashApply" || operation === "git.stashPop" ? edits : "base\n");
    } else {
      expect(owner(host, kind, named)).toBeUndefined();
      expect(c.git(c.path, "for-each-ref", "--format=%(refname)", "refs/" + kind + "s/" + named)).toBe("");
      expect(c.git(c.path, "branch", "--list", "moved")).toBe(operation === "git.renameBranch" ? "moved" : "");
      if (operation === "git.renameBranch") expect(owner(host, kind, "moved")).toBe(c.workspaceId);
    }
  };
  return { host, params, verify };
}

it.each(cases)("%s admits only the reviewed change, once, with live access", async operation => {
  const { host, params, verify } = await prepare(operation);
  const { c, run } = host;
  const key = "expectedTarget" in params ? "expectedTarget" : "expectedStash" in params ? "expectedStash" : "expectedIndexFingerprint";
  expect((await run(operation, { ...params, [key]: "0".repeat(key === "expectedIndexFingerprint" ? 64 : 40) })).ok).toBe(false);
  let checks = 0;
  await c.port.changeCheckout(c.nativeWorkspaceId, "web", { operation, params } as never, () => ++checks === 1, c.scope).catch(() => null);
  expect(checks).toBeGreaterThan(1);
  const results = await Promise.all([run(operation, params), run(operation, params, host.other)]);
  expect(results.filter(r => r.ok), JSON.stringify(results)).toHaveLength(1);
  verify();
}, windowsTimeout(60_000));

it.each(cases)("%s does not repeat an interrupted write after reopen", async operation => {
  const { host, params, verify } = await prepare(operation);
  const id = randomUUID();
  const send = () => host.run(operation, params, host.first, id);
  vi.spyOn(host.ledger, "settle").mockImplementationOnce(() => { throw new Error("cut"); });
  await expect(send()).rejects.toThrow("cut");
  verify();
  host.restart();
  expect(await send()).toMatchObject({ ok: false, reason: "outcome-unknown" });
  verify();
}, windowsTimeout(60_000));

it("reports exact branch and annotated tag objects only on request and keeps the owner's names", async () => {
  const host = await gitHost();
  const { c, run } = host;
  const branch = c.git(c.path, "branch", "--show-current");
  expect(owner(host, "branch", branch)).toBe(c.workspaceId);
  c.git(c.repo, "tag", "-a", "annotated", "-m", "tag");
  for (const [operation, name] of [["git.branches", "main"], ["git.tagList", "annotated"]] as const) {
    expect(await c.read(operation, {})).not.toHaveProperty("targets");
    const list = await c.read(operation, { includeTargets: true }) as { names: string[]; targets: string[] };
    const expectedTarget = c.git(c.path, "rev-parse", name);
    expect(list.targets[list.names.indexOf(name)]).toBe(expectedTarget);
    expect((await run(operation === "git.branches" ? "git.deleteBranch" : "git.tagDelete", { name, expectedTarget })).ok).toBe(false);
    expect(c.git(c.path, "rev-parse", name)).toBe(expectedTarget);
  }
  expect((await run("git.renameBranch", { name: branch, to: "mine", expectedTarget: c.base })).ok).toBe(true);
  host.restart();
  expect((await c.port.getWorkspace(c.nativeWorkspaceId))?.branch).toBe("mine");
  expect(await c.status()).toHaveProperty("indexFingerprint");
}, windowsTimeout(60_000));

it("refuses checked-out, moved, unmerged and published branches and collisions", async () => {
  const { host, params } = await prepare("git.deleteBranch");
  const { c, run } = host;
  const remove = (expectedTarget = c.base) => run("git.deleteBranch", { ...params, expectedTarget });
  const rename = (to: string) => run("git.renameBranch", { ...params, to });
  expect((await rename("Main")).ok).toBe(false);
  expect((await run("git.createBranch", { name: "Topic", expectedHead: c.base })).ok).toBe(false);
  c.git(c.repo, "switch", named);
  expect((await remove()).ok).toBe(false);
  expect((await rename("moved")).ok).toBe(false);
  const next = c.commitIn(c.repo, { "new": "new" }, "next");
  c.git(c.repo, "switch", "main");
  expect((await remove()).ok).toBe(false);
  expect((await remove(next)).ok).toBe(false);
  c.git(c.path, "update-ref", "refs/remotes/origin/topic", next);
  expect((await run("git.renameBranch", { name: named, to: "other", expectedTarget: next })).ok).toBe(false);
  expect(c.git(c.path, "rev-parse", named)).toBe(next);
}, windowsTimeout(60_000));

it("projects only this workspace's stashes and never drops the owner's new tip", async () => {
  const { host, params } = await prepare("git.stashDrop");
  const { c, run } = host;
  writeFileSync(join(c.repo, "shared.txt"), "owner");
  c.git(c.repo, "stash", "push", "-m", "owner private");
  const tip = c.git(c.path, "rev-parse", "refs/stash");
  const list = await c.read("git.stashList", {});
  expect(list).toMatchObject({ stashes: [{ sha: params.expectedStash, index: 0, ref: "stash@{0}" }], truncated: false });
  expect((await run("git.stashDrop", { expectedStash: tip })).ok).toBe(false);
  expect((await run("git.stashDrop", params)).ok).toBe(true);
  expect(c.git(c.path, "rev-parse", "refs/stash")).toBe(tip);
  expect(await c.read("git.stashList", {})).toEqual({ stashes: [], truncated: false });
}, windowsTimeout(60_000));

it("stashes eligible untracked files with consent, keeps Design, and retains a conflicted pop", async () => {
  const host = await gitHost();
  const { c, run } = host;
  c.commitIn(c.path, { "Zeros Design/.zeros-canvas.json": "{}" }, "Design");
  const save = async () => run("git.stashSave", { expectedIndexFingerprint: (await c.status()).indexFingerprint });
  expect((await save()).ok).toBe(false);
  mkdirSync(join(c.path, "code"));
  writeFileSync(join(c.path, "code", "new"), "new");
  writeFileSync(join(c.path, "Zeros Design/draft"), "keep");
  expect((await save()).ok).toBe(false);
  host.consent();
  writeFileSync(join(c.path, "shared.txt"), "saved");
  expect((await save()).ok).toBe(true);
  expect(existsSync(join(c.path, "code/new"))).toBe(false);
  expect(readFileSync(join(c.path, "Zeros Design/draft"), "utf8")).toBe("keep");
  const expectedStash = c.git(c.path, "rev-parse", "refs/stash");
  const expectedHead = c.commitIn(c.path, { "shared.txt": "later" }, "incoming");
  const result = await run("git.stashPop", { expectedStash, expectedHead, expectedIndexFingerprint: (await c.status()).indexFingerprint });
  expect(result).toMatchObject({ ok: true, result: { conflicts: ["shared.txt"] } });
  expect(c.git(c.path, "rev-parse", "refs/stash")).toBe(expectedStash);
  expect(owner(host, "stash", expectedStash)).toBe(c.workspaceId);
}, windowsTimeout(60_000));

it.each(cases)("%s never accepts another workspace's authority or a change at dispatch", async operation => {
  const { host, params } = await prepare(operation);
  const { c } = host;
  const foreign = { ...c.scope, workspaceId: randomUUID() };
  const request = { operation, params } as never;
  expect(await c.port.changeCheckout(c.nativeWorkspaceId, "web", request, () => true, foreign)).toBeNull();
  const file = join(c.path, "shared.txt");
  const before = c.git(c.path, "stash", "list", "--format=%H");
  let checks = 0;
  const result = await c.port.changeCheckout(c.nativeWorkspaceId, "web", request, () => {
    if (++checks === 2) {
      if (operation === "git.stashSave") writeFileSync(file, "new edit\n");
      else if (operation.includes("stash")) {
        writeFileSync(join(c.repo, "shared.txt"), "owner");
        c.git(c.repo, "stash", "push", "-m", "other work");
      } else {
        const newer = c.publish({ "later.txt": "later" });
        c.git(c.path, "update-ref", (operation === "git.tagDelete" ? "refs/tags/" : "refs/heads/") + named, newer);
      }
    }
    return true;
  }, c.scope).catch(() => null);
  expect(checks).toBeGreaterThan(1);
  expect(result).toBeNull();
  if (operation === "git.stashSave") expect(readFileSync(file, "utf8")).toBe("new edit\n");
  else if (operation.includes("stash")) {
    expect(c.git(c.path, "stash", "list", "--format=%H").split("\n")).toEqual([expect.any(String), before]);
    expect(readFileSync(file, "utf8")).toBe("base\n");
  } else expect(c.git(c.path, "rev-parse", named)).not.toBe(c.base);
}, windowsTimeout(60_000));

it("stashes more than fifty ordinary changes without a path argument limit", async () => {
  const { c, run } = await gitHost();
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [i + "-file-" + "x".repeat(135), "original"]));
  c.commitIn(c.path, files, "base");
  for (const name in files) writeFileSync(join(c.path, name), edits);
  const expectedIndexFingerprint = (await c.status()).indexFingerprint;
  expect(await run("git.stashSave", { expectedIndexFingerprint })).toMatchObject({ ok: true });
  expect(c.git(c.path, "stash", "show", "--name-only").split("\n").sort()).toEqual(Object.keys(files).sort());
  expect(c.git(c.path, "status", "--porcelain")).toBe("");
}, windowsTimeout(60_000));

it("leaves private changes alone when saving work with or without untracked access", async () => {
  const host = await gitHost();
  const { c, run } = host;
  writeFileSync(join(c.path, ".env"), "private");
  for (const consent of [false, true]) {
    if (consent) host.consent();
    writeFileSync(join(c.path, "shared.txt"), edits);
    const expectedIndexFingerprint = (await c.status()).indexFingerprint;
    expect(await run("git.stashSave", { expectedIndexFingerprint, message: String(consent) })).toMatchObject({ ok: true });
    expect(readFileSync(join(c.path, ".env"), "utf8")).toBe("private");
    expect(c.git(c.path, "stash", "show", "--include-untracked", "--name-only")).toBe("shared.txt");
  }
}, windowsTimeout(60_000));

it("reports missing stash consent without naming the new file or removing other edits", async () => {
  const { c, run } = await gitHost();
  writeFileSync(join(c.path, "unpublished"), "private");
  writeFileSync(join(c.path, "shared.txt"), edits);
  const result = await run("git.stashSave", { expectedIndexFingerprint: (await c.status()).indexFingerprint });
  expect(result).toMatchObject({ ok: false, reason: "failed", error: { code: "untracked-files-not-granted" } });
  expect(JSON.stringify(result)).not.toContain("unpublished");
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toBe(edits);
  expect(c.git(c.path, "stash", "list")).toBe("");
}, windowsTimeout(60_000));

it.each(["git.deleteBranch", "git.tagDelete", "git.renameBranch"])("%s can retry after a locked ref stayed put", async operation => {
  const { host, params } = await prepare(operation);
  const { c, run } = host;
  const tag = operation === "git.tagDelete";
  const lock = join(c.repo, ".git", "refs", tag ? "tags" : "heads", named + ".lock");
  writeFileSync(lock, "");
  expect((await run(operation, params)).ok).toBe(false);
  expect(c.git(c.path, "rev-parse", named)).toBe(c.base);
  expect(owner(host, tag ? "tag" : "branch", named)).toBe(c.workspaceId);
  rmSync(lock);
  expect(await run(operation, params)).toMatchObject({ ok: true });
}, windowsTimeout(60_000));

it("never saves a staged private file through the stash's index parent", async () => {
  const { c, run } = await gitHost();
  writeFileSync(join(c.path, ".env"), "private");
  c.git(c.path, "add", ".env");
  writeFileSync(join(c.path, "shared.txt"), edits);
  expect(await run("git.stashSave", { expectedIndexFingerprint: (await c.status()).indexFingerprint }))
    .toMatchObject({ ok: false, error: { code: "private-files-staged" } });
  expect(c.git(c.path, "stash", "list")).toBe("");
  expect(c.git(c.path, "diff", "--cached", "--name-only")).toBe(".env");
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toBe(edits);
}, windowsTimeout(60_000));
