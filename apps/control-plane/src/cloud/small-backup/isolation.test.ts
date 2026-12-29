import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { captureSmallBackup } from "./capture.js";
import { fixture, git } from "./fixture.test-helper.js";
import { restoreBranches, restoreEdits } from "./restore.js";

function edited() {
  const f = fixture();
  writeFileSync(join(f.main, "file"), "ordinary edit");
  const recover = async (save: Awaited<ReturnType<typeof captureSmallBackup>>, branch = "main") => {
    const target = f.fresh("restored-" + branch);
    await restoreEdits(await restoreBranches(save, f.source.id, target), "recovered/" + branch);
    if (branch === "main") expect(readFileSync(join(target, "file"), "utf8")).toBe("ordinary edit");
    return target;
  };
  return { ...f, recover };
}

it("names a removed linked worktree without losing the main folder", async () => {
  const { second, source, recover } = edited();
  rmSync(second, { recursive: true });
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toContainEqual(expect.objectContaining({ tree: "topic", reason: "missing" }));
  await recover(save);
});

it("accepts a verified sibling in tmp and reads through leftover Git locks", async () => {
  const { main, second, source, recover } = edited();
  writeFileSync(join(second, "file"), "linked edit");
  for (const folder of [main, second]) writeFileSync(join(git(folder, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
  const save = await captureSmallBackup([{ ...source, workspaceRoot: main }]);
  expect(save.omitted).toEqual([]);
  await recover(save);
  expect(readFileSync(join(await recover(save, "topic"), "file"), "utf8")).toBe("linked edit");
});

it("escapes an invalid filename without interpreting it as a different valid path", async () => {
  const { main, source, recover } = edited();
  writeFileSync(Buffer.concat([Buffer.from(main + "/bad-"), Buffer.from([0xff])]), "excluded");
  writeFileSync(join(main, "bad-�"), "kept");
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toContainEqual({ repository: "repo", tree: "main", path: "bad-\\xff", reason: "encoding" });
  expect(readFileSync(join(await recover(save), "bad-�"), "utf8")).toBe("kept");
});

it("keeps the readable repository of a project if another checkout is gone", async () => {
  const { source, recover } = edited();
  const other = fixture();
  rmSync(other.main, { recursive: true });
  const missing = { ...other.source, id: "other" };
  const save = await captureSmallBackup([missing, source]);
  expect(save.omitted.some(o => o.repository === "other")).toBe(true);
  await recover(save);
  await expect(captureSmallBackup([missing])).rejects.toThrow("backup_inconsistent");
});

it("keeps symbolic link text even for an external or missing target, without capturing target bytes", async () => {
  const { main, second, source, root, recover } = edited();
  writeFileSync(join(root, "external"), "never include this content");
  symlinkSync("../external", join(main, ".env"));
  symlinkSync("../main/.env", join(second, ".env"));
  symlinkSync("missing", join(second, "broken"));
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toEqual([]);
  expect(save.repositories[0]?.trees[0]?.edits.find(e => e.path === ".env")?.file?.kind).toBe("link");
  expect([...save.data.values()].some(p => p.bytes.includes("never include this content"))).toBe(false);
  const first = await recover(save);
  const linked = await recover(save, "topic");
  expect(readlinkSync(join(first, ".env"))).toBe("../external");
  expect(readlinkSync(join(linked, ".env"))).toBe("../main/.env");
  expect(readlinkSync(join(linked, "broken"))).toBe("missing");
});

it("flattens local commits over the verified base when an oversized object is in history", async () => {
  const { main, source, recover } = edited();
  writeFileSync(join(main, "large"), Buffer.alloc(6_000_000));
  writeFileSync(join(main, "beside"), "small committed bytes");
  git(main, "add", "large", "beside");
  git(main, "commit", "-qm", "with large file");
  git(main, "rm", "-q", "removed");
  git(main, "commit", "-qm", "remove another file");
  writeFileSync(join(main, "new"), "also untracked");
  const save = await captureSmallBackup([source]);
  expect(save.omitted.some(o => o.reason === "history" && o.tree === "main")).toBe(true);
  const target = await recover(save);
  expect(git(target, "rev-parse", "HEAD")).toBe(source.bases[0]);
  expect(readFileSync(join(target, "beside"), "utf8")).toBe("small committed bytes");
  expect(readFileSync(join(target, "new"), "utf8")).toBe("also untracked");
  expect(git(target, "ls-files", "removed", "large")).toBe("");
});

it("detects excluded content introduced in a merge, without losing a neighboring edit", async () => {
  const { main, source, recover } = edited();
  git(main, "switch", "-qc", "topic-diverged");
  git(main, "commit", "--allow-empty", "-qm", "fork");
  git(main, "switch", "-q", "main");
  git(main, "commit", "--allow-empty", "-qm", "before");
  git(main, "merge", "--no-commit", "--no-ff", "topic-diverged");
  mkdirSync(join(main, ".context/drive"), { recursive: true });
  writeFileSync(join(main, ".context/drive/private"), "excluded content");
  git(main, "add", "-f", ".context/drive/private");
  git(main, "commit", "-qm", "merge");
  git(main, "rm", "-q", ".context/drive/private");
  git(main, "commit", "-qm", "later");
  const save = await captureSmallBackup([source]);
  expect(save.omitted.some(o => o.reason === "drive")).toBe(true);
  expect([...save.data.values()].some(p => p.bytes.includes("excluded content"))).toBe(false);
  await recover(save);
});

it("leaves only the moving tree out after two inconsistent reads", async () => {
  const { second, source, recover } = edited();
  writeFileSync(join(second, "file"), "moving");
  const files = await import("./files.js");
  const original = files.readFile;
  let edits = 0;
  const read = vi.spyOn(files, "readFile").mockImplementation((root, path, info) => {
    const bytes = original(root, path, info);
    if (root === second) writeFileSync(join(second, path), "moving" + ++edits);
    return bytes;
  });
  try {
    const save = await captureSmallBackup([source]);
    expect(edits).toBe(2);
    expect(save.omitted.some(o => o.tree === "topic" && o.reason === "unstable")).toBe(true);
    expect([...save.data.values()].some(p => p.bytes.includes("moving"))).toBe(false);
    await recover(save);
  } finally { read.mockRestore(); }
});

it("finishes with the verified main tree when the collection budget runs out on the next tree", async () => {
  const { second, source, recover } = edited();
  writeFileSync(join(second, "file"), "too late");
  const files = await import("./files.js");
  const original = files.readFile, budget = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms < 15_000 ? budget.signal : new AbortController().signal);
  const read = vi.spyOn(files, "readFile").mockImplementation((root, path, info) => {
    if (root === second) budget.abort();
    return original(root, path, info);
  });
  try {
    const save = await captureSmallBackup([source]);
    expect(save.omitted.some(o => o.tree === "topic" && o.reason === "timeout")).toBe(true);
    expect([...save.data.values()].some(p => p.bytes.includes("too late"))).toBe(false);
    await recover(save);
  } finally { read.mockRestore(); timer.mockRestore(); }
});

it("keeps 500 local commits without a full tree walk per commit", async () => {
  const { main, source, base } = edited();
  const commits = Array.from({ length: 500 }, (_, i) => [
    "commit refs/heads/history", "committer Fixture <test@example.invalid> " + (1700000000 + i) + " +0000", "data 1", "x",
    ...(i === 0 ? ["from " + base] : []), "M 100644 inline value", "data " + String(i).length, String(i), "",
  ].join("\n")).join("");
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd: main, input: commits, stdio: "pipe", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" },
  });
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toEqual([]);
  expect([...save.data.values()].filter(p => p.type === "commit")).toHaveLength(500);
  expect(save.repositories[0]?.branches).toContainEqual(["history", git(main, "rev-parse", "history")]);
});

it("keeps edits from an oversized branch even when no checkout points to it", async () => {
  const { main, source, recover } = edited();
  git(main, "switch", "-qc", "other");
  writeFileSync(join(main, "large"), Buffer.alloc(6_000_000));
  writeFileSync(join(main, "small"), "from the branch");
  git(main, "add", "large", "small");
  git(main, "commit", "-qm", "both");
  git(main, "switch", "-q", "main");
  const save = await captureSmallBackup([source]);
  await recover(save);
  const target = await recover(save, "other");
  expect(readFileSync(join(target, "small"), "utf8")).toBe("from the branch");
  expect(git(target, "ls-files", "large")).toBe("");
});

it("preserves good project files around a name that cannot be represented", async () => {
  const { source, recover, root } = edited();
  mkdirSync(join(root, ".context"));
  writeFileSync(join(root, ".context", "good"), "project");
  writeFileSync(Buffer.concat([Buffer.from(root + "/.context/"), Buffer.from([0xfe])]), "excluded");
  const save = await captureSmallBackup([source], { projectRoot: root });
  expect(save.project.map(item => item.path)).toEqual([".context/good"]);
  expect(save.omitted.map(o => o.path)).toEqual([".context/\\xfe"]);
  await recover(save);
});

it("keeps a neighboring edit when a regular file can be listed but cannot be read", async () => {
  const { main, source, recover } = edited();
  writeFileSync(join(main, "unreadable"), "skip");
  const files = await import("./files.js"), original = files.readFile;
  const read = vi.spyOn(files, "readFile").mockImplementation((root, path, info) => {
    if (path === "unreadable") throw new Error("fixture read failure");
    return original(root, path, info);
  });
  try {
    const save = await captureSmallBackup([source]);
    expect(save.omitted).toContainEqual({ repository: "repo", tree: "main", path: "unreadable", reason: "unreadable" });
    await recover(save);
  } finally { read.mockRestore(); }
});
