// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const runInfo = vi.hoisted(() => vi.fn(async (_input: { workspaceId: string }) => ({ actions: [] })));
vi.mock("../../../platform/git", async original => ({ ...await original<typeof import("../../../platform/git")>(), workspaceRunInfo: runInfo }));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => null }));
import { useWorkspaceRunActivitySync } from "../run-activity-store";

const SELECTED = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const OTHER = "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333";
const LOCAL = "/run-activity-fixtures/personal";
afterEach(() => { runInfo.mockClear(); document.body.replaceChildren(); });

function Sync({ selected }: { selected: string | null }) {
  useWorkspaceRunActivitySync([{ id: "selected", path: SELECTED }, { id: "other", path: OTHER }, { id: "local", path: LOCAL }], selected);
  return null;
}

// Conductor calls a cloud workspace's VM only while it is the selected one; every Local workspace is read on this Mac.
it("reads run activity for Local workspaces and only the selected cloud workspace", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(h(Sync, { selected: SELECTED })));
  expect(runInfo.mock.calls.map(([input]) => input.workspaceId).sort()).toEqual(["local", "selected"]);
  runInfo.mockClear();
  await act(async () => root.render(h(Sync, { selected: LOCAL })));
  expect(runInfo.mock.calls.map(([input]) => input.workspaceId).filter(id => id !== "local")).toEqual([]);
  await act(async () => root.unmount());
});
