// @vitest-environment jsdom
// What isn't in the cloud's list is gone only once that list was really read.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudProjects, githubLevelConnections, githubLevelsKey, useGithubLevels } from "../../../features/settings/cloud-github-levels";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const io = vi.hoisted(() => ({ connections: vi.fn(), projects: vi.fn() }));
vi.mock("../../../platform/cloud-github-levels", async original => ({ ...await original<object>(), getCloudGithubLevelConnections: io.connections, getCloudProjects: io.projects }));

let root: Root, levels: ReturnType<typeof useGithubLevels>;
const list = { projects: [] };
const show = () => act(async () => root.render(createElement(() => { levels = useGithubLevels("me", "org", true); return null; })));
beforeEach(() => { root = createRoot(document.createElement("div")); io.connections.mockResolvedValue({ organization: [], personal: [], solo: false }); });
afterEach(() => { act(() => root.unmount()); cloudProjects.clear(); githubLevelConnections.clear(); vi.useRealTimers(); });

it("tells a list that was just read from an older copy, a running read and a failed one", async () => {
  const key = githubLevelsKey("me", "org");
  let answer!: (value: unknown) => void;
  io.projects.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  await show();
  expect([levels.fresh.projects, levels.projects]).toEqual([false, undefined]);
  await act(async () => answer(list));
  expect(levels.fresh).toEqual({ connections: true, projects: true });
  io.projects.mockReturnValueOnce(new Promise((_, reject) => { answer = reject; }));
  await act(async () => { levels.refresh(); });
  expect([levels.fresh.projects, levels.projects]).toEqual([false, list]);
  await act(async () => answer(new Error("offline")));
  expect([levels.fresh.projects, levels.projects]).toEqual([false, list]);
  io.projects.mockResolvedValue(list);
  await act(async () => { levels.refresh(); });
  expect(levels.fresh.projects).toBe(true);
  // Shown again later: at first there is only the older copy.
  act(() => root.unmount());
  vi.spyOn(Date, "now").mockReturnValue(cloudProjects.getSnapshot(key).updatedAt + 60_000);
  io.projects.mockReturnValueOnce(new Promise(() => {}));
  root = createRoot(document.createElement("div"));
  await show();
  expect([levels.fresh.projects, levels.projects]).toEqual([false, list]);
  vi.restoreAllMocks();
});
