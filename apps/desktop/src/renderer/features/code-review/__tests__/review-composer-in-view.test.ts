// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewComposer } from "../review-composer";
import { ReviewDraftStore } from "../review-draft-store";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let cleanup: (() => void) | null = null;
const scrollIntoView = Element.prototype.scrollIntoView;
afterEach(() => { cleanup?.(); cleanup = null; Element.prototype.scrollIntoView = scrollIntoView; document.body.innerHTML = ""; });

function type(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("review comment box while typing", () => {
  it("keeps its buttons in view as the user's text grows it, and only then", () => {
    const reveal = vi.fn();
    Element.prototype.scrollIntoView = reveal;
    const store = new ReviewDraftStore();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanup = () => act(() => root.unmount());
    act(() => root.render(createElement(TooltipProvider, null, createElement(ReviewComposer, {
      store, draftKey: "new:a", label: "Line 12", active: true,
      onSubmit: async () => {}, onCancel: () => {},
    }))));
    expect(reveal).not.toHaveBeenCalled();
    const textarea = host.querySelector("textarea")!;
    type(textarea, "A long review comment\nwith more lines");
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(reveal.mock.instances[0]).toBe(host.querySelector("[data-review-composer-footer]"));
    expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
    // A draft restored or changed elsewhere does not move the view.
    act(() => store.setBody("new:a", "Restored"));
    expect(reveal).toHaveBeenCalledTimes(1);
  });
});
