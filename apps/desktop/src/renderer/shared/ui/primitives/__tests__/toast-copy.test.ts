// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastCard, toastCopyText } from "../elements/toast";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const clipboard = vi.hoisted(() => ({ writes: [] as string[] }));
vi.mock("@/renderer/shared/lib/clipboard", () => ({
  copyToClipboardWithFallback: async (text: string) => { clipboard.writes.push(text); return true; },
}));

let host: HTMLDivElement;
let root: Root;
const render = (element: ReturnType<typeof createElement>) => act(() => root.render(element));
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

beforeEach(() => {
  vi.useFakeTimers();
  clipboard.writes = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("an error toast's Copy icon", () => {
  it("sits by the close button and copies the title, description and details, then shows the Copied tick", async () => {
    render(createElement(ToastCard, {
      id: "t", variant: "error", message: "Couldn't discard app.ts",
      description: createElement("span", null, "Refresh the changes, then try again."),
      details: "fatal: unable to unlink app.ts",
    }));
    const copy = button("Copy")!;
    expect(copy.nextElementSibling?.getAttribute("aria-label")).toBe("Dismiss");
    await act(async () => { copy.click(); });
    expect(clipboard.writes).toEqual([
      "Couldn't discard app.ts\nRefresh the changes, then try again.\nfatal: unable to unlink app.ts",
    ]);
    expect(button("Copied")).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1500); });
    expect(button("Copy")).not.toBeNull();
  });

  it("is only on error toasts", () => {
    for (const variant of ["default", "success", "warning", "info"] as const) {
      render(createElement(ToastCard, { id: variant, variant, message: "Saved" }));
      expect(button("Copy"), variant).toBeNull();
      expect(button("Dismiss"), variant).not.toBeNull();
    }
  });

  it("leaves out parts the toast does not have", () => {
    expect(toastCopyText({ title: "Couldn't push", description: "  ", details: undefined })).toBe("Couldn't push");
  });
});
