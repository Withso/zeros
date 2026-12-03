import { afterEach, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/git", async original => ({
  ...await original<typeof import("../../../platform/git")>(),
  workspaceRunInfo: read,
}));
import { runInfoForRefresh } from "../use-run-status";

const query = { workspaceId: "ws-a", sessionIds: ["run-a"] };
afterEach(() => read.mockReset());

it("shares Summary and Terminal reads for a mount and each run transition", async () => {
  read.mockResolvedValue({ actions: {} });
  const mounted = runInfoForRefresh(query, 0);
  expect(runInfoForRefresh(query, 0)).toBe(mounted);
  await mounted;
  expect(read).toHaveBeenCalledTimes(1);
  await Promise.all([runInfoForRefresh(query, 1), runInfoForRefresh(query, 1)]);
  expect(read).toHaveBeenCalledTimes(2);
});

it("reuses only the same resume intent across pending and settled reads", async () => {
  let finish!: (value: unknown) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const resumeQuery = { ...query, workspaceId: "ws-resume" };
  const first = runInfoForRefresh(resumeQuery, 1, "focus-a");
  expect(runInfoForRefresh(resumeQuery, 9, "focus-a")).toBe(first);
  finish({ actions: {} });
  await first;
  await expect(runInfoForRefresh(resumeQuery, 10, "focus-a")).resolves.toEqual({
    actions: {},
  });
  read.mockResolvedValueOnce({ actions: {} });
  await runInfoForRefresh(resumeQuery, 10, "focus-b");
  expect(read).toHaveBeenCalledTimes(2);
});

it("isolates the same resume intent by workspace, repo, and session identity", async () => {
  read.mockResolvedValue({ actions: {} });
  const queries = [
    { ...query, workspaceId: "ws-resume-identity-a" },
    { ...query, workspaceId: "ws-resume-identity-b" },
    { ...query, workspaceId: "ws-resume-identity-a", repoRoot: "/repo/b" },
    { ...query, workspaceId: "ws-resume-identity-a", sessionIds: ["run-b"] },
  ];
  const requests = queries.map((args) => runInfoForRefresh(args, 1, "focus-shared"));
  expect(new Set(requests).size).toBe(queries.length);
  await Promise.all(requests);
  await Promise.all(
    queries.map((args) => runInfoForRefresh(args, 2, "focus-shared")),
  );
  expect(read).toHaveBeenCalledTimes(queries.length);
});

it("keeps unrelated generations fresh after a settled resume intent", async () => {
  read.mockResolvedValue({ actions: {} });
  const unrelatedQuery = { ...query, workspaceId: "ws-unrelated" };
  await runInfoForRefresh(unrelatedQuery, 1, "focus-a");
  await runInfoForRefresh(unrelatedQuery, 2);
  expect(read).toHaveBeenCalledTimes(2);
});

it("never lets a start response swallow a newer stop or another workspace's read", async () => {
  let finish!: (value: unknown) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  read.mockResolvedValue({ actions: { dev: { state: "stopped" } } });
  const started = runInfoForRefresh(query, 1);
  const stopped = runInfoForRefresh(query, 2);
  const other = runInfoForRefresh({ ...query, workspaceId: "ws-b" }, 2);
  await expect(stopped).resolves.toEqual({
    actions: { dev: { state: "stopped" } },
  });
  await other;
  expect(read).toHaveBeenCalledTimes(3);
  finish({ actions: { dev: { state: "running" } } });
  await started;
});

it("a failed request releases its slot for retry", async () => {
  read.mockRejectedValueOnce(new Error("offline"));
  await expect(runInfoForRefresh(query, 0)).rejects.toThrow("offline");
  read.mockResolvedValueOnce({ actions: {} });
  await expect(runInfoForRefresh(query, 0)).resolves.toEqual({ actions: {} });
});
