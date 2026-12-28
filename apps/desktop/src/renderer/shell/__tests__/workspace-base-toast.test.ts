// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  team: null as string | null, subscribe: vi.fn((_listener: () => void) => () => {}),
  read: vi.fn(), refresh: vi.fn(), info: vi.fn(), dismiss: vi.fn(), path: "/work/atlanta",
}));
vi.mock("../../features/team/active-team", () => ({
  getActiveTeamId: () => fixture.team, subscribeActiveTeam: fixture.subscribe,
}));
vi.mock("../../platform/git", () => ({ workspaceBaseRefresh: fixture.read }));
vi.mock("../use-git-refresh-key", () => ({ triggerGitRefresh: fixture.refresh }));
vi.mock("../../state/workspace-store", () => ({
  selectActiveFolder: () => fixture.path,
  useWorkspaceStore: { getState: () => ({}), subscribe: () => () => {} },
}));

import { observeBaseRefresh } from "../workspace-base-toast";
vi.mock("../../shared/ui/primitives/elements", () => ({ toast: { info: fixture.info, dismiss: fixture.dismiss } }));

const created = { workspaceId: "ws-a", path: "/work/atlanta", baseRefresh: "receipt" };
const failure = { state: "failed", days: 1, name: "atlanta", branch: "main" };

it.each(["updated", "has-work"])("keeps the message on failure, refreshes Git status on %s", async state => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  fixture.read.mockReset().mockResolvedValue({ state: "quiet" });
  fixture.read.mockResolvedValueOnce({ state: "pending" }).mockResolvedValueOnce(failure)
    .mockResolvedValueOnce({ state: "quiet" }).mockResolvedValueOnce(failure).mockResolvedValueOnce({ state });
  await observeBaseRefresh(created);
  expect(fixture.info).toHaveBeenCalledWith("atlanta starts from an older main", expect.objectContaining({
    description: "Zeros couldn't download the latest main. This one is from 1 day ago.",
  }));
  expect(fixture.read).toHaveBeenCalledWith("ws-a", "receipt", false, true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const actions: ReactNode = fixture.info.mock.calls[0][1].actions;
  await act(async () => root.render(createElement("div", null, actions)));
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe("Try again");
  await act(async () => { button.click(); button.click(); });
  expect(fixture.read).toHaveBeenCalledTimes(4);
  expect(fixture.dismiss).not.toHaveBeenCalled();
  await act(async () => button.click());
  expect(fixture.refresh).toHaveBeenCalledWith(created.path);
  expect(fixture.dismiss).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("ignores a late failure after switching to Cloud", async () => {
  vi.clearAllMocks();
  fixture.read.mockReset().mockResolvedValue({ state: "quiet" });
  fixture.read.mockImplementationOnce(async () => { fixture.path = "cloud://org/work"; return failure; });
  await observeBaseRefresh(created);
  expect(fixture.info).not.toHaveBeenCalled();
  expect(fixture.read).toHaveBeenCalledTimes(1);
  fixture.path = created.path;
});

it("retires a visible warning when the active organization changes", async () => {
  vi.clearAllMocks();
  fixture.read.mockReset().mockResolvedValue({ state: "quiet" });
  const remove = vi.fn();
  fixture.subscribe.mockReturnValue(remove);
  fixture.read.mockResolvedValueOnce(failure);
  await observeBaseRefresh(created);
  fixture.team = "org";
  fixture.subscribe.mock.calls[0][0]();
  expect(fixture.dismiss).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalled();
  fixture.team = null;
});
