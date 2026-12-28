// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace, WorkspaceRecoveryInfo } from "../../platform/git";

const io = vi.hoisted(() => ({
  recovery: { action: "none", snapshotAt: null, deletable: true } as WorkspaceRecoveryInfo,
  deleteWorkspace: vi.fn(),
  repair: vi.fn(),
}));
vi.mock("../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../platform/git")>(),
  workspaceDelete: io.deleteWorkspace,
  dialogPickFolder: async () => "/new",
  workspaceReconnectRepository: io.repair,
}));
vi.mock("../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "connected" }));
vi.mock("../../state/use-recovering-read", () => ({ useRecoveringRead: () => ({ data: io.recovery }) }));

import { WorkspaceHistoryBar } from "../workspace-history-bar";

const workspace = {
  id: "ws_history_test", path: "/fixture/missing", present: false, archivedAt: null,
  repoSlug: "fixture", branch: "fixture", repoRoot: "/fixture/repo",
} as Workspace;
let host: HTMLDivElement;
let root: Root;
const dialogue = () => document.querySelector('[role="dialog"]');
const button = (text: string) =>
  [...document.querySelectorAll("button")].find(item => item.textContent === text)!;
const render = () => act(() => root.render(createElement(WorkspaceHistoryBar, { workspace })));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  io.recovery = { action: "none", snapshotAt: null, deletable: true };
  io.deleteWorkspace.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("offers confirmed workspace deletion with branch retention, and Cancel changes nothing", () => {
  render();
  expect(host.textContent).toContain("Workspace folder missing. No recovery");
  act(() => button("Delete workspace…").click());
  expect(dialogue()?.textContent).toContain("Delete workspace?");
  expect(dialogue()?.textContent).toContain("This permanently deletes the workspace. The Git branch is kept.");
  act(() => button("Cancel").click());
  expect(dialogue()).toBeNull();
  expect(io.deleteWorkspace).not.toHaveBeenCalled();
});

it("closes the confirmation if recovery becomes available", () => {
  render();
  act(() => button("Delete workspace…").click());
  io.recovery = { action: "locate", snapshotAt: null };
  render();
  expect(dialogue()).toBeNull();
  expect(button("Locate")).toBeDefined();
  expect(io.deleteWorkspace).not.toHaveBeenCalled();
});

it("hides Delete when the engine reports no recovery and no deletion eligibility", () => {
  io.recovery = { action: "none", snapshotAt: null, deletable: false };
  render();
  expect(host.textContent).toContain("Workspace folder missing. No recovery");
  expect(button("Delete workspace…")).toBeUndefined();
});

it("confirms missing-only deletion, disables actions in flight, and shows the engine error", async () => {
  let reject!: (error: Error) => void;
  io.deleteWorkspace.mockReturnValue(new Promise<void>((_resolve, fail) => { reject = fail; }));
  render();
  act(() => button("Delete workspace…").click());
  act(() => button("Delete workspace").click());
  expect(io.deleteWorkspace).toHaveBeenCalledExactlyOnceWith({
    workspaceId: workspace.id, includeBranch: false, missingOnly: true,
  });
  expect(button("Delete workspace…").disabled).toBe(true);
  expect(button("Delete workspace").disabled).toBe(true);
  expect(button("Delete workspace").getAttribute("aria-busy")).toBe("true");
  expect(button("Cancel").disabled).toBe(true);
  await act(async () => reject(new Error("The workspace folder is available again.")));
  expect(dialogue()).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("The workspace folder is available again.");
});

it("shows a failed repair and the next busy workspace in the bar, with room for the action", async () => {
  io.recovery = { action: "repository", snapshotAt: null };
  const name = "boston".repeat(60);
  io.repair.mockRejectedValueOnce(new Error("private detail")).mockResolvedValueOnce({
    status: "working", workspace: { ...workspace, title: name },
  });
  render();
  const choose = () => button("Choose the new folder").click();
  await act(async () => choose());
  const bar = host.querySelector('[role="status"]')!;
  expect(bar.textContent).toContain(`Couldn't restore "fixture"`);
  expect(bar.textContent).not.toContain("private detail");
  await act(async () => choose());
  expect(bar.textContent).toContain(`Stop the agent in ${name} first`);
  expect(bar.querySelector(".truncate")?.textContent).toBe(name);
  expect(button("Choose the new folder").disabled).toBe(false);
});
