// @vitest-environment jsdom

import { beforeEach, expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";

const key = "zeros:last-run-action:v1";
const cloud = cloudWorkspaceKey({
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
});
const actions = [
  { id: "dev", name: "Dev", isDefault: true },
  { id: "test", name: "Test", isDefault: false },
  { id: "storybook", name: "Storybook", isDefault: false },
];

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

const load = () => import("../last-run-action");

it("lists the last run script first and keeps the rest in order", async () => {
  const { orderRunActionsForMenu } = await load();
  const ordered = orderRunActionsForMenu(actions, "storybook");
  expect(ordered.map((a) => a.id)).toEqual(["storybook", "dev", "test"]);
  expect(ordered.find((a) => a.isDefault)?.id).toBe("dev");
});

it("keeps today's order when the default ran last, nothing ran, or the script is gone", async () => {
  const { orderRunActionsForMenu } = await load();
  const defaultSecond = [actions[1]!, actions[0]!, actions[2]!];
  expect(orderRunActionsForMenu(actions, "dev")).toBe(actions);
  expect(orderRunActionsForMenu(defaultSecond, "dev")).toBe(defaultSecond);
  expect(orderRunActionsForMenu(actions, null)).toBe(actions);
  expect(orderRunActionsForMenu(actions, "deleted")).toBe(actions);
});

it("remembers the last run per workspace without Local and cloud collisions", async () => {
  const { peekLastRunAction, recordLastRunAction } = await load();
  recordLastRunAction("ws_local", "test");
  recordLastRunAction("local:fixture", "storybook");
  recordLastRunAction(cloud, "dev");
  expect(peekLastRunAction("ws_local")).toBe("test");
  expect(peekLastRunAction("local:fixture")).toBe("storybook");
  expect(peekLastRunAction(cloud)).toBe("dev");
  expect(peekLastRunAction("ws_other")).toBeNull();

  vi.resetModules();
  const reloaded = await load();
  expect(reloaded.peekLastRunAction("ws_local")).toBe("test");
  expect(reloaded.peekLastRunAction(cloud)).toBe("dev");
});

it("bounds the remembered workspaces, keeping the most recently run", async () => {
  const { peekLastRunAction, recordLastRunAction } = await load();
  for (let i = 0; i < 200; i++) recordLastRunAction(`ws_${i}`, "test");
  recordLastRunAction("ws_0", "dev");
  recordLastRunAction("ws_latest", "test");
  expect(peekLastRunAction("ws_0")).toBe("dev");
  expect(peekLastRunAction("ws_1")).toBeNull();
  expect(Object.keys(JSON.parse(localStorage.getItem(key)!))).toHaveLength(200);
});

it("drops malformed and excess persisted entries on load", async () => {
  const stored = Object.fromEntries(
    Array.from({ length: 205 }, (_, i) => [`ws_${i}`, "test"]),
  );
  localStorage.setItem(key, JSON.stringify({ ...stored, ws_bad: 7 }));
  const { peekLastRunAction } = await load();
  expect(peekLastRunAction("ws_0")).toBeNull();
  expect(peekLastRunAction("ws_bad")).toBeNull();
  expect(peekLastRunAction("ws_204")).toBe("test");
  expect(Object.keys(JSON.parse(localStorage.getItem(key)!))).toHaveLength(200);
});

it("forgets removed workspaces, including a cloud workspace's repositories", async () => {
  const { forgetLastRunActions, peekLastRunAction, recordLastRunAction } =
    await load();
  recordLastRunAction("ws_gone", "test");
  recordLastRunAction("ws_kept", "test");
  recordLastRunAction(cloud, "test");
  recordLastRunAction(`${cloud}/web`, "test");
  forgetLastRunActions(["ws_gone", cloud]);
  expect(peekLastRunAction("ws_gone")).toBeNull();
  expect(peekLastRunAction(cloud)).toBeNull();
  expect(peekLastRunAction(`${cloud}/web`)).toBeNull();
  expect(peekLastRunAction("ws_kept")).toBe("test");
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ ws_kept: "test" });
});

it("keeps the menu's ordered list stable until the workspace's last run changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { recordLastRunAction, useRunMenuActions } = await load();
  const seen: (typeof actions)[] = [];
  let renders = 0;
  function Probe({ workspaceId }: { workspaceId: string; tick: number }) {
    renders++;
    seen.push(useRunMenuActions(workspaceId, actions));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe, { workspaceId: "ws_a", tick: 0 })));
  await act(async () => root.render(createElement(Probe, { workspaceId: "ws_a", tick: 1 })));
  expect(seen[0]).toBe(actions);
  expect(seen[1]).toBe(actions);
  await act(async () => recordLastRunAction("ws_a", "test"));
  const ordered = seen.at(-1)!;
  expect(ordered.map((a) => a.id)).toEqual(["test", "dev", "storybook"]);
  await act(async () => root.render(createElement(Probe, { workspaceId: "ws_a", tick: 2 })));
  expect(seen.at(-1)).toBe(ordered);
  const before = renders;
  await act(async () => recordLastRunAction("ws_b", "storybook"));
  expect(renders).toBe(before);
  await act(async () => root.render(createElement(Probe, { workspaceId: "ws_b", tick: 3 })));
  expect(seen.at(-1)!.map((a) => a.id)).toEqual(["storybook", "dev", "test"]);
  await act(async () => root.unmount());
});
