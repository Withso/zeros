// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/renderer/shared/ui/primitives";
import { RestartAgentDialog, restartStops } from "../restart-agent-dialog";

type Session = Parameters<typeof restartStops>[0];
const idle: Session = { status: "ready", backgroundTasks: [], workflows: [], waitingForBackgroundTasks: false };

describe("what the confirmation says", () => {
  const task = (name: string) => ({ taskId: name, name, startedAt: 1, updatedAt: 1 });
  it.each<[Session, number, string, string[], number]>([
    [{ ...idle, status: "streaming" }, 0, "Stops Claude's reply. The conversation stays.", [], 0],
    [{ ...idle, status: "streaming" }, 2, "Stops Claude's reply. The conversation stays, and queued messages are sent afterwards.", [], 0],
    [{ ...idle, backgroundTasks: [task("pnpm dev")] }, 0, "Stops what runs in the background. The conversation stays.", ["pnpm dev"], 0],
    [{ ...idle, status: "streaming", backgroundTasks: [task("pnpm dev")] }, 0, "Stops Claude's reply and what runs in the background. The conversation stays.", ["pnpm dev"], 0],
    [{ ...idle, status: "streaming", waitingForBackgroundTasks: true, backgroundTasks: ["1", "2", "3", "4", "5", "6"].map(task) }, 0,
      "Stops what runs in the background. The conversation stays.", ["1", "2", "3", "4"], 2],
    // A paused queue stays paused, so nothing is sent.
    [{ ...idle, status: "streaming", queuePaused: true }, 2, "Stops Claude's reply. The conversation stays.", [], 0],
    // The reply ended while the dialog was open, or only the engine knows what runs.
    [idle, 0, "Stops whatever is still running. The conversation stays.", [], 0],
  ])("names what stops (%#)", (session, queued, description, names, more) => {
    expect(restartStops(session, queued)).toEqual({ description, names, more });
  });
});

it("starts on Cancel, takes ⌘↩, and hands focus back to the message box", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onCancel = vi.fn(), onConfirm = vi.fn(), onCloseFocus = vi.fn();
  const press = (key: string, init: KeyboardEventInit = {}) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
  await act(async () => root.render(createElement(TooltipProvider, null,
    createElement(RestartAgentDialog, { session: { ...idle, status: "streaming" }, queuedCount: 0, onCancel, onConfirm, onCloseFocus }))));
  expect(document.activeElement?.textContent).toBe("Cancel");
  await press("Escape");
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onConfirm).not.toHaveBeenCalled();
  await press("Enter", { metaKey: true });
  expect(onConfirm).toHaveBeenCalledOnce();
  expect(onCloseFocus).not.toHaveBeenCalled();
  await act(async () => { root.unmount(); await new Promise(done => setTimeout(done, 20)); });
  expect(onCloseFocus).toHaveBeenCalledOnce();
  host.remove();
  vi.unstubAllGlobals();
});
