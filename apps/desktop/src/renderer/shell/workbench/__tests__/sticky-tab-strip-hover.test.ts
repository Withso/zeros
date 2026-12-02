// @vitest-environment jsdom

import { act, createElement, type MouseEvent as ReactMouseEvent } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  useStickyTabStrip,
  STICKY_TAB_NAV_CLS,
  STICKY_TAB_ROW_CLS,
  STICKY_TAB_VIEWPORT_CLS,
} from "../../use-sticky-tab-strip";

const scopes = [
  {
    label: "Local workbench tabs",
    folder: "/Users/devin/project",
    tabAttr: "data-workbench-tab" as const,
  },
  {
    label: "cloud workbench tabs",
    folder:
      "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    tabAttr: "data-workbench-tab" as const,
  },
  {
    label: "Local terminal tabs",
    folder: "/Users/devin/project",
    tabAttr: "data-terminal-tab" as const,
  },
  {
    label: "cloud terminal tabs",
    folder:
      "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    tabAttr: "data-terminal-tab" as const,
  },
];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let originalElementFromPoint: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  originalElementFromPoint = Object.getOwnPropertyDescriptor(
    document,
    "elementFromPoint",
  );
  if (!originalElementFromPoint) {
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => null,
    });
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalElementFromPoint) {
    Object.defineProperty(document, "elementFromPoint", originalElementFromPoint);
  } else {
    Reflect.deleteProperty(document, "elementFromPoint");
  }
});

function PointerTabStrip({
  tabAttr,
  resetKey,
  onActivate,
  onClose,
}: {
  tabAttr: `data-${string}`;
  resetKey: string;
  onActivate(): void;
  onClose(): void;
}) {
  const strip = useStickyTabStrip({
    activeKey: "agents",
    resetKey,
    tabCount: 2,
    tabAttr,
  });
  const attrs = { [tabAttr]: "true" };

  const closeButton = createElement(
    "button",
    {
      type: "button",
      "data-close-button": "",
      onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        onClose();
      },
    },
    "×",
  );
  const tab = createElement(
    "div",
    {
      ...attrs,
      ref: (node: HTMLDivElement | null) => strip.registerTab("setup", node),
      role: "tab",
      "data-tab-key": "setup",
      onClick: onActivate,
    },
    createElement("span", { "data-tab-label": "" }, "Setup"),
    createElement("div", { "data-close-overlay": "" }, closeButton),
  );
  const agentsTab = createElement(
    "div",
    {
      ...attrs,
      ref: (node: HTMLDivElement | null) => strip.registerTab("agents", node),
      role: "tab",
      "data-tab-key": "agents",
    },
    "Agents",
  );
  const lane = createElement("div", { className: STICKY_TAB_ROW_CLS }, agentsTab, tab);
  const nav = createElement(
    "div",
    {
      ref: strip.navRef,
      className: STICKY_TAB_NAV_CLS,
      role: "tablist",
      ...strip.navProps,
    },
    lane,
  );
  return createElement("div", { className: STICKY_TAB_VIEWPORT_CLS }, nav);
}

describe.each(scopes)("sticky tab hover for $label", ({ folder, tabAttr }) => {
  it("keeps the tab hovered when the pointer moves from its label to Close", async () => {
    const onActivate = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        createElement(PointerTabStrip, {
          tabAttr,
          resetKey: folder,
          onActivate,
          onClose,
        }),
      );
    });

    const nav = host.querySelector<HTMLElement>("[role=tablist]");
    const tab = host.querySelector<HTMLElement>(`[data-tab-key="setup"]`);
    const label = host.querySelector<HTMLElement>("[data-tab-label]");
    const closeButton = host.querySelector<HTMLButtonElement>("[data-close-button]");
    expect(nav).not.toBeNull();
    expect(tab).not.toBeNull();
    expect(label).not.toBeNull();
    expect(closeButton).not.toBeNull();
    if (!nav || !tab || !label || !closeButton) {
      throw new Error("Sticky tab strip fixture is incomplete");
    }

    Object.defineProperty(nav, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, right: 120, bottom: 40 }),
    });
    Object.defineProperty(nav, "clientWidth", { value: 120 });
    Object.defineProperty(nav, "scrollWidth", { value: 120 });
    Object.defineProperty(tab, "offsetWidth", { value: 60 });
    Object.defineProperty(host.querySelector("[data-tab-key=agents]"), "offsetWidth", {
      value: 60,
    });
    const elementFromPoint = vi
      .spyOn(document, "elementFromPoint")
      .mockReturnValue(null);

    const move = (target: HTMLElement, clientX: number) => {
      const event = new MouseEvent("pointermove", {
        bubbles: true,
        clientX,
        clientY: 12,
      });
      Object.defineProperty(event, "pointerType", { value: "mouse" });
      act(() => target.dispatchEvent(event));
    };

    move(label, 16);
    expect(tab?.dataset.hovered).toBe("true");

    move(closeButton, 32);
    expect(tab?.dataset.hovered).toBe("true");
    expect(elementFromPoint).not.toHaveBeenCalled();

    act(() =>
      closeButton.dispatchEvent(
        new MouseEvent("wheel", {
          bubbles: true,
          clientX: 32,
          clientY: 12,
        }),
      ),
    );
    expect(tab?.dataset.hovered).toBe("true");
    expect(elementFromPoint).not.toHaveBeenCalled();

    elementFromPoint.mockReturnValue(label);
    act(() => nav.dispatchEvent(new Event("scroll", { bubbles: true })));
    expect(elementFromPoint).toHaveBeenCalledOnce();
    expect(tab?.dataset.hovered).toBe("true");

    await act(async () => closeButton?.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(onActivate).not.toHaveBeenCalled();
  });
});
