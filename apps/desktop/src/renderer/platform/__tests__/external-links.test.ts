// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as hosts from "../bridge/remote-host-bridge";
import { registerWorkspaceLinks } from "../workspace-links";
import { toast } from "../../shared/ui/primitives/elements/toast";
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

describe("workspace links in a retained transcript", () => {
  const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const remote = cloud.replace("cloud:", "remote:");

  beforeEach(() => {
    vi.spyOn(toast, "info").mockImplementation(() => "notice");
    vi.spyOn(toast, "isShown").mockReturnValue(true);
    vi.spyOn(hosts, "activeRemoteHostBridge").mockReturnValue(null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([cloud, remote])("stops normal, modified, and middle clicks in %s before any fallback", (folder) => {
    install(true);
    const { anchor, label } = link("http://127.0.0.1:5173/path?query#fragment", { target: "_blank" });
    registerWorkspaceLinks(anchor, folder);
    const fallback = vi.fn();
    anchor.addEventListener("click", fallback);
    press(label);
    press(label, { metaKey: true });
    press(label, { type: "auxclick", button: 1 });
    expect(fallback).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(toast.info).toHaveBeenCalledTimes(3);
    expect(toast.info).toHaveBeenCalledWith(
      `127.0.0.1:5173 runs on ${folder === cloud ? "the cloud machine" : "another computer"}`,
      expect.objectContaining({ id: "notice" }),
    );
  });

  it("starts a new message when the last one is already leaving the screen", () => {
    install();
    const { anchor } = link("http://localhost:5173/");
    registerWorkspaceLinks(anchor, cloud);
    press(anchor);
    vi.mocked(toast.isShown).mockReturnValue(false);
    press(anchor);
    expect(vi.mocked(toast.info).mock.lastCall?.[1]?.id).toBeUndefined();
  });

  it("uses the chat surface for a notice inside saved cloud history", () => {
    install();
    const chat = document.createElement("div");
    const { anchor, label } = link("http://localhost", { target: "_blank" });
    document.body.append(chat);
    chat.append(anchor);
    registerWorkspaceLinks(chat, cloud);
    press(label);
    expect(opened).toEqual([]);
    expect(toast.info).toHaveBeenCalledWith("localhost runs on the cloud machine",
      expect.objectContaining({ description: "Previews aren’t available in cloud workspaces yet" }));
  });

  it("uses the originating workspace when Open link is chosen after a switch", () => {
    let choose!: (url: string) => void;
    vi.stubGlobal("__ZEROS_NATIVE__", { on: (name: string, handler: typeof choose) => {
      if (name === "open-loopback-link") choose = handler;
      return () => {};
    } });
    install();
    const { anchor, label } = link("http://localhost:5173/");
    for (const folder of [cloud, "/local", cloud]) {
      registerWorkspaceLinks(anchor, folder);
      label.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      registerWorkspaceLinks(anchor, "/somewhere-else");
      choose(anchor.href);
    }
    expect(opened).toEqual([anchor.href]);
    expect(toast.info).toHaveBeenCalledTimes(2);
  });

  it("keeps sign-in links and local, unknown and this Mac’s shared destinations opening", () => {
    install();
    vi.mocked(hosts.activeRemoteHostBridge).mockReturnValue({ host: () => ({ carrier: "local" }) } as unknown as hosts.RemoteHostBridge);
    const { anchor } = link("http://localhost/", { target: "_blank" });
    for (const folder of ["/synced", "/org/local", undefined, remote]) {
      registerWorkspaceLinks(anchor, folder);
      press(anchor);
    }
    registerWorkspaceLinks(anchor, cloud);
    anchor.href = "https://example.org/login?redirect=http://localhost:5173";
    press(anchor);
    expect(opened).toEqual([...Array(4).fill("http://localhost/"), anchor.href]);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it.each(["localhost", "LocalHost:80", "0.0.0.0:5173", "app.localhost:8080", "[::1]:5173"])("names only %s and the originating computer", (address) => {
    install();
    const host = vi.fn(() => ({ name: "studio-linux", carrier: "ssh" }));
    vi.mocked(hosts.activeRemoteHostBridge).mockReturnValue({ host } as unknown as hosts.RemoteHostBridge);
    const { anchor } = link(`http://${address}/private?query`, { target: "_blank" });
    registerWorkspaceLinks(anchor, remote);
    press(anchor);
    expect(host).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111");
    expect(toast.info).toHaveBeenCalledWith(`${address} runs on studio-linux`,
      expect.objectContaining({ description: "Previews aren’t available on other computers yet" }));
    expect(opened).toEqual([]);
  });
});
