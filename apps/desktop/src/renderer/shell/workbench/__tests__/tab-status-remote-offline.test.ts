// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteHostBridge, type RemoteHostCommands } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { resetWorkbenchAvailabilityForTests } from "../../../state/workbench-availability";
import { WorkbenchTabFrame } from "../tab-status";
import { workbenchSourcesFor, workbenchStatusKey } from "../tab-status-model";
import type { WorkbenchTab } from "../tab-model";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const folder = remoteWorkspaceKey({ hostId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" });
let root: Root, parent: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers({ now: 1_000 });
  root = createRoot(parent = document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  parent.remove();
  resetWorkbenchAvailabilityForTests();
  vi.useRealTimers();
});

/** A paired computer that isn't connected. */
function computer() {
  const bridge = new RemoteHostBridge({ active: () => true, commands: {} as RemoteHostCommands });
  const report = (paused?: true) => act(() => bridge.apply({ kind: "hosts", enabled: true, hosts: [{ hostId: "11111111-1111-4111-8111-111111111111", name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null,
    lastSeen: null, repositoryLabels: {}, connected: false, state: null, grant: { repositories: {} }, pairing: "a", ...(paused && { paused }) }] }));
  setRemoteRouter(bridge);
  onTestFinished(() => setRemoteRouter(null));
  report();
  return report;
}

it.each([
  [{ type: "files" }, "Offline. Connect to see its files."],
  [{ type: "files", filePath: "README.md" }, "Offline. Connect to see this file."],
  [{ type: "changes" }, "Offline. Connect to see its changes."],
  [{ type: "agents" }, "Offline. Connect to that computer first."],
  [{ type: "terminal" }, "Offline. Connect to that computer first."],
] as const)("another computer that is offline has no banner, however long, and an empty tab one line: %o", (wanted, line) => {
  computer();
  const tab = { id: "tab", title: wanted.type, ...wanted } as WorkbenchTab, sources = workbenchSourcesFor(workbenchStatusKey(folder, tab), folder);
  const read = (hasContent: boolean) => act(() => sources.update("body", { primary: true, pending: false, hasContent, error: new Error("not connected") }));
  read(true);
  act(() => root.render(createElement(WorkbenchTabFrame, { tab, folder, active: true, children: createElement("p", null, "README.md") })));
  for (const wait of [0, 50_000, 3_600_000]) {
    act(() => { vi.advanceTimersByTime(wait); });
    for (const hasContent of [true, false]) {
      read(hasContent);
      expect(parent.querySelector("[data-workbench-banner]")?.hasAttribute("hidden")).toBe(true);
      expect(parent.querySelector("[data-workbench-empty]")?.textContent).toBe(hasContent ? undefined : line);
      expect(parent.textContent).not.toMatch(/engine|Retry/);
    }
  }
  act(() => sources.remove("body"));
});

it.each(["files", "changes", "agents", "terminal"] as const)("while Zeros has paused connections an empty tab says so, and asks nobody to connect: %s", type => {
  const report = computer();
  report(true);
  const tab = { id: "tab", type, title: type } as WorkbenchTab, sources = workbenchSourcesFor(workbenchStatusKey(folder, tab), folder);
  act(() => sources.update("body", { primary: true, pending: false, hasContent: false, error: new Error("not connected") }));
  act(() => root.render(createElement(WorkbenchTabFrame, { tab, folder, active: true, children: createElement("p", null, "README.md") })));
  const line = () => parent.querySelector("[data-workbench-empty]")?.textContent;
  expect(line()).toBe("Paused by Zeros.");
  report();
  expect(line()).toMatch(/^Offline\. Connect to /);
  act(() => sources.remove("body"));
});

it("leaves a public page alone: it loads without that computer", () => {
  const tab = { id: "tab", type: "browser", title: "Docs", url: "https://example.com/" } as WorkbenchTab;
  act(() => root.render(createElement(WorkbenchTabFrame, { tab, folder, active: true, children: createElement("p", null, "A page") })));
  expect(parent.querySelector("[data-workbench-empty]")).toBeNull();
});
