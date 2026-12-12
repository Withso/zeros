// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RunControl } from "../use-run-control";

const listeners = new Set<() => void>();
vi.mock("../../../platform/runtime", () => ({
  nativeListen: async (_event: string, callback: () => void) => {
    listeners.add(callback);
    return () => listeners.delete(callback);
  },
}));

const { useRunShortcut } = await import("../use-run-shortcut");
const { recordLastRunAction, orderRunActionsForMenu } = await import(
  "../last-run-action"
);

it("Cmd+R runs the default script after another script ran last", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const actions = [
    { id: "dev", name: "Dev", command: "pnpm dev", isDefault: true },
    { id: "test", name: "Test", command: "pnpm test", isDefault: false },
  ] as RunControl["actions"];
  const startRun = vi.fn();
  const control: RunControl = {
    actions,
    actionsReady: true,
    actionsError: null,
    defaultAction: actions[0]!,
    runIdFor: (id) => `run-${id}`,
    startRun,
    stopRun: vi.fn(),
  };
  recordLastRunAction("ws_shortcut", "test");
  expect(orderRunActionsForMenu(actions, "test")[0]!.id).toBe("test");
  function Probe() {
    useRunShortcut({
      control,
      runStatuses: {},
      active: true,
      onRevealTerminal: vi.fn(),
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  expect(listeners.size).toBe(1);
  for (const listener of listeners) listener();
  expect(startRun).toHaveBeenCalledExactlyOnceWith("dev");
  await act(async () => root.unmount());
});
