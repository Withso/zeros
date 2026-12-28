import { afterEach, expect, it, vi } from "vitest";
import * as git from "../git-exec";
import { downloadDefaultBase, fetchBaseBranch, fetchRemote, resetFetchFreshness } from "../default-branch";
import { runGitTransfer, stopGitTransfers } from "../git-transfer";
import { baseAgeDays } from "../workspace-base-refresh";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetFetchFreshness();
});

const ok = { stdout: "", stderr: "" };

it("spends four seconds total including discovery and reuses a transfer that finishes beyond eight seconds", async () => {
  vi.useFakeTimers();
  const run = vi.spyOn(git, "runGit").mockImplementation(async (_root, args) => {
    if (args[0] === "symbolic-ref") throw new Error("not set");
    if (args[0] === "ls-remote") {
      await new Promise(resolve => setTimeout(resolve, 3_000));
      return { ...ok, stdout: "ref: refs/heads/stable\tHEAD" };
    }
    await new Promise(resolve => setTimeout(resolve, 9_000));
    return ok;
  });
  const ready = vi.fn(), timeout = vi.spyOn(AbortSignal, "timeout");
  const create = downloadDefaultBase("/repo", "origin", "main", false, Date.now() + 4_000);
  void create.then(ready);
  await vi.advanceTimersByTimeAsync(3_999);
  expect(ready).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const download = await create;
  expect(download).toMatchObject({ branch: "stable", refreshed: false });
  const second = fetchBaseBranch("/repo", "origin", "stable", false);
  expect(run).toHaveBeenCalledWith("/repo", expect.arrayContaining([
    "--no-auto-maintenance", "--no-tags", "+refs/heads/stable:refs/remotes/origin/stable",
  ]), expect.objectContaining({ backgroundFetch: true }));
  expect(timeout).toHaveBeenCalledWith(30 * 60_000);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await second).toEqual(await download.result);
  expect(await downloadDefaultBase("/repo", "origin", "main", false, Date.now() + 4_000))
    .toMatchObject({ branch: "stable", refreshed: true });
  expect(run.mock.calls.filter(([, args]) => args[0] === "fetch")).toHaveLength(1);
});

it("finishes as soon as the selected base arrives while a picker freshens separately", async () => {
  vi.useFakeTimers();
  const run = vi.spyOn(git, "runGit").mockImplementation(async (_root, args) => {
    if (args[0] === "fetch" && args.length > 2) await new Promise(resolve => setTimeout(resolve, 40));
    return ok;
  });
  const create = downloadDefaultBase("/repo", "upstream", "release/a", true, Date.now() + 4_000);
  expect(await fetchRemote("/repo", "upstream", { force: true })).toBe(true);
  await vi.advanceTimersByTimeAsync(40);
  expect((await create).refreshed).toBe(true);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledWith("/repo", ["fetch", "upstream"], expect.anything());
});

it("uses the exact commit date when the local update is missing or for another tip", async () => {
  vi.useFakeTimers({ now: 200_000_000 });
  const run = vi.spyOn(git, "runGit").mockResolvedValueOnce({ ...ok, stdout: "other ref@{200000}" })
    .mockResolvedValueOnce({ ...ok, stdout: "113600" });
  expect(await baseAgeDays("/repo", "ref", "start")).toBe(0);
  run.mockResolvedValueOnce({ ...ok, stdout: "start ref@{113599}" });
  expect(await baseAgeDays("/repo", "ref", "start")).toBe(1);
  expect(run).toHaveBeenCalledWith("/repo", ["show", "-s", "--format=%ct", "start"], expect.anything());
  run.mockRejectedValueOnce(new Error("no log")).mockResolvedValueOnce({ ...ok, stdout: "113601" });
  expect(await baseAgeDays("/repo", "ref", "start")).toBe(0);
});

it("releases a completed Git even when a helper inherits the output", async () => {
  const child = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},1500)'],{stdio:'inherit'}).unref()";
  const result = runGitTransfer(process.execPath, ["-e", child], undefined, undefined, AbortSignal.timeout(3000));
  expect(await Promise.race([result, new Promise(resolve => setTimeout(resolve, 900))])).toMatchObject({ stderr: "" });
});

it("stops even a noisy process at the overall deadline", async () => {
  const child = "let n=0; const id=setInterval(()=>{process.stderr.write('x'); if(++n===10) clearInterval(id)},100)";
  await expect(runGitTransfer(process.execPath, ["-e", child], undefined, undefined, AbortSignal.timeout(500))).rejects.toThrow("stopped");
});

it("ends background Git on shutdown even if it ignores the gentle stop", async () => {
  const child = runGitTransfer(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setTimeout(()=>{},7500)"], undefined, undefined, AbortSignal.timeout(8000));
  const done = expect(child).rejects.toThrow("stopped");
  await new Promise(resolve => setTimeout(resolve, 250));
  await stopGitTransfers();
  await done;
}, 10_000);
