import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BackgroundTasksUpdate } from "@zeros/protocol/agent-events";
import { OpenCodeBackgroundCommands } from "../background-commands";

let root: string;
let file: string;
let shells: OpenCodeBackgroundCommands;
let changes: BackgroundTasksUpdate[];
const row = (parent: number, start = "first") => ({ parent, start, group: 1 });
const processes = new Map<number, ReturnType<typeof row>>();
const scan = vi.fn(async () => processes);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "shell-test-"));
  const folder = join(root, "opencode", "shell", "a".repeat(40));
  await mkdir(folder, { recursive: true });
  file = join(folder, "sh_test.out");
  await writeFile(file, "listening");
  processes.clear();
  processes.set(10, row(1));
  processes.set(11, row(10));
  processes.set(12, row(11));
  changes = [];
  shells = new OpenCodeBackgroundCommands({ pid: 10, env: { XDG_DATA_HOME: root },
    changed: update => changes.push(update), processes: scan });
});
afterEach(async () => {
  processes.clear();
  await shells.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function announce(output = file, pid = 12) {
  shells.observe("tool", { name: "shell", status: "in_progress", rawInput: { command: "npm run dev", timeout: 500 } });
  shells.observe("tool", { name: "shell", status: "completed",
    rawOutput: { metadata: { status: "running", shellID: "sh_test", pid } },
    content: [{ type: "content", content: { type: "text", text: "Output is streaming to: " + output } }] });
}

it("recognizes timeout detachment, reads a bounded tail and follows a natural exit without a completion event", async () => {
  await writeFile(file, "x".repeat(70_000) + "ready");
  announce();
  expect(shells.hasWork).toBe(true);
  await vi.waitFor(() => expect(changes.at(-1)?.tasks[0]?.canOpen).toBe(true));
  const { taskId } = changes.at(-1)!.tasks[0]!;
  expect(await shells.output(taskId)).toMatchObject({ totalBytes: 70005, truncated: true, output: expect.stringMatching(/ready$/) });
  scan.mockRejectedValueOnce(new Error("unavailable"));
  await shells.look();
  expect(shells.hasWork).toBe(true);
  expect(changes.at(-1)?.tasks[0]?.canStop).toBe(false);
  await shells.look();
  expect(changes.at(-1)?.tasks[0]?.canStop).toBe(true);
  processes.delete(12);
  await shells.look();
  expect(shells.hasWork).toBe(false);
  expect(changes.at(-1)?.tasks).toEqual([]);
  expect((await shells.output(taskId)).output.endsWith("ready")).toBe(true);
});

it.each(["pid reuse", "different parent"])("never signals a process after %s", async reason => {
  const signal = vi.spyOn(process, "kill").mockReturnValue(true);
  announce();
  await vi.waitFor(() => expect(changes.at(-1)?.tasks).toHaveLength(1));
  const task = changes.at(-1)!.tasks[0]!;
  expect(task.canStop).toBe(true);
  if (reason === "pid reuse") processes.set(12, row(11, "new"));
  if (reason === "different parent") processes.set(12, row(1));
  await shells.stop(task.taskId).catch(() => {});
  expect(signal).not.toHaveBeenCalled();
  if (reason === "pid reuse") expect(shells.hasWork).toBe(false);
});

it.each(["outside", "symlink", "another shell", "replaced"])("refuses a file %s the verified command", async reason => {
  const other = join(root, "other.out");
  await writeFile(other, "other");
  if (reason === "symlink") { await rm(file); await symlink(other, file); }
  if (reason === "another shell") await writeFile(file.replace("sh_test", "sh_other"), "other");
  announce(reason === "outside" ? other : reason === "another shell" ? file.replace("sh_test", "sh_other") : file);
  await vi.waitFor(() => expect(changes.at(-1)?.tasks).toHaveLength(1));
  const task = changes.at(-1)!.tasks[0]!;
  expect(task.canOpen).toBe(reason === "replaced");
  if (reason === "replaced") await rename(other, file);
  await expect(shells.output(task.taskId)).rejects.toThrow("output");
  expect(changes.at(-1)?.tasks[0]).toMatchObject({ canOpen: false, canStop: true });
});

it("keeps the running row if Stop fails to look up its owner, and releases the duplicate click", async () => {
  const signal = vi.spyOn(process, "kill").mockReturnValue(true);
  announce();
  await vi.waitFor(() => expect(changes.at(-1)?.tasks[0]?.canStop).toBe(true));
  const id = changes.at(-1)!.tasks[0]!.taskId;
  scan.mockRejectedValueOnce(new Error("unavailable"));
  const results = await Promise.allSettled([shells.stop(id), shells.stop(id)]);
  expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
  expect(signal).not.toHaveBeenCalled();
  expect(shells.hasWork).toBe(true);
  processes.delete(12);
  await shells.stop(id);
  expect(shells.hasWork).toBe(false);
  expect(changes.at(-1)?.stoppedTaskIds).toBeUndefined();
  expect(signal).not.toHaveBeenCalled();
});

it("ignores text-only results, other tools and invalid identifiers", () => {
  const result = { status: "completed", rawOutput: { metadata: { status: "running", shellID: "sh_test", pid: 12 } } };
  shells.observe("tool", { name: "shell", status: "in_progress", rawInput: { command: "npm run dev" } });
  shells.observe("tool", { name: "shell", status: "completed", content: [{ text: "PID: 12" }] });
  shells.observe("read", { ...result, name: "read", rawInput: { command: "npm run dev" } });
  shells.observe("tool", { name: "shell", status: "completed", rawInput: { command: "test" },
    rawOutput: { metadata: { status: "running", shellID: "sh_test" } } });
  announce(file, -12);
  expect(shells.hasWork).toBe(false);
});

it("does not publish a pending process read after close", async () => {
  let release!: () => void;
  scan.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return processes; });
  const signal = vi.spyOn(process, "kill").mockImplementation(pid => { processes.delete(pid); return true; });
  announce();
  const closing = shells.close();
  release();
  await closing;
  expect(signal).toHaveBeenCalledWith(12, "SIGTERM");
  expect(changes.some(update => update.tasks.length)).toBe(false);
});

it.each(["unrelated", "gone", "unreadable"])("never publishes a shell on an %s first observation", async reason => {
  if (reason === "unrelated") processes.set(12, row(1));
  if (reason === "gone") processes.delete(12);
  if (reason === "unreadable") scan.mockRejectedValueOnce(new Error("unavailable"));
  announce();
  await shells.look();
  expect(changes.flatMap(change => change.tasks)).toEqual([]);
});

it("keeps a new process under a reused shell id separate from the old Stop and output", async () => {
  announce();
  await vi.waitFor(() => expect(changes.at(-1)?.tasks[0]?.canOpen).toBe(true));
  const first = changes.at(-1)!.tasks[0]!;
  processes.delete(12);
  await shells.look();
  processes.set(17, row(10, "later"));
  await writeFile(file, "new run");
  announce(file, 17);
  await shells.look();
  const next = changes.at(-1)!.tasks[0];
  expect(next?.canStop).toBe(true);
  expect(next?.taskId).not.toBe(first.taskId);
  await shells.stop(first.taskId);
  expect(changes.at(-1)?.tasks).toEqual([next]);
  await expect(shells.output(first.taskId)).rejects.toThrow("output");
  await vi.waitFor(() => expect(changes.at(-1)?.tasks[0]?.canOpen).toBe(true));
  expect((await shells.output(next!.taskId)).output).toBe("new run");
});

it("does not duplicate a repeated result and accepts a new start with the same pid", async () => {
  announce();
  await shells.look();
  const first = changes.at(-1)?.tasks[0]?.taskId;
  announce();
  await shells.look();
  expect(changes.at(-1)?.tasks.map(t => t.taskId)).toEqual([first]);
  processes.set(12, row(11, "second"));
  announce();
  await shells.look();
  expect(changes.at(-1)?.tasks).toHaveLength(1);
  expect(changes.at(-1)?.tasks[0]?.taskId).not.toBe(first);
});

it("shares initial and periodic process tables across chats", async () => {
  vi.useFakeTimers();
  const other = new OpenCodeBackgroundCommands({ pid: 10, env: {}, changed: () => {}, processes: scan });
  try {
    scan.mockClear();
    announce();
    other.observe("second", { name: "shell", status: "completed", rawInput: { command: "test" },
      rawOutput: { metadata: { status: "running", shellID: "sh_second", pid: 11 } } });
    expect(scan).toHaveBeenCalledOnce();
    await Promise.all([shells.look(), other.look()]);
    scan.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scan).toHaveBeenCalledOnce();
  } finally {
    processes.clear();
    await other.close();
  }
});

it("ends the verified tree after the provider exits but never touches a reused pid", async () => {
  processes.set(14, row(12));
  const signal = vi.spyOn(process, "kill").mockImplementation(pid => { processes.delete(pid); return true; });
  announce();
  announce(file, 11);
  await shells.look();
  processes.delete(10);
  processes.set(12, row(1));
  processes.set(11, row(1, "replacement"));
  await shells.close();
  expect(signal.mock.calls.map(([pid]) => pid).sort()).toEqual([12, 14]);
  expect(changes.at(-1)?.tasks).toEqual([]);
});
