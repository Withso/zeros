// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  feedbackConfigured: true,
  electron: true,
  appInfo: vi.fn(),
  openChangelog: vi.fn(),
  requestFeedback: vi.fn(),
  listen: vi.fn(),
  items: [] as Array<{ label: string; onSelect?: () => void }>,
  closeAutoFocus: undefined as undefined | ((event: Event) => void),
  openChange: undefined as undefined | ((open: boolean) => void),
}));
vi.mock("../../features/feedback/submit-feedback", () => ({ isFeedbackConfigured: () => mocks.feedbackConfigured }));
vi.mock("../../features/update/changelog", () => ({ openChangelog: mocks.openChangelog }));
vi.mock("../feedback-controller", () => ({ requestFeedbackDialog: mocks.requestFeedback }));
vi.mock("../../platform/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/runtime")>(),
  isElectron: () => mocks.electron,
  isNativeRuntime: () => mocks.electron,
  nativeInvoke: (command: string) => command === "app_info" ? mocks.appInfo(command) : Promise.resolve(null),
  nativeListen: (event: string, handler: (payload: unknown) => void) => mocks.listen(event, handler),
}));
vi.mock("../../shared/ui/primitives/dropdown-menu", () => {
  const pass = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
  return {
    DropdownMenu: ({ children, onOpenChange }: { children?: ReactNode; onOpenChange?: (open: boolean) => void }) => {
      mocks.openChange = onOpenChange;
      return createElement(Fragment, null, children);
    },
    DropdownMenuTrigger: pass, DropdownMenuShortcut: pass, DropdownMenuSeparator: () => null,
    DropdownMenuLabel: ({ children }: { children?: ReactNode }) => createElement("p", { "data-label": "" }, children),
    DropdownMenuContent: ({ children, onCloseAutoFocus }: { children?: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => {
      mocks.closeAutoFocus = onCloseAutoFocus;
      return createElement(Fragment, null, children);
    },
    DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => {
      const label = [children].flat(3).map(child => (child as { props?: { children?: unknown } })?.props?.children)
        .find((text): text is string => typeof text === "string") ?? "";
      mocks.items.push({ label, onSelect });
      return createElement("div", { role: "menuitem" }, children);
    },
  };
});

import { onMenuHelp } from "../../platform/app";
import { TooltipProvider } from "../../shared/ui/primitives";
import { onAppPaletteRequest, requestAppPalette, type AppPaletteRequest } from "../palette-requests";
import { ProfileMenu, type ProfileSession } from "../profile-menu";

const source = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const SIDEBAR = source("apps/desktop/src/renderer/shell/app-sidebar.tsx");
const RAIL = source("apps/desktop/src/renderer/shell/shell-rail.tsx");
const SHELL = source("apps/desktop/src/renderer/app-shell.tsx");

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.feedbackConfigured = true;
  mocks.electron = true;
  mocks.items = [];
  mocks.appInfo.mockReset().mockResolvedValue({ version: "1.2.3" });
  mocks.openChangelog.mockReset();
  mocks.requestFeedback.mockReset();
  mocks.listen.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the rail's Search", () => {
  it("opens ⌘K's palette, with the key in its tooltip", () => {
    expect(RAIL).toContain('const search = { shortcut: useShortcutText("command-palette"),');
    expect(RAIL).toContain('{...search} label="Search"');
    expect(SIDEBAR).toContain('onSearch={() => requestAppPalette("commands")}');
  });

  it("reaches the shell's palette host, which opens the requested palette", () => {
    expect(SHELL).toContain("React.useEffect(() => onAppPaletteRequest(setPalette), []);");
    const seen: AppPaletteRequest[] = [];
    const stop = onAppPaletteRequest(palette => seen.push(palette));
    requestAppPalette("commands");
    requestAppPalette("shortcuts");
    stop();
    requestAppPalette("commands");
    expect(seen).toEqual(["commands", "shortcuts"]);
  });
});

describe("the rail's profile menu", () => {
  function render(session: ProfileSession | null = null) {
    act(() => root.render(createElement(TooltipProvider, {
      children: createElement(ProfileMenu, { name: "Alex Morgan", email: "alex@example.com", session }),
    })));
  }
  const select = (label: string) => {
    const item = mocks.items.find(entry => entry.label === label);
    expect(item).toBeDefined();
    act(() => item!.onSelect!());
  };
  const close = () => {
    const event = new Event("focus", { cancelable: true });
    act(() => mocks.closeAutoFocus!(event));
    return event;
  };
  const versionLabel = () =>
    [...host.querySelectorAll("[data-label]")].find(node => node.textContent?.startsWith("Zeros ")) ?? null;

  it("sits under Settings at the rail's foot", () => {
    expect(SIDEBAR).toContain("<ProfileMenu");
    expect(RAIL.indexOf('label="Settings"')).toBeLessThan(RAIL.indexOf("{profile}"));
  });

  it("names who is signed in and ends with Log out", () => {
    const run = vi.fn();
    render({ action: "log-out", run });
    expect(host.textContent).toContain("Alex Morgan");
    expect(host.textContent).toContain("alex@example.com");
    expect(mocks.items.map(entry => entry.label)).toEqual(["Keyboard shortcuts", "Send feedback", "What's new", "Log out"]);
    select("Log out");
    expect(run).toHaveBeenCalledOnce();
  });

  it("opens the shortcuts list and feedback once the menu has closed", () => {
    const seen: AppPaletteRequest[] = [];
    const stop = onAppPaletteRequest(palette => seen.push(palette));
    render();
    expect(mocks.items.map(entry => entry.label)).toEqual(["Keyboard shortcuts", "Send feedback", "What's new"]);
    select("Keyboard shortcuts");
    expect(seen).toEqual([]);
    expect(close().defaultPrevented).toBe(true);
    expect(seen).toEqual(["shortcuts"]);
    select("Send feedback");
    close();
    expect(mocks.requestFeedback).toHaveBeenCalledOnce();
    // An ordinary close returns focus to the button.
    expect(close().defaultPrevented).toBe(false);
    stop();
  });

  it("opens the changelog and hides feedback where it is not configured", () => {
    mocks.feedbackConfigured = false;
    render();
    expect(mocks.items.map(entry => entry.label)).toEqual(["Keyboard shortcuts", "What's new"]);
    select("What's new");
    expect(mocks.openChangelog).toHaveBeenCalledOnce();
  });

  it("names the app's version once opened, and none outside the app", async () => {
    render();
    expect(versionLabel()).toBeNull();
    await act(async () => { mocks.openChange!(true); });
    expect(mocks.appInfo).toHaveBeenCalledWith("app_info");
    expect(versionLabel()?.textContent).toBe("Zeros 1.2.3");
  });
});

describe("the menu bar's Help menu in the renderer", () => {
  it("accepts only its three items", async () => {
    let deliver!: (payload: unknown) => void;
    mocks.listen.mockImplementation(async (_event: string, handler: (payload: unknown) => void) => { deliver = handler; return () => {}; });
    const handler = vi.fn();
    await onMenuHelp(handler);
    expect(mocks.listen).toHaveBeenCalledWith("menu-help", expect.any(Function));
    for (const item of ["shortcuts", "feedback", "whats-new", "quit", undefined]) deliver({ item });
    deliver(null);
    expect(handler.mock.calls).toEqual([["shortcuts"], ["feedback"], ["whats-new"]]);
  });

  it("opens the same dialogs as the rail's profile menu", () => {
    const wiring = SHELL.slice(SHELL.indexOf("void onMenuHelp("), SHELL.indexOf("void onMenuHelp(") + 300);
    expect(wiring).toContain('if (item === "shortcuts") setPalette("shortcuts");');
    expect(wiring).toContain("if (isFeedbackConfigured()) setFeedbackOpen(true);");
    expect(wiring).toContain("else openChangelog();");
  });
});
