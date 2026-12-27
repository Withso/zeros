// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../shared/ui/focus-navigation";
import { requestNavigationFocus, settleNavigationFocus } from "../../../shared/ui/navigation-focus";
import { listenForComposerFocusRequests, requestComposerFocus, scheduleComposerFocus } from "../composer-focus-handoff";

let composer: HTMLElement, reviewTab: HTMLElement;
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const schedule = () => scheduleComposerFocus(composer, () => true, () => composer.focus());

beforeEach(() => {
  document.body.innerHTML = `
    <div data-pane-root><div contenteditable="true" tabindex="0" id="composer"></div></div>
    <aside><button id="review">Review</button></aside>`;
  composer = document.getElementById("composer")!;
  reviewTab = document.getElementById("review")!;
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  settleNavigationFocus();
});
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; });

describe("the composer after a route is published", () => {
  it("takes the keyboard from the workbench after ⌘T or a sidebar click", async () => {
    reviewTab.focus();
    requestNavigationFocus();
    schedule();
    await settle();
    expect(document.activeElement).toBe(composer);
  });

  it("still leaves the workbench alone when nothing was navigated to", async () => {
    reviewTab.focus();
    schedule();
    await settle();
    expect(document.activeElement).toBe(reviewTab);
  });

  it("yields to a click the person made after the navigation", async () => {
    reviewTab.focus();
    requestNavigationFocus();
    window.dispatchEvent(new Event("pointerdown"));
    schedule();
    await settle();
    expect(document.activeElement).toBe(reviewTab);
  });

  it("takes the keyboard when a link brings the window forward after the route committed", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    requestNavigationFocus();
    schedule();
    await settle();
    expect(document.activeElement).not.toBe(composer);
    // Coming forward: the page becomes visible, then the window gains focus.
    focused.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    expect(document.activeElement).toBe(composer);
  });

  it("is not held off by focus left behind in a hidden retained surface", async () => {
    document.body.insertAdjacentHTML("beforeend", `<div id="deck"><textarea id="hidden-terminal"></textarea></div>`);
    document.getElementById("hidden-terminal")!.focus();
    // Hidden in place: Chromium keeps the focus there until its next rendering update.
    document.getElementById("deck")!.setAttribute("inert", "");
    schedule();
    await settle();
    expect(document.activeElement).toBe(composer);
  });
});

describe("text selected when another chat takes over", () => {
  const select = (element: Element) => document.getSelection()!.selectAllChildren(element);
  beforeEach(() => {
    composer.textContent = "A draft";
    document.body.insertAdjacentHTML("beforeend",
      `<div data-pane-root id="other"><p>An answer</p><div id="box"><div contenteditable="true" tabindex="0">Select me</div></div></div>`);
  });
  afterEach(() => document.getSelection()!.removeAllRanges());

  it("does not keep the keyboard in the message box that was left", async () => {
    const box = document.getElementById("box")!;
    (box.firstElementChild as HTMLElement).focus();
    select(box.firstElementChild!);
    box.setAttribute("inert", "");
    schedule();
    await settle();
    expect(document.activeElement).toBe(composer);
  });

  it("does not keep it from the box it is in, when that chat comes back", async () => {
    select(composer);
    schedule();
    await settle();
    expect(document.activeElement).toBe(composer);
  });

  it("stays when it is in an answer", async () => {
    select(document.querySelector("#other p")!);
    schedule();
    await settle();
    expect(document.activeElement).not.toBe(composer);
    expect(document.getSelection()!.toString()).toBe("An answer");
  });
});

describe("a requested composer handoff", () => {
  it("stops when the composer unsubscribes before it runs", async () => {
    const stop = listenForComposerFocusRequests(composer, () => true, () => composer.focus());
    requestComposerFocus();
    stop();
    await settle();
    expect(document.activeElement).not.toBe(composer);
  });

  it("still leaves the workbench alone when focus is live there", async () => {
    const stop = listenForComposerFocusRequests(composer, () => true, () => composer.focus());
    reviewTab.focus();
    requestComposerFocus();
    await settle();
    stop();
    expect(document.activeElement).toBe(reviewTab);
  });
});
