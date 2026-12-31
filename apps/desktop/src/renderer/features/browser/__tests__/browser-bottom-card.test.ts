// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Globe } from "lucide-react";

import { FLOATING_SURFACE } from "../../../shared/ui/layout/surface";
import { BrowserBottomCard, BrowserBottomCardLayer, type BrowserBottomCardProps } from "../browser-bottom-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});
const mount = (props: BrowserBottomCardProps) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(React.createElement(BrowserBottomCard, props)));
  return host.querySelector<HTMLElement>('[data-slot="browser-bottom-card"]')!;
};
const classes = (element: Element | null) => new Set((element?.getAttribute("class") ?? "").split(/\s+/));

describe("BrowserBottomCard", () => {
  it("is the floating card: bg3, border2, 12px corners, the dropdown shadow, at most 520px", () => {
    const set = classes(mount({ title: "Saved" }));
    for (const cls of [
      ...FLOATING_SURFACE.split(" "),
      "border",
      "border-border2",
      "rounded-xl",
      "shadow-[var(--shadow-dropdown)]",
      "max-w-130",
      "w-full",
      "pointer-events-auto",
    ]) {
      expect(set, cls).toContain(cls);
    }
  });

  it("sits 12px from the tab body's left, right and bottom edges and passes clicks through its gaps", () => {
    const markup = renderToStaticMarkup(
      React.createElement(BrowserBottomCardLayer, null, React.createElement(BrowserBottomCard, { title: "A" })),
    );
    const layer = new Set(markup.match(/class="([^"]*)"/)![1]!.split(/\s+/));
    for (const cls of ["absolute", "inset-x-3", "bottom-3", "pointer-events-none", "items-center"]) {
      expect(layer, cls).toContain(cls);
    }
  });

  it("colours the icon by tone and announces errors at once, everything else politely", () => {
    const tones = { neutral: "text-fg2", ok: "text-green-text", warn: "text-yellow-text", error: "text-red-text" } as const;
    for (const [tone, cls] of Object.entries(tones) as Array<[keyof typeof tones, string]>) {
      const card = mount({ tone, title: tone });
      expect(card.getAttribute("role")).toBe(tone === "error" ? "alert" : "status");
      expect(card.getAttribute("data-tone")).toBe(tone);
      expect(classes(card.querySelector("svg"))).toContain(cls);
      act(() => root?.unmount());
    }
    const custom = mount({ tone: "ok", icon: Globe, title: "Custom" });
    expect(custom.querySelector("svg")?.getAttribute("class")).toContain("lucide-globe");
  });

  it("names itself by its title and describes itself by its one line", () => {
    const card = mount({ title: "Couldn’t check", description: "Zeros will keep checking." });
    const title = document.getElementById(card.getAttribute("aria-labelledby")!);
    const description = document.getElementById(card.getAttribute("aria-describedby")!);
    expect(title?.textContent).toBe("Couldn’t check");
    expect(description?.textContent).toBe("Zeros will keep checking.");
    expect(classes(description)).toContain("truncate");
    expect(mount({ title: "Alone" }).hasAttribute("aria-describedby")).toBe(false);
  });

  it("renders up to two focusable buttons and a close button, with no keycap text", () => {
    const first = vi.fn();
    const second = vi.fn();
    const onClose = vi.fn();
    const card = mount({
      title: "Allow camera?",
      actions: [
        { label: "Allow", onClick: first, variant: "primary" },
        { label: "Block", onClick: second },
      ],
      onClose,
    });
    const buttons = [...card.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual([
      "Allow",
      "Block",
      "Dismiss",
    ]);
    expect(buttons.every((button) => button.tabIndex >= 0)).toBe(true);
    act(() => buttons[0].click());
    act(() => buttons[1].click());
    act(() => buttons[2].click());
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(card.textContent?.toLowerCase()).not.toContain("esc");
  });

  it("gives a question its whole line in a narrow pane, with the buttons under it", () => {
    const question = mount({ tone: "warn", title: "This page may have changes that aren’t saved", actions: [{ label: "Leave", onClick: () => {} }, { label: "Stay", onClick: () => {} }] });
    expect(classes(question)).toContain("flex-wrap");
    const text = question.querySelector("span")!.parentElement!;
    expect(classes(text)).toContain("basis-45");
    // Where even they don't fit beside each other, none sticks out.
    for (const cls of ["ml-auto", "max-w-full", "flex-wrap"]) expect(classes(question.querySelector("button")!.parentElement)).toContain(cls);
    act(() => root?.unmount());
    const notice = mount({ title: "This page crashed", description: "You can reload it.", actions: [{ label: "Reload", onClick: () => {} }] });
    expect(classes(notice)).not.toContain("flex-wrap");
  });

  it("cuts nothing off words that end with a site", () => {
    const site = "Download “report.csv” from …in.security.check.evil.example:8443?";
    const [title, description] = [...mount({ title: site, description: site, whole: true }).querySelectorAll("span")];
    for (const line of [title!, description!]) {
      expect(classes(line)).toContain("wrap-anywhere");
      for (const cut of ["truncate", "line-clamp-2"]) expect(classes(line)).not.toContain(cut);
    }
    act(() => root?.unmount());
    expect(classes(mount({ title: site }).querySelector("span"))).toContain("line-clamp-2");
  });

  it("shows a busy action without losing its label, and omits the close button without onClose", () => {
    const card = mount({ title: "Retrying", actions: [{ label: "Try again", onClick: () => {}, loading: true }] });
    const button = card.querySelector("button")!;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.textContent).toContain("Try again");
    expect(card.querySelector('[aria-label="Dismiss"]')).toBeNull();
  });

  it("closes on Escape from inside the card without reaching outer handlers", () => {
    const onClose = vi.fn();
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    const card = mount({ title: "Popup blocked", actions: [{ label: "Open", onClick: () => {} }], onClose, closeLabel: "Close notice" });
    const button = card.querySelector("button")!;
    act(() => button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    expect(card.querySelector('[aria-label="Close notice"]')).not.toBeNull();
    document.removeEventListener("keydown", outer);
  });

  it("leaves Escape alone when it cannot close", () => {
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    const card = mount({ title: "Downloading", actions: [{ label: "Show", onClick: () => {} }] });
    act(() => card.querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(outer).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", outer);
  });
});
