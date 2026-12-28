import { mkdtemp, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as git from "../git-exec";
import { cloneRepo } from "../init-clone";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm), writeFile: vi.fn(fs.writeFile) };
});

let parentFolder: string;
const url = "https://example.test/maps.git";
beforeEach(async () => { parentFolder = await mkdtemp(join(tmpdir(), "clone-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(parentFolder, { recursive: true, force: true });
});

it("uses progress without a total deadline and publishes only after checkout", async () => {
  const run = vi.spyOn(git, "runGit").mockImplementation(async (cwd, args) => {
    if (args[0] === "clone") {
      const folder = join(cwd, args.at(-1)!);
      await mkdir(join(folder, ".git"), { recursive: true });
      await writeFile(join(folder, "example"), "complete");
      expect(await readdir(parentFolder)).not.toContain("maps");
    }
    return { stdout: "main", stderr: "" };
  });
  const result = await cloneRepo({ parentFolder, url });
  const [, args, options] = run.mock.calls[0];
  expect(args).toContain("--progress");
  expect(options?.timeoutMs).toBeUndefined();
  expect(await readFile(join(result.repoRoot, "example"), "utf8")).toBe("complete");
  expect(await readdir(parentFolder)).toEqual(["maps"]);
});

it("never overwrites a folder that appears during a clone", async () => {
  vi.spyOn(git, "runGit").mockImplementation(async (cwd, args) => {
    if (args[0] === "clone") {
      await mkdir(join(cwd, args.at(-1)!, ".git"), { recursive: true });
      await mkdir(join(parentFolder, "maps"));
    }
    return { stdout: "main", stderr: "" };
  });
  await expect(cloneRepo({ parentFolder, url })).rejects.toMatchObject({ code: "WORKSPACE_ALREADY_EXISTS" });
  expect(await readdir(join(parentFolder, "maps"))).toEqual([]);
});

it("cleans only marked leftovers and refuses a replaced staging directory", async () => {
  const { stageClone, recoverClones } = await import("../clone-staging");
  const records = join(parentFolder, "records");
  const first = await stageClone(parentFolder, records);
  const second = await stageClone(parentFolder, records);
  const third = await stageClone(parentFolder, records);
  const original = join(parentFolder, "original");
  await rename(second.root, original);
  await symlink(original, second.root);
  await rm(join(third.root, ".owner"));
  await recoverClones(records);
  const names = await readdir(parentFolder);
  expect(names).not.toContain(first.root.split("/").pop());
  expect(names).toContain(second.root.split("/").pop());
  expect(names).toContain(third.root.split("/").pop());
  expect(names).toContain("original");
});

it("drops an interrupted checkout, including the complete history, and allows an immediate retry", async () => {
  const { CloneProgress } = await import("../clone-progress");
  const progress = new CloneProgress(() => {});
  vi.spyOn(git, "runGit").mockImplementation(async (cwd, args, options) => {
    if (args[0] === "clone") {
      const folder = join(cwd, args.at(-1)!);
      await mkdir(join(folder, ".git"), { recursive: true });
      await writeFile(join(folder, ".git", "HEAD"), "main");
      if (options?.signal === progress.controller.signal) {
        options.onProgress?.("Updating files: 42% (42/100)\r");
        progress.controller.abort();
      }
    }
    return { stdout: "main", stderr: "" };
  });
  await expect(cloneRepo({ parentFolder, url }, progress)).rejects.toMatchObject({ name: "AbortError" });
  expect(await readdir(parentFolder)).toEqual([]);
  await expect(cloneRepo({ parentFolder, url })).resolves.toMatchObject({ repoRoot: join(parentFolder, "maps") });
});

it("does not begin a download if the ownership record cannot be written", async () => {
  const run = vi.spyOn(git, "runGit");
  const file = join(parentFolder, "file");
  await writeFile(file, "keep");
  await expect(cloneRepo({ parentFolder, url }, undefined, file)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(await readdir(parentFolder)).toEqual(["file"]);
});

it("refuses to publish a replacement checkout symlink", async () => {
  const existing = join(parentFolder, "existing");
  await mkdir(existing);
  const run = vi.spyOn(git, "runGit").mockImplementation(async (cwd, args) => {
    if (args[0] === "clone") await symlink(existing, join(cwd, args.at(-1)!));
    return { stdout: "main", stderr: "" };
  });
  await expect(cloneRepo({ parentFolder, url })).rejects.toThrow();
  expect(run).toHaveBeenCalledTimes(1);
  expect(await readdir(parentFolder)).toEqual(["existing"]);
});

it("keeps going when one large object is still arriving between Git progress records", async () => {
  const { CloneProgress } = await import("../clone-progress");
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const progress = new CloneProgress(() => {});
  vi.spyOn(git, "runGit").mockImplementation(async (cwd, args) => {
    if (args[0] === "clone") {
      const packs = join(cwd, args.at(-1)!, ".git", "objects", "pack");
      await mkdir(packs, { recursive: true });
      for (let i = 1; i <= 14; i++) {
        await writeFile(join(packs, "tmp_pack_fixture"), "x".repeat(i));
        vi.advanceTimersByTime(10_000);
        await vi.waitFor(() => expect(progress.current.bytes).toBe(i));
      }
    }
    return { stdout: "main", stderr: "" };
  });
  try {
    await cloneRepo({ parentFolder, url }, progress);
    expect(progress.controller.signal.aborted).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("keeps the mark until the interrupted checkout is gone", async () => {
  const { stageClone, recoverClones } = await import("../clone-staging");
  const records = join(parentFolder, "records");
  const stage = await stageClone(parentFolder, records);
  const checkout = join(stage.root, "checkout");
  await mkdir(checkout);
  await writeFile(join(checkout, "file"), "unfinished");
  const remove = vi.mocked(rm).mockClear().mockRejectedValueOnce(new Error("interrupted"));
  await stage.clean();
  expect(remove.mock.calls[0]?.[0]).toBe(checkout);
  expect(await readdir(stage.root)).toContain(".owner");
  await recoverClones(records);
  expect(await readdir(parentFolder)).toEqual(["records"]);
});

it("recognizes Git's own low-speed failure even after the pack reached 100%", async () => {
  vi.spyOn(git, "runGit").mockImplementation(async (_cwd, _args, options) => {
    options?.onProgress?.("Receiving objects: 100% (1/1), done.\r");
    const code = options?.mapErrorCode?.("error: RPC failed; curl 28 Operation too slow. Less than 1 bytes/sec transferred the last 60 seconds");
    throw { code };
  });
  await expect(cloneRepo({ parentFolder, url })).rejects.toMatchObject({ code: "CLONE_TIMEOUT" });
});

it.each([
  ["fatal: write error: No space left on device", "CLONE_DISK_FULL"],
  ["error: unable to create file foo: Permission denied", "CLONE_PERMISSION"],
  ["fatal: could not create work tree dir: Operation not permitted", "CLONE_PERMISSION"],
  ["git@github.com: Permission denied (publickey).", "NOT_AUTHENTICATED"],
])("classifies clone errors from Git: %s", async (line, expected) => {
  vi.spyOn(git, "runGit").mockImplementation(async (_cwd, _args, options) => {
    throw { code: options?.mapErrorCode?.(line) };
  });
  await expect(cloneRepo({ parentFolder, url })).rejects.toMatchObject({ code: expected });
});

it.each([false, true])("clears the new staging folder if the first mark runs out of space (partial %s)", async partial => {
  const { stageClone } = await import("../clone-staging");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(writeFile).mockImplementationOnce(async (file, _data, options) => {
    if (partial) await fs.writeFile(file, "", options);
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  await expect(stageClone(parentFolder)).rejects.toMatchObject({ code: "ENOSPC" });
  expect(await readdir(parentFolder)).toEqual([]);
});
