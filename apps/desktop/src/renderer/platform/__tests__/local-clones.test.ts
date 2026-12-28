import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workspaceClone, workspaceCloneCancel } from "../../../../electron/ipc/commands/git";
import { installLocalClones } from "../../../../electron/ipc/commands/local-clones";
import { resetQuitBarrierForTests, resumeAfterAbortedQuit, runQuitSteps } from "../../../../electron/quit-barrier";
import * as git from "../../../engine/git/git-exec";

const url = "https://example.test/maps.git";
const send = vi.fn();
const context = { sender: { send, isDestroyed: () => false } } as unknown as Parameters<typeof workspaceClone>[1];
let parentFolder: string;
let power: EventEmitter;
beforeEach(async () => {
  parentFolder = await mkdtemp(join(tmpdir(), "ipc-clone-"));
  power = new EventEmitter();
  installLocalClones(join(parentFolder, "records"), power as Parameters<typeof installLocalClones>[1]);
  send.mockClear();
});
afterEach(async () => {
  resumeAfterAbortedQuit();
  resetQuitBarrierForTests();
  vi.restoreAllMocks();
  await rm(parentFolder, { recursive: true, force: true });
});

function waitForAbort() {
  return vi.spyOn(git, "runGit").mockImplementation(async (_cwd, _args, options) => {
    options?.onProgress?.("private data\nReceiving objects: 42% (42/100)\r");
    return new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(new Error("stopped")));
    });
  });
}

it("joins aliases for one destination, forwards only figures and accepts Cancel only from the sender", async () => {
  const run = waitForAbort();
  const alias = join(parentFolder, "alias");
  await symlink(parentFolder, alias);
  const first = Promise.resolve(workspaceClone({ url, parentFolder, id: "first" }, context)).catch(error => error);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const next = workspaceClone({ url, parentFolder: alias, id: "second" }, context);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenLastCalledWith("zeros:event", { name: "workspace-clone-progress",
    payload: { id: "second", progress: { stage: "receiving", percent: 42 } } });
  expect(run).toHaveBeenCalledTimes(1);
  await workspaceCloneCancel({ id: "second" }, { ...context, sender: new Proxy(context.sender, {}) });
  expect(run.mock.calls[0][2]?.signal?.aborted).toBe(false);
  expect(await first).toMatchObject({ code: "CLONE_CANCELLED" });
  const done = expect(next).rejects.toMatchObject({ code: "CLONE_CANCELLED" });
  await workspaceCloneCancel({ id: "second" }, context);
  await done;
  expect(await readdir(join(parentFolder, "records"))).toEqual([]);
});

it("stops a clone on quit and waits for its staging directory to go away", async () => {
  waitForAbort();
  const done = expect(workspaceClone({ url, parentFolder, id: "quit" }, context)).rejects.toMatchObject({ code: "CLONE_CANCELLED" });
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  await runQuitSteps();
  expect(await readdir(parentFolder)).toEqual(["records"]);
  await done;
});

it.each([
  ["ENOSPC", "CLONE_DISK_FULL"], ["EACCES", "CLONE_PERMISSION"], ["EPERM", "CLONE_PERMISSION"],
])("reports %s without exposing local paths", async (code, expected) => {
  vi.spyOn(git, "runGit").mockRejectedValue(Object.assign(new Error("/private/path"), { code }));
  await expect(workspaceClone({ url, parentFolder, id: code }, context)).rejects.toMatchObject({
    message: "Could not clone repository.", code: expected,
  });
});

it("keeps filesystem errors and raw output out of the clone response", async () => {
  vi.spyOn(git, "runGit").mockRejectedValue(new Error("ENOSPC /private/example"));
  await expect(workspaceClone({ url, parentFolder, id: "full" }, context)).rejects.toMatchObject({
    message: "Could not clone repository.", code: "GIT_COMMAND_FAILED",
  });
  expect(await readdir(parentFolder)).toEqual(["records"]);
});

it("hands the one clone to the second window for the same real destination", async () => {
  const run = waitForAbort();
  const alias = join(parentFolder, "other-path");
  await symlink(parentFolder, alias);
  const other = { sender: { send: vi.fn(), isDestroyed: () => false } } as unknown as typeof context;
  const first = Promise.resolve(workspaceClone({ url, parentFolder, id: "a" }, context)).catch(error => error);
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  const second = Promise.resolve(workspaceClone({ url, parentFolder: alias, id: "b" }, other)).catch(error => error);
  await vi.waitFor(() => expect(other.sender.send).toHaveBeenCalled());
  expect(await first).toMatchObject({ code: "CLONE_CANCELLED" });
  expect(run).toHaveBeenCalledTimes(1);
  run.mock.calls[0][2]?.onProgress?.("Receiving objects: 75% (3/4)\r");
  expect(send).toHaveBeenCalledTimes(1);
  expect(other.sender.send).toHaveBeenCalledTimes(2);
  await workspaceCloneCancel({ id: "a" }, context);
  expect(run.mock.calls[0][2]?.signal?.aborted).toBe(false);
  await workspaceCloneCancel({ id: "b" }, other);
  expect(await second).toMatchObject({ code: "CLONE_CANCELLED" });
});

it("returns running and just-finished jobs to a reloaded window without cloning again", async () => {
  const { workspaceCloneList, workspaceCloneForget } = await import("../../../../electron/ipc/commands/git");
  const other = { sender: new Proxy(context.sender, {}) } as typeof context;
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const run = vi.spyOn(git, "runGit").mockImplementation(async (cwd, args, options) => {
    if (args[0] === "clone") {
      await mkdir(join(cwd, args.at(-1)!, ".git"), { recursive: true });
      options?.onProgress?.("Receiving objects: 34% (34/100)\r");
      await ready;
    }
    return { stdout: "main", stderr: "" };
  });
  const first = Promise.resolve(workspaceClone({ url, parentFolder, id: "live" }, context)).catch(error => error);
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  expect(await workspaceCloneList({}, other)).toEqual([]);
  expect(await workspaceCloneList({}, context)).toEqual([{ url, parentFolder, resumeId: "live" }]);
  const next = workspaceClone({ url, parentFolder, id: "again", resumeId: "live" }, context);
  expect(await first).toMatchObject({ code: "CLONE_CANCELLED" });
  finish();
  await expect(next).resolves.toMatchObject({ repoRoot: join(parentFolder, "maps") });
  expect(await workspaceCloneList({}, context)).toEqual([{ url, parentFolder, resumeId: "again" }]);
  await expect(workspaceClone({ url, parentFolder, id: "ended", resumeId: "again" }, context))
    .resolves.toMatchObject({ repoRoot: join(parentFolder, "maps") });
  expect(run.mock.calls.filter(call => call[1][0] === "clone")).toHaveLength(1);
  await workspaceCloneForget({ id: "ended" }, context);
  expect(await workspaceCloneList({}, context)).toEqual([]);
  await expect(workspaceClone({ url, parentFolder, id: "stale", resumeId: "again" }, context))
    .rejects.toMatchObject({ code: "CLONE_CANCELLED" });
});
