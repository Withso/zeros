// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  electron: true,
  submit: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  onOpenChange: vi.fn(),
}));
vi.mock("../../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../../platform/runtime")>()),
  isElectron: () => s.electron,
  nativeInvoke: vi.fn(),
}));
vi.mock("../../../features/feedback/submit-feedback", () => ({
  submitFeedback: s.submit,
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...(await original<typeof import("../../../shared/ui/primitives/elements")>()),
  toast: { error: s.toastError, success: s.toastSuccess, info: vi.fn() },
}));

import { FeedbackDialog } from "../feedback-dialog";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

let container: HTMLDivElement;
let root: Root;

function render() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(FeedbackDialog, { open: true, onOpenChange: s.onOpenChange }),
      ),
    ),
  );
}

function logsBox(): HTMLInputElement | undefined {
  return [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
    (input) => input.closest("label")?.textContent?.includes("Include logs"),
  );
}

async function send(message: string) {
  const textarea = document.querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(textarea, message);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === "Send feedback",
  )!;
  await act(async () => {
    button.click();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  s.electron = true;
  s.submit.mockReset();
  // The logs never finish: the dialog must not wait for them.
  s.submit.mockResolvedValue({ logs: new Promise(() => {}) });
  s.toastSuccess.mockClear();
  s.toastError.mockClear();
  s.onOpenChange.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

describe("FeedbackDialog", () => {
  it("includes logs by default and says secrets are removed", () => {
    render();
    const box = logsBox();
    expect(box?.checked).toBe(true);
    expect(box?.closest("label")?.textContent).toContain("Include logs (secrets removed)");
  });

  it("closes as soon as the message is sent, with logs following", async () => {
    render();
    await send("It broke");

    expect(s.submit).toHaveBeenCalledWith({
      type: expect.any(String),
      message: "It broke",
      includeLogs: true,
    });
    expect(s.toastSuccess).toHaveBeenCalledTimes(1);
    expect(s.toastError).not.toHaveBeenCalled();
    expect(s.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("sends without logs when the box is unticked", async () => {
    render();
    act(() => logsBox()!.click());
    expect(logsBox()!.checked).toBe(false);
    await send("Just the message");

    expect(s.submit).toHaveBeenCalledWith(
      expect.objectContaining({ includeLogs: false }),
    );
  });

  it("never asks for logs outside the desktop app", async () => {
    s.electron = false;
    render();
    expect(logsBox()).toBeUndefined();
    await send("From the web");

    expect(s.submit).toHaveBeenCalledWith(
      expect.objectContaining({ includeLogs: false }),
    );
  });
});
