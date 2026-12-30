import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowStub } from "./fixtures/main-window";

const SETTINGS = { name: "menu-app-command", payload: { command: "settings" } };
const FORGOTTEN_MS = 15_000;

async function app(open: (events: typeof import("../ipc/events"), show: ReturnType<typeof windowStub>) => boolean = (events, next) => { events.setMainWindow(next.win); return true; }) {
  const events = await import("../ipc/events");
  const next = windowStub();
  const opener = vi.fn(() => events.getMainWindow() ? true : open(events, next));
  events.setLocalNavigationWindowOpener(opener);
  const ask = (item = SETTINGS, options?: Parameters<typeof events.tellWindow>[2]) => events.tellWindow(item.name, item.payload, options);
  return { events, next, opener, ask };
}
/** Zeros has run for a while, and the window was closed with the red button. */
async function closedApp(open?: Parameters<typeof app>[0]) {
  const { events, ...rest } = await app(open);
  const old = windowStub();
  events.setMainWindow(old.win);
  old.page()([SETTINGS.name]);
  old.close();
  return { events, old, ...rest };
}

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("What only the window can do", () => {
  it("opens the window, waits until its page listens, and is sent once", async () => {
    const { ask, next, opener, old } = await closedApp();
    ask();
    expect(opener).toHaveBeenCalledOnce();
    const listen = next.page();
    listen(["menu-help"]);
    next.contents.emit("did-finish-load");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(next.sent()).toEqual([]);
    listen([SETTINGS.name]);
    expect(next.sent()).toEqual([SETTINGS]);
    listen([], [SETTINGS.name]);
    listen([SETTINGS.name]);
    expect(next.sent()).toEqual([SETTINGS]);
    expect(old.sent()).toEqual([]);
  });

  it("is sent at once to a page that listens, after its window came forward", async () => {
    const { ask, next, events, opener } = await app();
    events.setMainWindow(next.win);
    next.page()([SETTINGS.name]);
    opener.mockImplementationOnce(() => { expect(next.sent()).toEqual([]); return true; });
    const sent = vi.fn();
    ask(SETTINGS, { sent });
    expect(opener).toHaveBeenCalledOnce();
    expect(next.sent()).toEqual([SETTINGS]);
    expect(sent).toHaveBeenCalledExactlyOnceWith(next.win);
  });

  it("does the same thing once when it is chosen twice, and different things in order", async () => {
    const { ask, next } = await closedApp();
    const help = { name: "menu-help", payload: { item: "shortcuts" } };
    ask(); ask(help as never); ask(); ask();
    next.page()([help.name, SETTINGS.name]);
    expect(next.sent()).toEqual([SETTINGS, help]);
    ask();
    expect(next.sent()).toHaveLength(3);
  });

  it("forgets it after 15 seconds", async () => {
    const { ask, next } = await closedApp();
    ask();
    await vi.advanceTimersByTimeAsync(FORGOTTEN_MS);
    next.page()([SETTINGS.name]);
    expect(next.sent()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["closed", "crashed"])("forgets it when the window is %s before it was ready", async (how) => {
    const { ask, next, events } = await closedApp();
    ask();
    if (how === "closed") next.close();
    else next.contents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(vi.getTimerCount()).toBe(0);
    const later = how === "closed" ? windowStub() : next;
    if (how === "closed") events.setMainWindow(later.win);
    later.page()([SETTINGS.name]);
    expect(later.sent()).toEqual([]);
    // What is chosen now still works.
    ask();
    expect(later.sent()).toEqual([SETTINGS]);
  });

  it.each([
    ["can't be opened", () => false],
    ["fails to open", () => { throw new Error("no window"); }],
  ])("forgets it when the window %s", async (_how, open) => {
    const { ask, events } = await closedApp(open);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    ask();
    error.mockRestore();
    expect(vi.getTimerCount()).toBe(0);
    const later = windowStub();
    events.setMainWindow(later.win);
    later.page()([SETTINGS.name]);
    expect(later.sent()).toEqual([]);
  });

  it("waits for the first window while Zeros starts, however long that takes", async () => {
    const events = await import("../ipc/events");
    events.tellWindow("deep-link", "zeros://invite?token=x");
    await vi.advanceTimersByTimeAsync(60_000);
    const first = windowStub();
    events.setMainWindow(first.win);
    await vi.advanceTimersByTimeAsync(FORGOTTEN_MS - 1);
    first.page()(["deep-link"]);
    expect(first.sent()).toEqual([{ name: "deep-link", payload: "zeros://invite?token=x" }]);
  });

  it("never opens a window for what makes no sense without one, and waits for one that loads", async () => {
    const { ask, next, events, opener } = await closedApp();
    const toggle = { name: "menu-app-command", payload: { command: "toggle-sidebar" } };
    ask(toggle, { open: false });
    expect(opener).not.toHaveBeenCalled();
    events.setMainWindow(next.win);
    const listen = next.page();
    listen([toggle.name]);
    expect(next.sent()).toEqual([]);
    next.leave();
    ask(toggle, { open: false }); ask(toggle, { open: false });
    expect(next.sent()).toEqual([]);
    next.page()([toggle.name]);
    expect(next.sent()).toEqual([toggle]);
    ask(toggle, { open: false }); ask(toggle, { open: false });
    expect(next.sent()).toEqual([toggle, toggle, toggle]);
    expect(opener).not.toHaveBeenCalled();
  });

  it("sends nothing to a page that is being replaced", async () => {
    const { ask, next, events } = await app();
    events.setMainWindow(next.win);
    const old = next.page();
    old([SETTINGS.name]);
    next.leave();
    ask();
    expect(next.sent()).toEqual([]);
    next.contents.emit("did-navigate");
    // A late word of the page that left.
    old([SETTINGS.name]);
    expect(next.sent()).toEqual([]);
    next.page()([SETTINGS.name]);
    expect(next.sent()).toEqual([SETTINGS]);
  });

  it("keeps the page that stayed when a navigation came to nothing", async () => {
    const { ask, next, events } = await app();
    events.setMainWindow(next.win);
    next.page()([SETTINGS.name]);
    next.leave();
    ask();
    expect(next.sent()).toEqual([]);
    next.contents.emit("did-stop-loading");
    expect(next.sent()).toEqual([SETTINGS]);
  });

  it("keeps the page that was stopped from leaving, also while a frame in it never finishes loading", async () => {
    const { ask, next, events } = await app();
    events.setMainWindow(next.win);
    const listen = next.page();
    listen([SETTINGS.name]);
    next.blockedLeave();
    ask();
    expect(next.sent()).toEqual([SETTINGS]);
    const help = { name: "menu-help", payload: { item: "shortcuts" } };
    ask(help as never);
    listen([help.name]);
    expect(next.sent()).toEqual([SETTINGS, help]);
  });

  it("listens to the page itself, not to a frame in it", async () => {
    const { ask, next, events } = await app();
    events.setMainWindow(next.win);
    const listen = next.page();
    const frame = next.page({});
    frame([SETTINGS.name]);
    ask();
    expect(next.sent()).toEqual([]);
    listen([SETTINGS.name]);
    expect(next.sent()).toEqual([SETTINGS]);
    frame([], [SETTINGS.name]);
    ask();
    expect(next.sent()).toEqual([SETTINGS, SETTINGS]);
  });

  it("does not count the error page of a failed load as one that listens", async () => {
    const { ask, next, events } = await app();
    events.setMainWindow(next.win);
    next.page()([SETTINGS.name]);
    next.leave();
    next.contents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///app", true);
    next.contents.emit("did-stop-loading");
    ask();
    expect(next.sent()).toEqual([]);
  });

  it("says once whether the window can take a slow thing, and refuses its double", async () => {
    const { events, next } = await closedApp();
    const first = events.windowListens("project-changed", "/work/a");
    const double = events.windowListens("project-changed", "/work/a");
    const other = events.windowListens("project-changed", "/work/b");
    next.page()(["project-changed"]);
    await expect(Promise.all([first, double, other])).resolves.toEqual([true, false, true]);
    const late = events.windowListens("project-opening", "/work/c");
    next.close();
    await expect(late).resolves.toBe(false);
  });
});
