import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { digest, gitHost } from "./host-git-fixture";
import { windowsTimeout } from "./profile-fixtures";

const cases = ["git.discard", "git.restore", "git.clean", "stagedNew", "git.stageHunk", "git.unstageHunk", "git.discardHunk", "soft", "mixed"];

async function prepare(kind: string) {
  const host = await gitHost();
  const { c } = host;
  const reset = kind === "soft" || kind === "mixed";
  const operation = reset ? "git.reset" : kind === "stagedNew" ? "git.clean" : kind;
  const path = operation === "git.clean" ? "notes.txt" : "shared.txt";
  const file = join(c.path, path);
  if (reset || kind === "git.restore") c.commitIn(c.path, { [path]: "committed\n" }, "second");
  if (operation === "git.clean") { host.consent(); host.consent(host.other); }
  writeFileSync(file, "changed\n");
  const original = c.head();
  const expectedDigest = digest("changed\n");
  const patch = c.git(c.path, "diff", "--", path) + "\n";
  if (kind === "git.unstageHunk" || kind === "stagedNew") c.git(c.path, "add", path);
  const { indexFingerprint: expectedIndexFingerprint } = await c.status();
  const params = { expectedIndexFingerprint, ...(kind === "stagedNew" && { staged: true }), ...(reset
    ? { mode: kind, expectedHead: c.head(), expectedTarget: c.base }
    : kind.endsWith("Hunk") ? { path, expectedDigest, patch }
    : { paths: [path], expectedDigests: [expectedDigest], ...(kind === "git.restore" && { expectedSource: c.base }) }) };
  const verify = () => {
    if (operation === "git.clean") {
      expect(existsSync(file)).toBe(false);
      expect(c.git(c.path, "ls-files", "--", path)).toBe("");
      return;
    }
    const working = reset || kind === "git.stageHunk" || kind === "git.unstageHunk" ? "changed" : "base";
    expect(readFileSync(file, "utf8")).toBe(working + "\n");
    expect(c.head()).toBe(reset ? c.base : original);
    expect(c.git(c.path, "show", ":" + path)).toBe(kind === "soft" ? "committed" : kind === "git.stageHunk" ? "changed" : "base");
  };
  return { host, operation, params, file, verify };
}

it.each(cases)("%s rejects changed inputs, rechecks access and admits only one competing effect", async kind => {
  const { host, operation, params, file, verify } = await prepare(kind);
  const { c, run } = host;
  const head = c.head();
  expect((await run(operation, { ...params, expectedIndexFingerprint: "0".repeat(64) })).ok).toBe(false);
  if (operation !== "git.reset") {
    writeFileSync(file, "newer\n");
    expect((await run(operation, params)).ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("newer\n");
    writeFileSync(file, "changed\n");
  } else {
    expect((await run(operation, { ...params, expectedHead: c.base })).ok).toBe(false);
  }
  let checks = 0;
  await c.port.changeCheckout(c.nativeWorkspaceId, "web", { operation, params } as never, () => ++checks === 1, c.scope).catch(() => null);
  expect(checks).toBeGreaterThan(1);
  expect(c.head()).toBe(head);
  expect((await c.status()).indexFingerprint).toBe(params.expectedIndexFingerprint);
  expect(readFileSync(file, "utf8")).toBe("changed\n");
  const results = await Promise.all([run(operation, params), run(operation, params, host.other)]);
  expect(results.filter(r => r.ok), JSON.stringify(results)).toHaveLength(1);
  verify();
}, windowsTimeout(60_000));

it.each(cases)("%s after the effect but before settlement stays unknown on restart", async kind => {
  const { host, operation, params, verify } = await prepare(kind);
  const id = randomUUID();
  const send = () => host.run(operation, params, host.first, id);
  vi.spyOn(host.ledger, "settle").mockImplementationOnce(() => { throw new Error("cut before settlement"); });
  await expect(send()).rejects.toThrow("cut before settlement");
  verify();
  host.restart();
  expect(await send()).toMatchObject({ ok: false, reason: "outcome-unknown" });
  verify();
}, windowsTimeout(60_000));

it("checks every literal path before restoring any and refuses Design, ignored, nested and unapproved untracked files", async () => {
  const { c, run, consent } = await gitHost();
  c.commitIn(c.path, { "Zeros Design/.zeros-canvas.json": "{}", "Zeros Design/a.txt": "before", ".gitignore": "cache\n" }, "tracked");
  const { indexFingerprint: expectedIndexFingerprint } = await c.status();
  const save = (path: string) => writeFileSync(join(c.path, path), "work");
  const files = (path: string) => ({ paths: [path], expectedDigests: [digest("work")], expectedIndexFingerprint });
  for (const path of ["Zeros Design/a.txt", "shared.txt", "cache", ".env", "notes"]) save(path);
  expect((await run("git.discard", { ...files("shared.txt"), paths: ["shared.txt", "README.md"],
    expectedDigests: [digest("work"), digest("stale")] })).ok).toBe(false);
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toBe("work");
  for (const path of ["Zeros Design", "Zeros Design/a.txt", "notes"])
    expect((await run("git.discard", files(path))).ok, path).toBe(false);
  expect((await run("git.clean", files("notes"))).ok).toBe(false);
  consent();
  mkdirSync(join(c.path, "sub"));
  c.git(join(c.path, "sub"), "init", "-q");
  save("sub/private");
  for (const path of ["shared.txt", ".env", "cache", "sub/private", "Zeros Design/a.txt"]) {
    expect((await run("git.clean", files(path))).ok, path).toBe(false);
    expect(readFileSync(join(c.path, path), "utf8")).toBe("work");
  }
}, windowsTimeout(60_000));

it.each(["git.stageHunk", "git.unstageHunk", "git.discardHunk"])("checks both sides and the applicability of a %s patch", async kind => {
  const { host, operation, params, file } = await prepare(kind);
  const patch = (params as { patch: string }).patch;
  for (const bad of [patch.replace("shared.txt", "../other"), patch + patch.replaceAll("shared.txt", "README.md"),
    patch.replace("base", "stale").replace("changed", "old")]) {
    expect((await host.run(operation, { ...params, patch: bad })).ok, bad).toBe(false);
  }
  expect(readFileSync(file, "utf8")).toBe("changed\n");
  expect((await host.c.status()).indexFingerprint).toBe(params.expectedIndexFingerprint);
}, windowsTimeout(60_000));

it("restores from an exact reviewed commit without erasing other staged work", async () => {
  const { host, operation, params, file } = await prepare("git.restore");
  const { c, run } = host;
  c.git(c.path, "add", "shared.txt");
  const reviewed = { ...params, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect((await run(operation, reviewed)).ok).toBe(false);
  expect((await run(operation, { ...reviewed, staged: false, expectedSource: "0".repeat(40) })).ok).toBe(false);
  expect((await run(operation, { ...reviewed, staged: false })).ok).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("base\n");
  expect(c.git(c.path, "show", ":shared.txt")).toBe("changed");
}, windowsTimeout(60_000));

it("rechecks the file and device consent at dispatch and never lets another device clean", async () => {
  const { c, run, consent, first, other } = await gitHost();
  const file = join(c.path, "extra");
  writeFileSync(file, "work");
  consent();
  const params = { paths: ["extra"], expectedDigests: [digest("work")], expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect(await run("git.clean", params, other)).toMatchObject({ ok: false, error: { code: "untracked-files-not-granted" } });
  for (const change of [() => writeFileSync(file, "new"), () => c.host.hostDb.prepare("DELETE FROM host_device_consents WHERE controller_id=?").run(first.controllerId)]) {
    writeFileSync(file, "work");
    let checks = 0;
    const attempt = c.port.changeCheckout(c.nativeWorkspaceId, "web", { operation: "git.clean", params }, () => {
      if (++checks === 2) change();
      return true;
    }, c.scope);
    await expect(attempt).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
  }
}, windowsTimeout(60_000));

it("restores a historical regular file only into the reviewed absence", async () => {
  const { c, run } = await gitHost();
  c.commitIn(c.path, { "doomed.txt": null }, "remove");
  const params = { paths: ["doomed.txt"], expectedDigests: [null], expectedSource: c.base,
    expectedIndexFingerprint: (await c.status()).indexFingerprint };
  const file = join(c.path, "doomed.txt");
  writeFileSync(file, "other");
  expect((await run("git.restore", params)).ok).toBe(false);
  expect((await run("git.restore", { ...params, expectedDigests: [digest("other")] })).ok).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("other");
  rmSync(file);
  expect(await run("git.restore", params)).toMatchObject({ ok: true });
  expect(readFileSync(file, "utf8")).toBe("doomed\n");
  expect(c.git(c.path, "diff", "--cached", "--name-only")).toBe("doomed.txt");
}, windowsTimeout(60_000));

it("never restores through an ancestor in the index", async () => {
  const { c, run } = await gitHost();
  const expectedSource = c.commitIn(c.path, { "folder/file": "before" }, "nested");
  c.git(c.path, "rm", "-r", "folder");
  c.commitIn(c.path, { folder: "tracked" }, "flat");
  rmSync(join(c.path, "folder"));
  const expectedIndexFingerprint = (await c.status()).indexFingerprint;
  const params = { paths: ["folder/file"], expectedDigests: [null], expectedSource, expectedIndexFingerprint };
  expect((await run("git.restore", params)).ok).toBe(false);
  expect(c.git(c.path, "diff", "--cached", "--name-only")).toBe("");
  expect(existsSync(join(c.path, "folder"))).toBe(false);
}, windowsTimeout(60_000));

it("rejects a missing path restored from another workspace's history", async () => {
  const { c, run } = await gitHost();
  const expectedSource = c.publish({ foreign: "elsewhere" });
  const params = { paths: ["foreign"], expectedDigests: [null], expectedSource, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  expect((await run("git.restore", params)).ok).toBe(false);
  expect(existsSync(join(c.path, "foreign"))).toBe(false);
}, windowsTimeout(60_000));

it("paginates one ordered list across tracked and private-device untracked files", async () => {
  const { c, first, other, consent, adapter } = await gitHost();
  const destination = { kind: "workspace", hostId: first.hostId, workspaceId: c.scope.workspaceId };
  const read = (operation: string, params = {}, principal = first) => adapter.read(principal, { principal, destination, operation, params });
  const paths = Array.from({ length: 199 }, (_, i) => `file-${i}.txt`);
  for (const path of paths) writeFileSync(join(c.path, path), "new");
  c.git(c.path, "add", "--", ...paths);
  const extras = ["! [é] 白.txt", "-next", "z.txt"];
  for (const path of [...extras, ".env", "ignored"]) writeFileSync(join(c.path, path), "extra");
  const ignore = c.git(c.path, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  writeFileSync(ignore, "ignored\n", { flag: "a" });
  const page = { includeUntracked: true, limit: 200, offset: 0 };
  const old = await read("git.status");
  expect(old).toMatchObject({ ok: true, result: { files: expect.objectContaining({ length: 199 }), truncated: false } });
  expect(await read("git.status", page)).toEqual(old);
  consent();
  expect(await read("git.status")).toEqual(old);
  expect(await read("git.status", page, other)).toEqual(old);
  expect(await read("git.status", page)).toMatchObject({ ok: true, result: { files: expect.objectContaining({ length: 199 }), untracked: [extras[0]], truncated: true } });
  expect(await read("git.status", { ...page, offset: 198 })).toMatchObject({ result: { files: expect.objectContaining({ length: 1 }), untracked: extras, truncated: false } });
  expect(await read("git.status", { ...page, offset: 200 })).toMatchObject({ result: { files: [], untracked: extras.slice(1), truncated: false } });
  expect(await read("git.changeCounts")).toMatchObject({ result: { all: 202, uncommitted: 202, staged: 199, unstaged: 3 } });
  expect(await read("git.changeCounts", {}, other)).toMatchObject({ result: { all: 199, uncommitted: 199, staged: 199, unstaged: 0 } });
  expect(await read("checkout.read", { path: extras[0] })).toMatchObject({ result: { text: "extra" } });
  for (const path of [".env", "ignored"]) expect((await read("checkout.read", { path })).ok).toBe(false);
  c.host.hostDb.prepare("DELETE FROM host_device_consents").run();
  expect((await read("checkout.read", { path: extras[0] })).ok).toBe(false);
  expect(await read("git.status", page)).toEqual(old);
}, windowsTimeout(60_000));

it("removes only the single staged addition the device reviewed, while both permissions still hold", async () => {
  const { c, run, consent, other } = await gitHost();
  const path = "- [café] file.txt", file = join(c.path, path);
  const add = () => c.git(c.path, "add", "--", path);
  writeFileSync(file, "first");
  add();
  const review = async (text: string) => ({ staged: true, paths: [path], expectedDigests: [digest(text)],
    expectedIndexFingerprint: (await c.status()).indexFingerprint });
  const old = await review("first");
  consent();
  expect((await run("git.clean", old, other)).ok).toBe(false);
  expect((await run("git.clean", { paths: old.paths, expectedDigests: old.expectedDigests, expectedIndexFingerprint: old.expectedIndexFingerprint })).ok).toBe(false);
  writeFileSync(file, "later");
  expect((await run("git.clean", old)).ok).toBe(false);
  expect(c.git(c.path, "show", ":" + path)).toBe("first");
  add();
  writeFileSync(file, "first");
  expect((await run("git.clean", old)).ok).toBe(false);
  expect(c.git(c.path, "show", ":" + path)).toBe("later");
  expect(readFileSync(file, "utf8")).toBe("first");
  const latest = await review("first");
  c.host.hostDb.prepare("DELETE FROM host_device_consents").run();
  expect(await run("git.clean", latest)).toMatchObject({ ok: false, error: { code: "untracked-files-not-granted" } });
  consent();
  expect(await run("git.clean", { ...latest, paths: ["shared.txt"], expectedDigests: [digest("base\n")] })).toMatchObject({ ok: false });
  const outcome = await run("git.clean", latest);
  expect(outcome).toMatchObject({ ok: true, result: { removed: [path] } });
  expect(existsSync(file)).toBe(false);
  expect(c.git(c.path, "diff", "--cached", "--name-only")).toBe("");
}, windowsTimeout(60_000));
