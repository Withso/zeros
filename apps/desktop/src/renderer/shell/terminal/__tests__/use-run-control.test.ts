// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  startRun: vi.fn(),
  toast: { info: vi.fn(), error: vi.fn() },
  store: {
    sessions: [] as { id: string; alive: boolean }[],
    createSession: vi.fn(),
    forceCloseSession: vi.fn(),
  },
  workspace: { id: "ws_run_control", path: "/w/run", repoRoot: "/w/repo" },
  resolved: {
    effective: {
      scripts: {
        run_actions: [
          { id: "dev", name: "Dev", command: "pnpm dev", default: true },
          { id: "test", name: "Test", command: "pnpm test" },
        ],
      },
    },
  },
}));

vi.mock("../../../platform/runtime", () => ({
  nativeListen: async (_event: string, callback: () => void) => {
    fx.listeners.add(callback);
    return () => fx.listeners.delete(callback);
  },
}));
vi.mock("../../../state/use-active-workspace", () => ({
  useActiveWorkspace: () => ({ workspace: fx.workspace }),
}));
vi.mock("../../../state/local-main-workspace", () => ({
  isLocalMainWorkspace: () => false,
}));
vi.mock("../../../features/settings/use-settings", () => ({
  useResolvedSettings: () => ({ resolved: fx.resolved, error: null }),
}));
vi.mock("../../../platform/pty", () => ({ ptyKill: vi.fn() }));
vi.mock("../../../platform/git", () => ({
  workspaceStartRun: fx.startRun,
  workspaceStopRun: vi.fn(),
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: fx.toast }));
vi.mock("../terminal-store", () => {
  const useTerminalStore = Object.assign(
    (select: (state: typeof fx.store) => unknown) => select(fx.store),
    { getState: () => fx.store },
  );
  return { useTerminalStore };
});
vi.mock("../../workbench/open-terminal", () => ({
  openWorkbenchTerminal: vi.fn(),
}));
vi.mock("../../../state/workspace-store", () => ({
  recordWorkspaceActivity: vi.fn(),
}));

const { useRunControl } = await import("../use-run-control");
const { useRunShortcut } = await import("../use-run-shortcut");
const { peekLastRunAction, recordLastRunAction, forgetLastRunActions } =
  await import("../last-run-action");

type Control = ReturnType<typeof useRunControl>;
let control!: Control;
function Probe() {
  control = useRunControl("/w/run", "/w/run");
  useRunShortcut({
    control,
    runStatuses: {},
    active: true,
    onRevealTerminal: vi.fn(),
  });
  return null;
}

let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fx.startRun.mockReset();
  fx.toast.info.mockReset();
  fx.toast.error.mockReset();
  forgetLastRunActions([fx.workspace.id]);
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
});
afterEach(async () => {
  await act(async () => root.unmount());
});

const started = () => fx.startRun.mock.calls.map(([args]) => args.actionId);

it("Cmd+R starts the default script after another script ran last", async () => {
  fx.startRun.mockResolvedValue({ hasCommand: true });
  recordLastRunAction(fx.workspace.id, "test");
  // Mount after recording so the control reads the remembered run from the start.
  await act(async () => root.unmount());
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  expect(fx.listeners.size).toBe(1);
  await act(async () => {
    for (const listener of fx.listeners) listener();
  });
  expect(started()).toEqual(["dev"]);
  expect(peekLastRunAction(fx.workspace.id)).toBe("dev");
});

it("records a run only after the engine starts it", async () => {
  fx.startRun.mockResolvedValue({ hasCommand: true });
  await act(async () => control.startRun("test"));
  expect(started()).toEqual(["test"]);
  expect(peekLastRunAction(fx.workspace.id)).toBe("test");
});

it.each([
  ["a confirmation request", () => fx.startRun.mockResolvedValue({ hasCommand: true, confirmation: "token" })],
  ["a missing command", () => fx.startRun.mockResolvedValue({ hasCommand: false })],
  ["a cancelled start", () => fx.startRun.mockResolvedValue({ hasCommand: true, cancelled: true })],
  ["a thrown error", () => fx.startRun.mockRejectedValue(new Error("engine down"))],
])("does not record %s", async (_label, respond) => {
  respond();
  await act(async () => control.startRun("test"));
  expect(started()).toEqual(["test"]);
  expect(peekLastRunAction(fx.workspace.id)).toBeNull();
});
