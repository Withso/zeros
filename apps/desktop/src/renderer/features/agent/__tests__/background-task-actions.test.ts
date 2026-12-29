// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { BackgroundTasksCard } from "../background-task-activity";
import { BackgroundCommandOutput } from "../../../shell/workbench/tabs/background-command-output";

it.each([true, false])("gives a reused task ID fresh actions even if the old Stop settles late (gap: %s)", async gap => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div");
  const root = createRoot(node);
  let fail!: (error: Error) => void;
  const onStop = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  const render = (start?: number) => act(() => root.render(createElement(BackgroundTasksCard, {
    tasks: start ? [{ taskId: "shell", name: "watch", startedAt: start, updatedAt: start }] : [],
    active: false, onStop,
  })));
  const stop = () => node.querySelector<HTMLButtonElement>('[aria-label="Stop watch"]');
  try {
    await render(1);
    await act(() => stop()!.click());
    expect(stop()).toBeNull();
    if (gap) await render();
    await render(gap ? 1 : 2);
    expect(stop()).not.toBeNull();
    await act(async () => fail(new Error("Old failure")));
    expect(node.textContent).not.toContain("Old failure");
    await act(() => stop()!.click());
    await act(async () => fail(new Error("Try again")));
    expect(node.textContent).toContain("Try again");
    expect(stop()).not.toBeNull();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

const stopOutput = vi.fn();
vi.mock("../sessions-hooks", () => ({ useOptionalAgentSessions: () => ({ stopBackgroundTask: stopOutput }) }));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => null }));

it("clears an old Stop and its late error when the output switches to a new run of the same ID", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div");
  const root = createRoot(node);
  let fail!: (error: Error) => void;
  stopOutput.mockImplementation(() => new Promise<void>((_, reject) => { fail = reject; }));
  const render = (startedAt: number) => act(() => root.render(createElement(BackgroundCommandOutput, {
    command: { chatId: "chat", taskId: "shell", command: "watch", state: "running", startedAt },
    active: false, onBack: vi.fn(),
  })));
  try {
    await render(1);
    await act(() => Array.from(node.querySelectorAll("button")).find(b => b.textContent === "Stop")!.click());
    expect(node.textContent).toContain("Stopping…");
    await render(2);
    expect(node.textContent).not.toContain("Stopping…");
    await act(async () => fail(new Error("Old failure")));
    expect(node.textContent).not.toContain("Old failure");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
