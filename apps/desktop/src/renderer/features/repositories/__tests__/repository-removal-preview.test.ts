import { afterEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import { inspectRemoval, type RemovalPreview } from "../repository-removal-preview";

const project = { repoSlug: "api", repoRoot: "/work/api" };
const row = (id: string, extra: Partial<Workspace> = {}) =>
  ({ ...project, id, path: "/tree/" + id, ...extra } as Workspace);
const rows = [
  row("a", { kind: "design", organizationId: "old" }), row("b"),
  row("sibling", { repoRoot: "/private/api" }), row("missing", { repoRoot: "" }),
  row("remote", { placement: "remote" }), row("cloud", { placement: "cloud" }),
  row("cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"),
  row("local:api"),
];
afterEach(() => { vi.useRealTimers(); });

it.each([true, false])("checks only owned Local rows in sidebar order, live list available %s", async available => {
  const check = vi.fn(async (id: string) => {
    if (id === "a") throw new Error("unavailable");
    return 2;
  });
  let result: RemovalPreview | undefined;
  inspectRemoval(project, rows, ["b", "a"], async () => {
    if (!available) throw new Error("offline");
    return { workspaces: rows };
  }, check, preview => { result = preview; });
  await vi.waitFor(() => expect(result?.checking).toBe(false));
  expect(result?.workspaces.map(w => w.id)).toEqual(["b", "a"]);
  expect(check.mock.calls.flat()).toEqual(["b", "a"]);
  expect(result?.counts).toEqual(new Map([["b", 2], ["a", null]]));
});

it("shares five seconds between list and change checks and ignores late counts", async () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  inspectRemoval(project, [], [], async () => {
    await delay(4000);
    return { workspaces: rows };
  }, async id => {
    if (id === "b") await delay(2000);
    return 0;
  }, publish);
  await vi.advanceTimersByTimeAsync(4999);
  expect(publish.mock.lastCall?.[0].checking).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(publish.mock.lastCall?.[0]).toMatchObject({ checking: false, counts: new Map([["a", 0], ["b", null]]) });
  const calls = publish.mock.calls.length;
  await vi.advanceTimersByTimeAsync(2000);
  expect(publish).toHaveBeenCalledTimes(calls);
});

it("retires a cancelled check and its deadline", async () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const check = vi.fn();
  const cancel = inspectRemoval(project, [], [], async () => ({ workspaces: rows }), check, publish);
  cancel();
  await vi.advanceTimersByTimeAsync(6000);
  expect(check).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it("uses only cached owners as unchecked when the list misses the deadline", async () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const check = vi.fn();
  inspectRemoval(project, rows, ["b", "a"], () => new Promise(() => {}), check, publish);
  await vi.advanceTimersByTimeAsync(5000);
  expect(publish.mock.lastCall?.[0]).toMatchObject({
    checking: false, workspaces: [{ id: "b" }, { id: "a" }], counts: new Map([["a", null], ["b", null]]),
  });
  expect(check).not.toHaveBeenCalled();
});
