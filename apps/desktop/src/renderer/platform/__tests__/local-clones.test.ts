import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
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
  const first = workspaceClone({ url, parentFolder, id: "first" }, context);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const next = workspaceClone({ url, parentFolder: alias, id: "second" }, context);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenLastCalledWith("zeros:event", { name: "workspace-clone-progress",
    payload: { id: "second", progress: { stage: "receiving", percent: 42 } } });
  expect(run).toHaveBeenCalledTimes(1);
  await workspaceCloneCancel({ id: "second" }, { ...context, sender: new Proxy(context.sender, {}) });
  expect(run.mock.calls[0][2]?.signal?.aborted).toBe(false);
  const done = Promise.allSettled([first, next]);
  await workspaceCloneCancel({ id: "second" }, context);
  expect(await done).toMatchObject([1, 2].map(() => ({ status: "rejected", reason: { code: "CLONE_CANCELLED" } })));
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

it("keeps filesystem errors and raw output out of the clone response", async () => {
  vi.spyOn(git, "runGit").mockRejectedValue(new Error("ENOSPC /private/example"));
  await expect(workspaceClone({ url, parentFolder, id: "full" }, context)).rejects.toMatchObject({
    message: "Could not clone repository.", code: "GIT_COMMAND_FAILED",
  });
  expect(await readdir(parentFolder)).toEqual(["records"]);
});
