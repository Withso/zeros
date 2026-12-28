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
  shells.close();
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

it.each(["pid reuse", "different parent", "unrelated process"])("never signals a process after %s", async reason => {
  const signal = vi.spyOn(process, "kill").mockReturnValue(true);
  if (reason === "unrelated process") processes.set(12, row(1));
  announce();
  await vi.waitFor(() => expect(changes.at(-1)?.tasks).toHaveLength(1));
  const task = changes.at(-1)!.tasks[0]!;
  expect(task.canStop).toBe(reason !== "unrelated process");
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
  announce(file, -12);
  expect(shells.hasWork).toBe(false);
});

it("does not publish a pending process read after close", async () => {
  let release!: () => void;
  scan.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return processes; });
  announce();
  shells.close();
  release();
  await shells.look();
  expect(changes.some(update => update.tasks.length)).toBe(false);
});
