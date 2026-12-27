// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { getChangesFilter, resetChangesFilterForTests, setChangesScope, setChangesTurnFilter } from "../changes-filter-store";
import { ChangesScopeMenu } from "../changes-scope-menu";
import { loadChangesCommits, loadChangesTurns } from "../changes-history-list";
import * as git from "@/renderer/platform/git";
import * as turns from "@/renderer/platform/turns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const remote = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const cloud = remote.replace("remote:", "cloud:");
const local = "worktree-a";

beforeEach(() => {
  localStorage.clear();
  resetChangesFilterForTests();
  vi.restoreAllMocks();
});

function toolbar(workspaceId: string) {
  const host = document.createElement("div");
  const root = createRoot(host);
  onTestFinished(() => act(() => root.unmount()));
  act(() => root.render(createElement(ChangesScopeMenu, {
    workspaceId, scope: getChangesFilter(workspaceId).scope, commits: [], turns: [],
    changeCounts: { all: 0, uncommitted: 0, staged: 0, unstaged: 0 }, onChange: vi.fn(),
  })));
  return host;
}

it("requests no unavailable history on another computer", async () => {
  const gitLog = vi.spyOn(git, "gitLog").mockResolvedValue([]);
  const turnsList = vi.spyOn(turns, "turnsList").mockResolvedValue([]);
  await Promise.all([loadChangesCommits(remote, "main"), loadChangesTurns(remote)]);
  expect(gitLog).not.toHaveBeenCalled();
  expect(turnsList).not.toHaveBeenCalled();
});

it("shows only Uncommitted on another computer without a menu", () => {
  const host = toolbar(remote);
  expect(host.textContent).toBe("Uncommitted");
  expect(host.querySelector("button")).toBeNull();
});

it("ignores stale branch and turn choices and refuses unsupported live comparisons", () => {
  localStorage.setItem("zeros:changes-scope:v1", JSON.stringify({ [remote]: { kind: "all" } }));
  const turn = { chatId: "chat", turnId: "turn" };
  localStorage.setItem("zeros:changes-turn-filter:v1", JSON.stringify({ [remote]: turn }));
  const filter = getChangesFilter(remote);
  expect(filter).toEqual({ scope: { kind: "uncommitted" }, turn: null });
  for (const kind of ["staged", "unstaged", "all", "commits", "turns", "last-turn"] as const) {
    setChangesScope(remote, { kind });
    expect(getChangesFilter(remote)).toBe(filter);
  }
  setChangesScope(remote, { kind: "commit", sha: "abc", message: "Saved" });
  setChangesTurnFilter(remote, turn);
  expect(getChangesFilter(remote)).toBe(filter);
});

it("keeps independent Local and Cloud choices across a visit to another computer", () => {
  setChangesScope(local, { kind: "staged" });
  setChangesScope(cloud, { kind: "all" });
  resetChangesFilterForTests();
  expect(toolbar(remote).textContent).toBe("Uncommitted");
  expect(toolbar(local).querySelector("button")?.textContent).toBe("Staged");
  expect(toolbar(cloud).querySelector("button")?.textContent).toBe("Branch");
});
