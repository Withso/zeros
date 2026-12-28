import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recoverMainWindow, reviveMainWindow } from "../main-window-recovery";

class Contents extends EventEmitter {
  destroyed = false;
  isDestroyed() { return this.destroyed; }
}
class Win extends EventEmitter {
  destroyed = false;
  webContents = new Contents();
  isDestroyed() { return this.destroyed; }
}

/** A window on its app page, with what Electron does around a load: it starts, then finishes, fails or crashes. */
function open(options: { failedLoadComesBack?: boolean; firstLoad?: boolean } = {}) {
  const win = new Win(), contents = win.webContents;
  const state = { quitting: false, page: false, loads: 0, running: 0, mostAtOnce: 0 };
  const lines: string[] = [];
  const started = () => {
    state.loads++; state.running++; state.mostAtOnce = Math.max(state.mostAtOnce, state.running);
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  };
  recoverMainWindow(win as never, {
    load: started,
    quitting: () => state.quitting,
    stoppedPage: { show: () => { state.page = true; }, hide: () => { state.page = false; } },
    failedLoadComesBack: options.failedLoadComesBack ?? false,
  }, { info: line => lines.push(line), warn: line => lines.push(line) });
  const settle = (ms = 0) => vi.advanceTimersByTime(ms);
  const loaded = () => { state.running = 0; contents.emit("did-navigate"); contents.emit("did-finish-load"); };
  /** Electron says "finished" for the error page too, right after. */
  const failed = (code = -6, mainFrame = true) => {
    if (code !== -3 && mainFrame) state.running = 0;
    contents.emit("did-fail-load", {}, code, "ERR", "file:///x", mainFrame);
    if (code !== -3 && mainFrame) contents.emit("did-finish-load");
  };
  const gone = (reason = "crashed") => { state.running = 0; contents.emit("render-process-gone", {}, { reason, exitCode: 5 }); };
  if (options.firstLoad) contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  else loaded();
  return { win, contents, state, lines, started, loaded, failed, gone, settle, revive: () => reviveMainWindow(win as never) };
}
type Window = ReturnType<typeof open>;
/** Crashes and comes back `times` times without the page staying up in between. */
const crashAndLoad = (window: Window, times: number) => {
  for (let i = 0; i < times; i++) { window.gone(); window.settle(1); window.loaded(); }
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a page whose process is gone", () => {
  it.each(["crashed", "oom", "killed", "abnormal-exit", "launch-failed", "integrity-failure", "memory-eviction"])(
    "is loaded again at once after %s, without the plain page", reason => {
      const window = open();
      window.gone(reason);
      expect(window.state.loads).toBe(0);
      window.settle(1);
      expect(window.state).toMatchObject({ loads: 1, page: false });
      window.loaded();
      window.settle(10 * 60_000);
      expect(window.state.loads).toBe(1);
    });

  it("is left alone after a normal end", () => {
    const window = open();
    window.gone("clean-exit");
    window.settle(5 * 60_000);
    window.revive();
    expect(window.state).toMatchObject({ loads: 0, page: false });
  });

  it("waits 5, 15 and then 60 seconds from the third crash within a minute, on the plain page", () => {
    const window = open();
    crashAndLoad(window, 2);
    expect(window.state).toMatchObject({ loads: 2, page: false });
    for (const [wait, loads] of [[5_000, 3], [15_000, 4], [60_000, 5], [60_000, 6]] as const) {
      window.gone();
      expect(window.state.page).toBe(true);
      window.settle(wait - 1);
      expect(window.state.loads).toBe(loads - 1);
      window.settle(1);
      expect(window.state.loads).toBe(loads);
    }
  });

  it("keeps the plain page up while the app loads and takes it away once it is there", () => {
    const window = open();
    crashAndLoad(window, 2);
    window.gone();
    window.settle(5_000);
    expect(window.state).toMatchObject({ loads: 3, page: true });
    window.loaded();
    expect(window.state.page).toBe(false);
  });

  it("starts over only after the page stayed up for a minute, so a long wait never reopens the quick loop", () => {
    const window = open();
    crashAndLoad(window, 2);
    window.gone(); window.settle(5_000); window.loaded();
    window.settle(59_000);
    window.gone();
    expect(window.state.page).toBe(true);
    window.settle(14_999);
    expect(window.state.loads).toBe(3);
    window.settle(1); window.loaded();
    window.settle(60_000);
    window.gone();
    expect(window.state.page).toBe(false);
    window.settle(1);
    expect(window.state.loads).toBe(5);
  });

  it("never waits for crashes that are more than a minute apart from the third", () => {
    const window = open();
    for (let i = 1; i <= 6; i++) {
      window.gone(); window.settle(1); window.loaded();
      expect(window.state).toMatchObject({ loads: i, page: false });
      window.settle(31_000);
    }
  });

  it("shows the plain page instead of looping when it crashes before the first page is up", () => {
    const win = new Win();
    let loads = 0, page = false;
    recoverMainWindow(win as never, {
      load: () => { loads++; }, quitting: () => false, failedLoadComesBack: false,
      stoppedPage: { show: () => { page = true; }, hide: () => { page = false; } },
    }, { info() {}, warn() {} });
    for (let i = 0; i < 3; i++) { win.webContents.emit("render-process-gone", {}, { reason: "crashed" }); vi.advanceTimersByTime(1); }
    expect({ loads, page }).toEqual({ loads: 2, page: true });
    vi.advanceTimersByTime(5_000);
    expect({ loads, page }).toEqual({ loads: 3, page: true });
  });
});

describe("one way to load the page", () => {
  const waiting = () => { const window = open(); crashAndLoad(window, 2); window.gone(); return window; };

  it("loads now on Reload, a Dock click or a link, and the wait does not load a second time", () => {
    const window = waiting();
    window.settle(2_000);
    expect(window.revive()).toBe(window.win);
    expect(window.state.loads).toBe(3);
    window.revive(); window.revive();
    window.settle(60_000);
    expect(window.state).toMatchObject({ loads: 3, mostAtOnce: 1 });
    window.loaded();
    window.settle(60_000);
    expect(window.state.loads).toBe(3);
  });

  it("loads once when a Dock click comes in the same moment as the crash", () => {
    const window = open();
    window.gone();
    window.revive();
    window.settle(1);
    expect(window.state).toMatchObject({ loads: 1, mostAtOnce: 1 });
  });

  it("stands back when the page is already being loaded another way", () => {
    const window = waiting();
    window.started();
    window.settle(60_000);
    window.revive();
    expect(window.state).toMatchObject({ loads: 3, mostAtOnce: 1 });
  });

  it("loads again when the page is lost while a sign-out or Reload already loads it", () => {
    const window = open();
    window.started();
    window.gone();
    window.settle(1);
    expect(window.state).toMatchObject({ loads: 2, mostAtOnce: 1, page: false });
  });

  it("ignores a frame inside the page and a move within it", () => {
    const window = waiting();
    window.contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    window.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    window.settle(5_000);
    expect(window.state.loads).toBe(3);
  });

  it("leaves a living page alone", () => {
    const window = open();
    window.revive();
    window.settle(60_000);
    expect(window.state.loads).toBe(0);
  });

});

describe("a load that fails", () => {
  it("is tried again like after a crash, although the browser also says it finished", () => {
    const window = open();
    window.gone(); window.settle(1);
    window.failed(); window.settle(1);
    expect(window.state).toMatchObject({ loads: 2, page: false });
    window.failed();
    for (const [wait, loads] of [[5_000, 3], [15_000, 4], [60_000, 5]] as const) {
      expect(window.state.page).toBe(true);
      window.settle(wait - 1);
      expect(window.state.loads).toBe(loads - 1);
      window.settle(1);
      expect(window.state).toMatchObject({ loads, page: true, mostAtOnce: 1 });
      window.failed();
    }
    window.settle(60_000);
    window.loaded();
    expect(window.state.page).toBe(false);
    window.settle(10 * 60_000);
    expect(window.state.loads).toBe(6);
  });

  it("is tried at once on a Dock click", () => {
    const window = open();
    crashAndLoad(window, 2);
    window.gone(); window.settle(5_000);
    window.failed();
    window.revive();
    expect(window.state).toMatchObject({ loads: 4, page: true, mostAtOnce: 1 });
  });

  it("is not taken for a page when its own end comes only after the next try began", () => {
    const window = open();
    crashAndLoad(window, 2);
    window.gone(); window.settle(5_000);
    window.contents.emit("did-fail-load", {}, -6, "ERR", "file:///x", true);
    window.settle(15_000);
    expect(window.state.loads).toBe(4);
    window.contents.emit("did-finish-load");
    expect(window.state.page).toBe(true);
    window.failed();
    window.settle(60_000);
    expect(window.state.loads).toBe(5);
  });

  it.each(["the first load", "an ordinary reload"])("comes back when it is %s", kind => {
    const window = open({ firstLoad: kind === "the first load" });
    if (kind === "an ordinary reload") window.started();
    const { loads } = window.state;
    window.failed(); window.settle(1);
    expect(window.state.loads).toBe(loads + 1);
  });

  it("does not count when another load replaced it or it is a frame's", () => {
    const window = open();
    window.gone(); window.settle(1);
    window.failed(-3); window.failed(-6, false);
    window.settle(60_000);
    expect(window.state.loads).toBe(1);
  });

  it("is left to the one who already tries it again, and the plain page stays until that worked", () => {
    const dev = open({ failedLoadComesBack: true });
    crashAndLoad(dev, 2);
    dev.gone(); dev.settle(5_000);
    dev.failed(-102); dev.settle(120_000);
    expect(dev.state).toMatchObject({ loads: 3, page: true });
    dev.started(); dev.loaded();
    expect(dev.state.page).toBe(false);
  });
});

describe("while Zeros quits", () => {
  it("loads nothing once the window closes, not even after a wait or a click", () => {
    const window = open();
    crashAndLoad(window, 2);
    window.gone();
    window.win.emit("close");
    window.settle(120_000);
    window.revive();
    expect(window.state.loads).toBe(2);
    const closing = open();
    closing.win.emit("close");
    closing.gone();
    closing.settle(120_000);
    expect(closing.state).toMatchObject({ loads: 0, page: false });
  });

  it("holds the load for as long as the quit is under way and brings the page back if it is given up", () => {
    const window = open();
    window.state.quitting = true;
    window.gone();
    window.settle(20_000);
    window.revive();
    window.settle(10_000);
    expect(window.state.loads).toBe(0);
    window.state.quitting = false;
    window.settle(1_000);
    expect(window.state).toMatchObject({ loads: 1, mostAtOnce: 1 });
    window.loaded();
    window.settle(60_000);
    expect(window.state.loads).toBe(1);
  });

  it("does nothing to a window that is destroyed", () => {
    const window = open();
    window.gone();
    window.win.destroyed = true;
    window.contents.destroyed = true;
    window.settle(60_000);
    window.revive();
    expect(window.state.loads).toBe(0);
    const closed = open();
    closed.gone();
    closed.win.emit("closed");
    closed.settle(60_000);
    expect(closed.state).toMatchObject({ loads: 0, page: false });
  });
});

it("writes what it does without a path, title or address", () => {
  const window = open();
  crashAndLoad(window, 2);
  window.gone();
  window.settle(5_000);
  expect(window.lines).toEqual([
    "[main-window] loading again after its page was gone",
    "[main-window] loading again after its page was gone",
    "[main-window] stopped working; next try in 5 s",
    "[main-window] loading again after its page was gone",
  ]);
});
