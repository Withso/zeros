import { afterEach, expect, it, vi } from "vitest";
import * as git from "../git-exec";
import { downloadDefaultBase, fetchBaseBranch, fetchRemote, resetFetchFreshness } from "../default-branch";
import { runGitTransfer } from "../git-transfer";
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
  const ready = vi.fn();
  const create = downloadDefaultBase("/repo", "origin", "main", false, Date.now() + 4_000).then(value => {
    ready(value);
    return value;
  });
  await vi.advanceTimersByTimeAsync(3_999);
  expect(ready).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const download = await create;
  expect(download).toMatchObject({ branch: "stable", refreshed: false });
  const second = fetchBaseBranch("/repo", "origin", "stable", false);
  expect(run).toHaveBeenCalledWith("/repo", expect.arrayContaining([
    "--no-auto-maintenance", "--no-tags", "+refs/heads/stable:refs/remotes/origin/stable",
  ]), expect.objectContaining({ transferIdleMs: 60_000 }));
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await second).toEqual(await download.result);
  expect(await downloadDefaultBase("/repo", "origin", "main", false, Date.now() + 4_000))
    .toMatchObject({ branch: "stable", refreshed: true });
  expect(run.mock.calls.filter(([, args]) => args[0] === "fetch")).toHaveLength(1);
});

it("finishes as soon as the selected base arrives while a picker freshens separately", async () => {
  vi.useFakeTimers();
  const run = vi.spyOn(git, "runGit").mockImplementation(async (_root, args) => {
    if (args.includes("--progress")) await new Promise(resolve => setTimeout(resolve, 40));
    return ok;
  });
  const create = downloadDefaultBase("/repo", "upstream", "release/a", true, Date.now() + 4_000);
  expect(await fetchRemote("/repo", "upstream", { force: true })).toBe(true);
  await vi.advanceTimersByTimeAsync(40);
  expect((await create).refreshed).toBe(true);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledWith("/repo", ["fetch", "upstream"], expect.anything());
  const other = fetchBaseBranch("/repo", "upstream", "main", true);
  await vi.advanceTimersByTimeAsync(40);
  expect((await other).refreshed).toBe(true);
  expect(run).toHaveBeenCalledTimes(3);
});

it("uses the exact commit date when the local update is missing or for another tip", async () => {
  vi.useFakeTimers({ now: 200_000_000 });
  const run = vi.spyOn(git, "runGit").mockResolvedValueOnce({ ...ok, stdout: "other ref@{200000}" })
    .mockResolvedValueOnce({ ...ok, stdout: "113600" });
  expect(await baseAgeDays("/repo", "ref", "start")).toBe(1);
  expect(run).toHaveBeenLastCalledWith("/repo", ["show", "-s", "--format=%ct", "start"], expect.anything());
  run.mockRejectedValueOnce(new Error("no log")).mockResolvedValueOnce({ ...ok, stdout: "113601" });
  expect(await baseAgeDays("/repo", "ref", "start")).toBe(0);
});

it("allows progress to continue past the idle interval and stops a silent process", async () => {
  const args = ["-e", "let n=0; const id=setInterval(()=>{process.stderr.write('pack\\r'); if(++n===6) clearInterval(id)},100)"];
  expect((await runGitTransfer(process.execPath, args, undefined, undefined, 500)).stderr).toContain("pack");
  await expect(runGitTransfer(process.execPath, ["-e", "setInterval(()=>{},1000)"], undefined, undefined, 300)).rejects.toThrow("stopped");
});
