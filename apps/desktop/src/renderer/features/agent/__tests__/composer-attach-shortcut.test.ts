// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { SHORTCUT_CATEGORIES } from "../../../../../shared/shortcut-table";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { ComposerAttachmentMenu } from "../composer-attachment-menu";
import { useAttachFilesShortcut } from "../use-attach-files-shortcut";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = "";
  root = null;
  host = null;
});
const mount = (element: ReturnType<typeof createElement>) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
};

describe("⌘U", () => {
  it("is listed once in the shortcuts sheet", () => {
    const owners = SHORTCUT_CATEGORIES.flatMap((category) => category.shortcuts)
      .filter((shortcut) => shortcut.keys.includes("⌘U"));
    expect(owners.map((shortcut) => [shortcut.id, shortcut.label])).toEqual([
      ["attach-files", "Attach files (in composer)"],
    ]);
  });

  function Composer({ enabled, onAttach }: { enabled: boolean; onAttach: () => void }) {
    const cardRef = useRef<HTMLDivElement | null>(null);
    useAttachFilesShortcut(cardRef, enabled, onAttach);
    return createElement("div", null,
      createElement("div", { ref: cardRef }, createElement("textarea", { "aria-label": "Message" })),
      createElement("input", { "aria-label": "Elsewhere" }));
  }
  const press = () => {
    const event = new KeyboardEvent("keydown", { key: "u", code: "KeyU", metaKey: true, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event;
  };

  it("opens the picker from the composer or with nothing focused", () => {
    const onAttach = vi.fn();
    mount(createElement(Composer, { enabled: true, onAttach }));
    document.querySelector<HTMLTextAreaElement>("[aria-label=Message]")!.focus();
    expect(press().defaultPrevented).toBe(true);
    (document.activeElement as HTMLElement).blur();
    press();
    expect(onAttach).toHaveBeenCalledTimes(2);
  });

  it("leaves the key alone in other fields and while the composer is inactive", () => {
    const onAttach = vi.fn();
    mount(createElement(Composer, { enabled: true, onAttach }));
    document.querySelector<HTMLInputElement>("[aria-label=Elsewhere]")!.focus();
    expect(press().defaultPrevented).toBe(false);
    act(() => root!.render(createElement(Composer, { enabled: false, onAttach })));
    document.querySelector<HTMLTextAreaElement>("[aria-label=Message]")!.focus();
    press();
    expect(onAttach).not.toHaveBeenCalled();
  });
});

describe("the composer + menu", () => {
  it("puts Add attachment next to the button, highlighted, with its shortcut", async () => {
    mount(createElement(TooltipProvider, null, createElement(ComposerAttachmentMenu, {
      concealed: false,
      onAttachFiles: () => {},
      onAttachTranscript: () => {},
      onLinkWorkspace: () => {},
      onIntent: () => {},
    })));
    const trigger = document.querySelector<HTMLButtonElement>("button[aria-label='Add attachment or link a workspace']")!;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
    const rows = [...document.querySelectorAll<HTMLElement>("[data-composer-attachment-menu] [role=menuitem]")];
    // The menu opens upward, so the last row is the one beside the button.
    expect(rows.map((row) => row.textContent)).toEqual([
      "Link workspaces",
      "Attach chat transcript",
      "Add attachment⌘U",
    ]);
    const attach = rows.at(-1)!;
    expect(document.activeElement).toBe(attach);
    expect(attach.getAttribute("aria-keyshortcuts")).toBe("Meta+U");
    expect(attach.querySelector("[data-slot=kbd-keys]")?.getAttribute("aria-hidden")).toBe("true");
  });
});
