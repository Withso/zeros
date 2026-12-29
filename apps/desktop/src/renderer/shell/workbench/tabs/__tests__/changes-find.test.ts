import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { gitDiff } from "@/renderer/platform/git";
import { resetWorkspaceFileDataCacheForTests } from "../../../workspace-file-data-cache";
import { changesDiffDataKey, loadChangesDiffData, peekChangesDiffData, resetChangesDiffDataForTests } from "../changes-diff-data";
import { ChangesFind, type ChangesFindSource } from "../changes-find";
import { parseUnifiedDiffFiles, type ChangedFile } from "../changes-parse";

vi.mock("@/renderer/platform/git", () => ({ gitDiff: vi.fn() }));

const scans: ChangesFind[] = [];
afterEach(() => {
  for (const scan of scans.splice(0)) scan.dispose();
  vi.useRealTimers();
  resetChangesDiffDataForTests();
  resetWorkspaceFileDataCacheForTests();
  vi.mocked(gitDiff).mockReset();
});

function source(files: ChangedFile[], cwd = "/personal"): ChangesFindSource {
  return { files, cwd, layout: "unified", refreshKey: 0, queryForFile: file => ({ workspaceId: cwd, path: file.path }) };
}

function start(input: ChangesFindSource) {
  const reveal = vi.fn();
  const report = vi.fn();
  const scan = new ChangesFind(input, report, reveal);
  scans.push(scan);
  return { scan, reveal, result: () => report.mock.lastCall?.[0], report };
}

it("counts only real git diff -U3 hunk text once in either layout", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "changes-find-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
    const write = (path: string, contents: string) => writeFileSync(join(cwd, path), contents);
    git("init", "-q");
    const prefix = "needle hidden\r\n" + "abc\r\n".repeat(5) + "needle context\r\n";
    write("windows", prefix + "Needle removed\r\n");
    write("old", "same\n".repeat(8) + "needle old");
    write("gone", "needle gone");
    git("add", ".");
    const tree = git("write-tree").trim();
    write("windows", prefix + "needle needle added\r\n");
    git("mv", "old", "renamed");
    write("renamed", "same\n".repeat(8) + "needle new");
    rmSync(join(cwd, "gone"));
    write("needle-new", "++ Needle new file\n[a.$] Café");
    for (let i = 0; i < 36; i++) write(`sample-${i}`, `unrelated ${i}\n`);
    git("add", "-A");
    const patch = git("diff", "--cached", "--no-color", "-M", "-U3", tree);
    expect(patch).toContain("rename to renamed");
    expect(patch).toContain("\\ No newline at end of file");
    expect(patch).toContain("needle context\r\n");
    const expected = patch.split(/^diff --git /m).flatMap(section => section.split(/^@@ .*@@.*\n/m).slice(1))
      .flatMap(hunk => hunk.split("\n").filter(line => /^[ +\-]/.test(line))).join("\n").match(/needle/gi)!.length;
    expect(expected).toBe(8);
    const files = parseUnifiedDiffFiles(patch);
    expect(files).toHaveLength(40);
    for (const layout of ["split", "unified"] as const) {
      const { scan, result, reveal } = start({ ...source(files), layout });
      scan.find("needle");
      await vi.waitFor(() => expect(result()).toMatchObject({ total: expected, position: 1, searching: false, skipped: 0 }));
      scan.step(-1);
      expect(result().position).toBe(expected);
      scan.step(1);
      expect(reveal.mock.lastCall?.[0]).toEqual(reveal.mock.calls[0][0]);
      scan.find("[a.$] café");
      await vi.waitFor(() => expect(result().total).toBe(1));
      scan.find("hidden");
      await vi.waitFor(() => expect(result().total).toBe(0));
    }
    expect(gitDiff).not.toHaveBeenCalled();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function patch(path: string, text = "needle") {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+${text}\n`;
}
const lazy = (path: string): ChangedFile => ({ path, status: "modified", additions: 1, deletions: 1, binary: false, patch: "" });
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

it.each(["/personal", "/organization", cloud, cloud.replace("cloud:", "remote:")])("shares the view read and skips inaccessible files in %s", async cwd => {
  const input = source([lazy("a"), lazy("b"), lazy("c"), { ...lazy("d"), binary: true }, { ...lazy("e"), tooLarge: true }], cwd);
  vi.mocked(gitDiff).mockImplementation(async ({ filePath }) => {
    if (filePath === "b") throw new Error("diff is larger than 8 MB");
    if (filePath === "c") throw new Error("unavailable");
    return { hunks: [], patch: patch(filePath!) };
  });
  const file = input.files[0];
  const query = input.queryForFile(file);
  const view = loadChangesDiffData(changesDiffDataKey(query, file, 0, "patch"), query, file, cwd, "patch");
  const { scan, result } = start(input);
  scan.find("needle");
  await view;
  await vi.waitFor(() => expect(result()).toMatchObject({ total: 1, skipped: 4, searching: false }));
  expect(gitDiff).toHaveBeenCalledTimes(3);
});

it("keeps the first card warm through 200 reads and another letter", async () => {
  const input = source(Array.from({ length: 200 }, (_, i) => lazy(String(i))));
  vi.mocked(gitDiff).mockImplementation(async ({ filePath }) => ({ hunks: [], patch: patch(filePath!) }));
  const { scan, result } = start(input);
  scan.find("need");
  await vi.waitFor(() => expect(result().total).toBe(200));
  const first = input.files[0];
  const last = input.files[199];
  expect(peekChangesDiffData(changesDiffDataKey(input.queryForFile(last), last, 0, "patch"))?.fileDiff).toBeDefined();
  expect(peekChangesDiffData(changesDiffDataKey(input.queryForFile(first), first, 0, "patch"))?.fileDiff).toBeDefined();
  scan.find("needle");
  await vi.waitFor(() => expect(result().searching).toBe(false));
  expect(gitDiff).toHaveBeenCalledTimes(200);
});

it("stops scheduling reads and ignores late replies on close", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(gitDiff).mockImplementation(async ({ filePath }) => {
    await gate;
    return { hunks: [], patch: patch(filePath!) };
  });
  const { scan, reveal, result } = start(source(Array.from({ length: 30 }, (_, i) => lazy(String(i)))));
  scan.find("needle");
  await vi.waitFor(() => expect(gitDiff).toHaveBeenCalled());
  expect(result().searching).toBe(true);
  scan.dispose();
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(vi.mocked(gitDiff).mock.calls.length).toBeLessThanOrEqual(4);
  expect(reveal).not.toHaveBeenCalled();
});

it("coalesces refreshes, keeping the same occurrence without navigating", async () => {
  vi.useFakeTimers();
  const input = source(parseUnifiedDiffFiles(patch("a") + patch("b", "needle needle")));
  const { scan, result, reveal } = start(input);
  scan.find("needle");
  await vi.advanceTimersByTimeAsync(10);
  scan.step(-1);
  expect(result().position).toBe(3);
  for (let i = 0; i < 5; i++) {
    scan.update(source(parseUnifiedDiffFiles(patch("a", "needle ".repeat(i + 2)) + patch("b", "needle needle"))));
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(result().total).toBe(3);
  await vi.advanceTimersByTimeAsync(600);
  expect(result()).toMatchObject({ position: 8, total: 8 });
  expect(reveal).toHaveBeenCalledTimes(2);
});

it("reveals the first hit after a removed file even if earlier match counts changed", async () => {
  vi.useFakeTimers();
  const { scan, result, reveal } = start(source(parseUnifiedDiffFiles(
    patch("a") + patch("b", "needle needle") + patch("c", "needle needle"),
  )));
  scan.find("needle");
  await vi.advanceTimersByTimeAsync(10);
  scan.step(1);
  scan.step(1);
  expect(scan.current).toMatchObject({ id: "b", occurrence: 1 });
  scan.update(source(parseUnifiedDiffFiles(patch("a", "needle needle needle") + patch("c", "needle needle"))));
  await vi.advanceTimersByTimeAsync(1010);
  expect(result()).toMatchObject({ position: 4, total: 5 });
  expect(reveal.mock.lastCall?.[0]).toMatchObject({ id: "c", occurrence: 0 });
});

it("does not start queued search reads after the bar closes", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(gitDiff).mockImplementation(async ({ filePath }) => {
    await held;
    return { hunks: [], patch: patch(filePath!) };
  });
  const input = source([lazy("queued")]);
  const foreground = Array.from({ length: 4 }, (_, i) => {
    const file = lazy(String(i));
    const query = input.queryForFile(file);
    return loadChangesDiffData(changesDiffDataKey(query, file, 0, "patch"), query, file, input.cwd, "patch");
  });
  await vi.waitFor(() => expect(gitDiff).toHaveBeenCalledTimes(4));
  const { scan } = start(input);
  scan.find("needle");
  await new Promise(resolve => setTimeout(resolve, 5));
  scan.dispose();
  release();
  await Promise.all(foreground);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(gitDiff).toHaveBeenCalledTimes(4);
});

it("finishes a queued read the viewer joins even when find closes", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(gitDiff).mockImplementation(async ({ filePath }) => {
    await held;
    return { hunks: [], patch: patch(filePath!) };
  });
  const input = source([lazy("queued")]);
  const load = (file: ChangedFile) => {
    const query = input.queryForFile(file);
    return loadChangesDiffData(changesDiffDataKey(query, file, 0, "patch"), query, file, input.cwd, "patch");
  };
  const foreground = Array.from({ length: 4 }, (_, i) => load(lazy(String(i))));
  await vi.waitFor(() => expect(gitDiff).toHaveBeenCalledTimes(4));
  const { scan } = start(input);
  scan.find("needle");
  const joined = load(input.files[0]);
  scan.dispose();
  release();
  await Promise.all(foreground);
  expect((await joined).fileDiff?.additionLines).toEqual(["needle\n"]);
  expect(gitDiff).toHaveBeenCalledTimes(5);
});

it("rejects a late read from the previous list and keeps the query", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(gitDiff).mockImplementation(async () => {
    await held;
    return { hunks: [], patch: patch("old", "needle needle") };
  });
  const { scan, result, reveal } = start(source([lazy("old")]));
  scan.find("needle");
  await vi.advanceTimersByTimeAsync(50);
  scan.update(source(parseUnifiedDiffFiles(patch("new"))));
  release();
  await vi.advanceTimersByTimeAsync(1100);
  expect(result()).toMatchObject({ total: 1, searching: false });
  expect(scan.current?.id).toBe("new");
  expect(reveal).not.toHaveBeenCalled();
});

it("wraps backwards only after the last file has been counted", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(gitDiff).mockImplementation(async () => {
    await held;
    return { hunks: [], patch: patch("last") };
  });
  const { scan, result, reveal } = start(source([...parseUnifiedDiffFiles(patch("first", "needle needle")), lazy("last")]));
  scan.find("needle");
  await vi.waitFor(() => expect(result()).toMatchObject({ total: 2, searching: true }));
  scan.step(-1);
  expect(result().position).toBe(1);
  release();
  await vi.waitFor(() => expect(result()).toMatchObject({ position: 3, total: 3, searching: false }));
  expect(reveal.mock.lastCall?.[0].id).toBe("last");
});

it("finishes a slow recount with no hits before starting the latest queued edit", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(gitDiff).mockImplementation(async ({filePath}) => {
    if (filePath === "empty") await held;
    return { hunks: [], patch: patch(filePath!, filePath === "empty" ? "gone" : "needle needle") };
  });
  const { scan, result, reveal } = start(source(parseUnifiedDiffFiles(patch("initial"))));
  scan.find("needle");
  await vi.advanceTimersByTimeAsync(10);
  expect(result().total).toBe(1);
  scan.update(source([lazy("empty")]));
  await vi.advanceTimersByTimeAsync(1000);
  for (const name of ["middle", "latest"]) {
    scan.update(source([lazy(name)]));
    await vi.advanceTimersByTimeAsync(350);
  }
  release();
  await vi.advanceTimersByTimeAsync(1);
  expect(result()).toMatchObject({ total: 0, position: 0, more: false, searching: false });
  scan.step(1);
  expect(reveal).toHaveBeenCalledTimes(1);
  expect(gitDiff).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(300);
  expect(scan.current?.id).toBe("latest");
  expect(result().total).toBe(2);
  expect(gitDiff).toHaveBeenCalledTimes(2);
});

it("does not restart a running count even after an entire refresh interval", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(gitDiff).mockImplementation(async ({filePath}) => {
    if (filePath === "first") await held;
    return { hunks: [], patch: patch(filePath!) };
  });
  const { scan, result } = start(source([lazy("first")]));
  scan.find("needle");
  await vi.advanceTimersByTimeAsync(550);
  scan.update(source([lazy("second")]));
  await vi.advanceTimersByTimeAsync(550);
  scan.update(source([lazy("last")]));
  expect(gitDiff).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(10);
  expect(gitDiff).toHaveBeenCalledTimes(2);
  expect(result()).toMatchObject({ total: 1, searching: false });
  expect(scan.current?.id).toBe("last");
});
