import { expect, it } from "vitest";
import { processWorkspaces, workspaceResourceLabel } from "../process-workspaces";

it("labels a workspace by number and repository only", () => {
  expect(workspaceResourceLabel({ number: 310, repoSlug: "zeros" })).toBe("w-310 · zeros");
  expect(workspaceResourceLabel({ number: 7, repoSlug: "withso/zeros-web" })).toBe("w-7 · zeros-web");
  expect(workspaceResourceLabel({ number: 7, repoSlug: "" })).toBe("w-7");
  expect(workspaceResourceLabel({ number: 7, repoSlug: "a b/<c>" })).toBe("w-7 · c");
});

it("leaves out unnumbered or missing workspaces", () => {
  expect(workspaceResourceLabel({ number: null, repoSlug: "zeros" })).toBeNull();
  expect(workspaceResourceLabel(null)).toBeNull();
});

it("keeps one label per live root PID", () => {
  expect(processWorkspaces([
    { pid: 101, workspace: { number: 310, repoSlug: "zeros" } },
    { pid: 101, workspace: { number: 311, repoSlug: "zeros" } },
    { pid: 102, workspace: null },
    { pid: 0, workspace: { number: 1, repoSlug: "zeros" } },
    { pid: 103, workspace: { number: 311, repoSlug: "zeros" } },
  ])).toEqual([
    { pid: 101, workspace: "w-310 · zeros" },
    { pid: 103, workspace: "w-311 · zeros" },
  ]);
});
