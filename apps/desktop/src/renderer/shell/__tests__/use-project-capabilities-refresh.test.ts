// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";

const world = vi.hoisted(() => ({
  folder: "",
  inFront: true,
  connected: [] as Array<(client: unknown, info: { initial: boolean }) => void>,
  projects: [] as Array<{ id: string; repoRoot: string }>,
  workspaces: [] as Array<{ path: string; repoRoot: string }>,
  inspect: vi.fn(),
  read: vi.fn(),
}));

vi.mock("../../platform/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/runtime")>(),
  isNativeRuntime: () => true,
}));
vi.mock("../../platform/bridge/active-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/bridge/active-bridge")>(),
  onActiveBridgeConnected: (fn: (client: unknown, info: { initial: boolean }) => void) => {
    world.connected.push(fn);
    return () => {};
  },
}));
vi.mock("../../state/projects-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../state/projects-store")>(),
  loadProjects: () => [...world.projects],
}));
vi.mock("../../state/project-capabilities", () => ({ refreshProjectCapabilities: world.inspect }));
vi.mock("../../state/use-projects", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../state/use-projects")>(),
  notifyProjectsChanged: () => {},
  peekLiveWorkspaceUnion: () => world.workspaces,
}));
vi.mock("../../state/workspace-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../state/workspace-store")>(),
  selectActiveFolder: () => world.folder,
}));
vi.mock("../use-git-refresh-key", () => ({ triggerGitRefresh: world.read }));

import { useProjectCapabilitiesRefresh } from "../use-project-capabilities-refresh";

const LOCAL = "/fixture/web";
const CLOUD = cloudWorkspaceKey({
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
});
const COMPUTER = "remote://33333333-3333-4333-8333-333333333333/ws-1";

let root: Root;
const reads = () => world.read.mock.calls.map(([folder]) => folder as string);
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function comeBack() {
  window.dispatchEvent(new Event("focus"));
  await wait(50);
}

async function start(folder: string) {
  world.folder = folder;
  await act(async () => root.render(h(function Shell() { useProjectCapabilitiesRefresh(); return null; })));
  await wait(50);
  await wait(60_000);
  world.read.mockClear();
  world.inspect.mockClear();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockImplementation(() => world.inFront);
  world.inFront = true;
  world.connected.length = 0;
  world.projects = [{ id: "web", repoRoot: LOCAL }];
  world.workspaces = [];
  world.inspect.mockReset().mockResolvedValue(false);
  world.read.mockReset();
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([["Local", LOCAL], ["Cloud", CLOUD], ["another computer", COMPUTER]])(
  "reads %s before it inspects the projects",
  async (_place, folder) => {
    await start(folder);
    world.inspect.mockReturnValue(new Promise(() => {}));
    await comeBack();
    expect(reads()).toEqual([folder]);
    expect(world.read.mock.invocationCallOrder[0]).toBeLessThan(world.inspect.mock.invocationCallOrder[0]!);
  },
);

it.each([["Local", LOCAL], ["Cloud", CLOUD], ["another computer", COMPUTER]])(
  "reads %s once now and once at the end when somebody goes back and forth",
  async (_place, folder) => {
    await start(folder);
    for (let times = 0; times < 5; times++) {
      await comeBack();
      await wait(300);
    }
    expect(reads()).toEqual([folder]);
    await wait(5_000);
    expect(reads()).toEqual([folder, folder]);
    await wait(60_000);
    expect(reads()).toHaveLength(2);
  },
);

it("leaves the last reading to the next return when the window isn't in front any more", async () => {
  await start(LOCAL);
  await comeBack();
  await comeBack();
  world.inFront = false;
  await wait(5_000);
  expect(reads()).toEqual([LOCAL]);
  world.inFront = true;
  await comeBack();
  expect(reads()).toEqual([LOCAL, LOCAL]);
});

it("reads the workspace that's on screen at the end", async () => {
  await start(LOCAL);
  await comeBack();
  await comeBack();
  world.folder = CLOUD;
  await wait(5_000);
  expect(reads()).toEqual([LOCAL, CLOUD]);
});

it("doesn't make another workspace wait", async () => {
  await start(LOCAL);
  await comeBack();
  world.folder = CLOUD;
  await comeBack();
  expect(reads()).toEqual([LOCAL, CLOUD]);
  await wait(60_000);
  expect(reads()).toHaveLength(2);
});

it.each([["its own folder", LOCAL], ["a worktree", "/fixture/worktrees/invoice-export"]])(
  "reads %s once more when the inspection finds its project changed",
  async (_name, folder) => {
    world.workspaces = [{ path: "/fixture/worktrees/invoice-export", repoRoot: LOCAL }];
    world.projects.push({ id: "docs", repoRoot: "/fixture/docs" });
    await start(folder);
    world.inspect.mockImplementation(async (project: { id: string }) => project.id === "docs");
    await comeBack();
    expect(reads()).toEqual([folder]);
    world.inspect.mockImplementation(async (project: { id: string }) => project.id === "web");
    await comeBack();
    expect(reads()).toEqual([folder, folder]);
  },
);

it("reads at once on a new connection", async () => {
  await start(LOCAL);
  await comeBack();
  world.connected[0]!({}, { initial: false });
  await wait(50);
  expect(reads()).toEqual([LOCAL, LOCAL]);
});
