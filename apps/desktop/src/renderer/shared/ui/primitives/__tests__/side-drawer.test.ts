// @vitest-environment jsdom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SideDrawer, SideDrawerBody, SideDrawerHeader, sideDrawerMode, type SideDrawerMode } from "../side-drawer";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "../tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const ITEMS = ["alpha", "beta"];

interface ListProps { mode: SideDrawerMode; active?: boolean; tooltip?: boolean; initialFocus?: "title" | "first-control"; control?: boolean }

function List({ mode, active = true, tooltip = false, initialFocus, control = false }: ListProps) {
  const [open, setOpen] = useState<string | null>(null);
  const last = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  return createElement("div", { className: "relative" },
    // Another pane with an open tooltip that does not involve the drawer.
    tooltip ? createElement("div", { "data-other-pane": "" },
      createElement(TooltipRoot, { defaultOpen: true },
        createElement(TooltipTrigger, null, "Other"),
        createElement(TooltipContent, null, "Other help"))) : null,
    createElement("div", { ref: listRef, "data-list": "", ...(open && mode === "full" ? { inert: "" } : {}) },
      ITEMS.map((item) => createElement("button", {
        key: item, type: "button", "data-row": item, "data-selected": item === open || undefined,
        onClick: () => { last.current = item; setOpen(item); },
      }, item))),
    createElement(SideDrawer, {
      open: open !== null, mode, active, onClose: () => setOpen(null), escapeScope: listRef,
      ...(initialFocus ? { initialFocus } : {}),
      returnFocusTo: () => host.querySelector<HTMLElement>(`[data-row="${last.current}"]`),
    }, open ? [
      createElement(SideDrawerHeader, { key: "header", title: open }),
      createElement(SideDrawerBody, { key: "body" },
        createElement("p", { "data-content": open }, `${open} details`),
        control ? createElement("button", { type: "button", "data-control": "" }, "Use") : null),
    ] : null));
}

const render = (mode: SideDrawerMode, props: Omit<ListProps, "mode"> = {}) =>
  act(() => root.render(createElement(TooltipProvider, null, createElement(List, { mode, ...props }))));
const row = (item: string) => host.querySelector<HTMLButtonElement>(`[data-row="${item}"]`)!;
const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');
const click = (element: HTMLElement) => act(() => element.click());
const escape = (target: Element) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === name || element.textContent === name);

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("sideDrawerMode", () => {
  it("fills the host below 880px and sits at the side otherwise", () => {
    expect(sideDrawerMode(null)).toBe("side");
    expect(sideDrawerMode(879)).toBe("full");
    expect(sideDrawerMode(880)).toBe("side");
  });
});

describe("a side drawer", () => {
  it("is a non-modal dialog half the host wide, named by its title, which takes focus on open", () => {
    render("side");
    click(row("alpha"));
    const drawer = dialog()!;
    expect(drawer.hasAttribute("aria-modal")).toBe(false);
    expect(drawer.classList).toContain("w-1/2");
    expect(drawer.classList).toContain("absolute");
    expect(drawer.className).not.toMatch(/scrim|z-modal|fixed/);
    expect(document.getElementById(drawer.getAttribute("aria-labelledby")!)!.textContent).toBe("alpha");
    expect(document.activeElement?.textContent).toBe("alpha");
    expect(document.activeElement?.tagName).toBe("H2");
  });

  it("with first-control focus lands on the body's first control, else on its title", () => {
    render("side", { initialFocus: "first-control", control: true });
    click(row("alpha"));
    expect(document.activeElement?.getAttribute("data-control")).toBe("");
    act(() => root.unmount());
    root = createRoot(host);
    render("side", { initialFocus: "first-control" });
    click(row("alpha"));
    expect(document.activeElement?.tagName).toBe("H2");
  });

  it("swaps content in place: another row keeps the one drawer instance", () => {
    render("side");
    click(row("alpha"));
    const first = dialog();
    click(row("beta"));
    expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(dialog()).toBe(first);
    expect(host.querySelector("[data-content]")!.getAttribute("data-content")).toBe("beta");
    expect(row("beta").hasAttribute("data-selected")).toBe(true);
    expect(row("alpha").hasAttribute("data-selected")).toBe(false);
  });

  it("Escape closes it and returns focus to the row that opened it", () => {
    render("side");
    click(row("alpha"));
    click(row("beta"));
    escape(dialog()!.querySelector("h2")!);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(row("beta"));
  });

  it("Escape on the list behind it closes it too, but not while a menu or modal owns Escape", () => {
    render("side");
    click(row("alpha"));
    row("alpha").focus();
    // A menu handles its Escape first and marks it handled.
    const claim = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener("keydown", claim, { capture: true });
    escape(row("alpha"));
    document.removeEventListener("keydown", claim, { capture: true });
    expect(dialog()).not.toBeNull();
    // Escape inside a menu belongs to the menu.
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const item = document.createElement("button");
    menu.append(item);
    dialog()!.append(menu);
    escape(item);
    menu.remove();
    expect(dialog()).not.toBeNull();
    // A modal open anywhere owns Escape.
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    escape(row("alpha"));
    expect(dialog()).not.toBeNull();
    modal.remove();
    escape(row("alpha"));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(row("alpha"));
  });

  it("a tooltip or list open in another pane does not keep Escape from closing it", () => {
    render("side", { tooltip: true });
    click(row("alpha"));
    expect(document.querySelector("[data-radix-popper-content-wrapper]")).not.toBeNull();
    // The open tooltip is the top layer: the first Escape dismisses it alone.
    escape(dialog()!.querySelector("h2")!);
    expect(document.querySelector("[data-radix-popper-content-wrapper]")).toBeNull();
    expect(dialog()).not.toBeNull();
    // A tooltip wrapper still leaving and a list in another pane own no Escape.
    const leaving = document.createElement("div");
    leaving.setAttribute("data-radix-popper-content-wrapper", "");
    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    document.body.append(leaving, listbox);
    escape(dialog()!.querySelector("h2")!);
    leaving.remove();
    listbox.remove();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(row("alpha"));
  });

  it("on a hidden surface it takes no focus and leaves Escape alone", () => {
    render("side");
    click(row("alpha"));
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    render("full", { active: false });
    expect(document.activeElement).toBe(outside);
    escape(row("alpha"));
    expect(dialog()).not.toBeNull();
    render("full", { active: true });
    expect(document.activeElement?.tagName).toBe("H2");
    outside.remove();
  });

  it("× closes it and returns focus to the row", () => {
    render("side");
    click(row("alpha"));
    click(button("Close")!);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(row("alpha"));
  });

  it("switching to full mode keeps the same item open, with ← before the title and × kept", () => {
    render("side");
    click(row("beta"));
    const drawer = dialog();
    render("full");
    expect(dialog()).toBe(drawer);
    expect(drawer!.dataset.sideDrawer).toBe("full");
    expect(drawer!.classList).toContain("inset-0");
    expect(drawer!.classList).not.toContain("w-1/2");
    expect(host.querySelector("[data-content]")!.getAttribute("data-content")).toBe("beta");
    expect(button("Back")).toBeDefined();
    expect(button("Close")).toBeDefined();
    expect(host.querySelector("[data-list]")!.hasAttribute("inert")).toBe(true);
    render("side");
    expect(dialog()).toBe(drawer);
    expect(host.querySelector("[data-content]")!.getAttribute("data-content")).toBe("beta");
  });

  it("Back returns to the list with the row focused", () => {
    render("full");
    click(row("alpha"));
    click(button("Back")!);
    expect(dialog()).toBeNull();
    expect(host.querySelector("[data-list]")!.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(row("alpha"));
  });

  it("enters with the base duration and honours reduced motion", () => {
    render("side");
    click(row("alpha"));
    for (const cls of ["animate-in", "fade-in-0", "duration-base", "ease-standard", "motion-reduce:animate-none"])
      expect(dialog()!.classList, cls).toContain(cls);
  });
});

describe("SideDrawerHeader status", () => {
  it("sits after the title and stays out of the dialog's name", () => {
    act(() => root.render(createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
      createElement(SideDrawerHeader, { title: "docs", status: createElement("span", { "data-badge": "" }, "Connected") }))));
    const title = host.querySelector("h2")!;
    expect(title.textContent).toBe("docs");
    expect(dialog()!.getAttribute("aria-labelledby")).toBe(title.id);
    const status = host.querySelector("[data-side-drawer-status]")!;
    expect(status.previousElementSibling).toBe(title);
    expect(status.textContent).toBe("Connected");
    expect(title.className).not.toContain("flex-1");
    expect(status.className).toContain("flex-1");
  });
});

describe("SideDrawerHeader onBack", () => {
  it.each(["side", "full"] as const)("goes back a step in %s mode and keeps the drawer open", (mode) => {
    const steps: string[] = [];
    act(() => root.render(createElement(SideDrawer, { open: true, mode, onClose: () => steps.push("closed") },
      createElement(SideDrawerHeader, { title: "Custom server", onBack: () => steps.push("back") }))));
    act(() => button("Back")!.click());
    expect(steps).toEqual(["back"]);
    expect(button("Close")).toBeDefined();
    expect(host.querySelector("h2")!.textContent).toBe("Custom server");
  });
});

