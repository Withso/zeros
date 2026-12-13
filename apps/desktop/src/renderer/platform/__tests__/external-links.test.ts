// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { externalLinkActivation, installExternalLinkRouter } from "../external-links";

let opened: string[] = [];
let deferred: Array<() => void> = [];
let uninstall: (() => void) | null = null;

function install(mac = false, location: Pick<Location, "protocol" | "origin"> = window.location) {
  uninstall = installExternalLinkRouter({
    target: { addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window), location: location as Location },
    mac,
    open: (url) => opened.push(url),
    defer: (run) => deferred.push(run),
  });
}

function link(href: string, attributes: Record<string, string> = {}, doc: Document = document) {
  const anchor = doc.createElement("a");
  anchor.href = href;
  anchor.textContent = "link";
  for (const [name, value] of Object.entries(attributes)) anchor.setAttribute(name, value);
  const label = doc.createElement("span");
  anchor.append(label);
  doc.body.append(anchor);
  return { anchor, label };
}

/** Dispatches like Chromium, then runs what the router deferred past every handler. */
function press(target: Element, init: MouseEventInit & { type?: "click" | "auxclick" } = {}) {
  const event = new MouseEvent(init.type ?? "click", { bubbles: true, cancelable: true, composed: true, ...init });
  // Run the router's deferred check as the last handler, then keep jsdom from
  // following the link (it implements no navigation).
  const view = target.ownerDocument.defaultView!;
  const last = (seen: Event) => {
    if (seen !== event) return;
    for (const run of deferred.splice(0)) run();
    seen.preventDefault();
  };
  view.addEventListener(event.type, last);
  target.dispatchEvent(event);
  view.removeEventListener(event.type, last);
  for (const run of deferred.splice(0)) run();
  return event;
}

beforeEach(() => {
  opened = [];
  deferred = [];
  document.body.innerHTML = "";
});
afterEach(() => {
  uninstall?.();
  uninstall = null;
});

describe("app link router", () => {
  it("opens an app link that would open a new window in the person's browser", () => {
    install();
    const { label } = link("https://github.com/withso/zeros/pull/1", { target: "_blank", rel: "noreferrer" });
    press(label);
    expect(opened).toEqual(["https://github.com/withso/zeros/pull/1"]);
  });

  it("leaves a link an app handler routed inside the app", () => {
    install();
    const { anchor } = link("https://github.com/withso/zeros/pull/2", { target: "_blank" });
    anchor.addEventListener("click", (event) => event.preventDefault());
    press(anchor);
    expect(opened).toEqual([]);
  });

  it("still opens a link whose handler stops propagation", () => {
    install();
    const { anchor } = link("https://zeros.build/changelog", { target: "_blank" });
    anchor.addEventListener("click", (event) => event.stopPropagation());
    press(anchor);
    expect(opened).toEqual(["https://zeros.build/changelog"]);
  });

  it("leaves same-window links to main's navigation guard", () => {
    install();
    for (const target of [null, "_self", "_top", "_parent"]) {
      const { anchor } = link("https://zeros.build/", target ? { target } : {});
      press(anchor);
    }
    expect(opened).toEqual([]);
  });

  it("follows Chromium's new-window chords for each platform", () => {
    install(false);
    const { anchor } = link("https://zeros.build/a");
    press(anchor, { ctrlKey: true });
    press(anchor, { shiftKey: true });
    press(anchor, { metaKey: true }); // Not a new-tab chord off macOS.
    expect(opened).toEqual(["https://zeros.build/a", "https://zeros.build/a"]);
    uninstall?.();
    opened = [];
    install(true);
    press(anchor, { metaKey: true });
    press(anchor, { ctrlKey: true }); // The context-menu chord on macOS.
    expect(opened).toEqual(["https://zeros.build/a"]);
  });

  it("opens a middle click and ignores the other buttons and Alt (a download)", () => {
    install();
    const { anchor } = link("https://zeros.build/b");
    press(anchor, { type: "auxclick", button: 1 });
    press(anchor, { type: "auxclick", button: 2 });
    press(anchor, { type: "click", button: 1 });
    const blank = link("https://zeros.build/c", { target: "_blank" }).anchor;
    press(blank, { altKey: true });
    const download = link("https://zeros.build/d", { target: "_blank", download: "" }).anchor;
    press(download);
    expect(opened).toEqual(["https://zeros.build/b"]);
  });

  it("opens only web addresses outside the app document", () => {
    install(false, { protocol: "http:", origin: window.location.origin });
    for (const href of [
      "mailto:team@example.com",
      "zeros://chat/1",
      "file:///etc/hosts",
      `${window.location.origin}/settings`,
      "#heading",
    ]) {
      press(link(href, { target: "_blank" }).anchor);
    }
    expect(opened).toEqual([]);
    // The packaged file:// document: every web address is external.
    expect(
      externalLinkActivation(
        { type: "click", button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
          composedPath: () => [link(`${window.location.origin}/docs`, { target: "_blank" }).anchor] },
        { protocol: "file:", origin: "null" },
        false,
      ),
    ).toEqual({ url: `${window.location.origin}/docs`, opensWindow: true });
  });

  it("never sees links inside a preview frame's own document", () => {
    install();
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const inner = frame.contentDocument!;
    const { anchor } = link("https://evil.example/", { target: "_blank" }, inner);
    press(anchor);
    expect(opened).toEqual([]);
  });

  it("stops routing once uninstalled", () => {
    install();
    uninstall?.();
    uninstall = null;
    press(link("https://zeros.build/", { target: "_blank" }).anchor);
    expect(opened).toEqual([]);
  });
});
