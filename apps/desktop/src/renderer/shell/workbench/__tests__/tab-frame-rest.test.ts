// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { ActivityScope } from "../../../shared/ui/loading/activity-scope";
import { SidebarStatusWord } from "../../sidebar-workspace-row-meta";
import { WorkbenchTabFrame } from "../tab-status";

vi.mock("../../../state/workbench-availability", () => ({
  useWorkbenchAvailability: (_folder: string, active: boolean) => ({ availability: { connection: "connected", since: 0 }, status: null, visible: active }),
  registerWorkbenchFrameVisibility: () => () => {},
  reconnectWorkbenchWorkspace: vi.fn(),
}));

// The Agents tab's "Working" and every loader in a workbench tab stand under this frame.
it.each([
  ["Local", "/repo/app"],
  ["Cloud", cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" })],
])("what moves in a %s workbench tab rests while Zeros isn't in front or the tab is hidden", async (_place, folder) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let front = true;
  document.hasFocus = () => front;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  const show = (active: boolean) => act(async () => root.render(createElement(ActivityScope.Provider, { value: true },
    createElement(WorkbenchTabFrame, { tab: { id: "a", type: "agents", title: "Agents" }, folder, active,
      children: createElement(SidebarStatusWord, { status: { label: "Working", tone: "working" } }) }))));
  const come = (to: boolean) => act(async () => { front = to; window.dispatchEvent(new Event(to ? "focus" : "blur")); });
  const resting = () => [...host.querySelectorAll("span")].filter(span => span.hasAttribute("data-resting")).map(span => span.textContent);
  await show(true);
  expect([host.textContent, resting()]).toEqual(["Working", []]);
  await come(false); expect(resting()).toEqual(["Working"]);
  await come(true); expect(resting()).toEqual([]);
  await show(false); expect(resting()).toEqual(["Working"]);
});
