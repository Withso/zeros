// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeSidebarPeek,
  dockSidebarPeek,
  enterPeekIcon,
  enterPeekPanel,
  holdSidebarPeek,
  leavePeekIcon,
  leavePeekPanel,
  PEEK_GRACE_MS,
  PEEK_INTENT_MS,
  resetSidebarPeekForTests,
  sidebarPeekPhase,
} from "../sidebar-peek";
import { resetSidebarCollapsedForTests, setSidebarCollapsed, sidebarCollapsed } from "../sidebar-collapsed";

/** Runs the two animation frames the panel paints off-screen. */
function frames() {
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
}

function peek() {
  enterPeekIcon();
  vi.advanceTimersByTime(PEEK_INTENT_MS);
  frames();
}

describe("sidebar peek", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    resetSidebarPeekForTests();
    resetSidebarCollapsedForTests();
    setSidebarCollapsed(true, { instant: true });
  });
  afterEach(() => {
    resetSidebarPeekForTests();
    vi.useRealTimers();
  });

  it("opens only after the pointer rests on Workspaces for the intent delay", () => {
    enterPeekIcon();
    vi.advanceTimersByTime(PEEK_INTENT_MS - 1);
    expect(sidebarPeekPhase()).toBe("closed");
    leavePeekIcon();
    vi.advanceTimersByTime(PEEK_INTENT_MS);
    expect(sidebarPeekPhase()).toBe("closed");

    enterPeekIcon();
    vi.advanceTimersByTime(PEEK_INTENT_MS);
    expect(sidebarPeekPhase()).toBe("entering");
    frames();
    expect(sidebarPeekPhase()).toBe("open");
  });

  it("stays out under a menu that took the pointer, and closes after the grace once the last one is gone", () => {
    peek();
    enterPeekPanel();
    leavePeekIcon();
    const menu = holdSidebarPeek();
    leavePeekPanel();
    vi.advanceTimersByTime(PEEK_GRACE_MS * 2);
    menu();
    const list = holdSidebarPeek();
    vi.advanceTimersByTime(PEEK_GRACE_MS * 2);
    expect(sidebarPeekPhase()).toBe("open");
    list();
    vi.advanceTimersByTime(PEEK_GRACE_MS - 1);
    expect(sidebarPeekPhase()).toBe("open");
    vi.advanceTimersByTime(1);
    expect(sidebarPeekPhase()).toBe("closing");
  });

  it("stays open while the pointer crosses into the panel and closes after the grace", () => {
    peek();
    leavePeekIcon();
    vi.advanceTimersByTime(PEEK_GRACE_MS / 2);
    enterPeekPanel();
    vi.advanceTimersByTime(PEEK_GRACE_MS * 2);
    expect(sidebarPeekPhase()).toBe("open");

    leavePeekPanel();
    vi.advanceTimersByTime(PEEK_GRACE_MS - 1);
    expect(sidebarPeekPhase()).toBe("open");
    vi.advanceTimersByTime(1);
    expect(sidebarPeekPhase()).toBe("closing");
    vi.runOnlyPendingTimers();
    expect(sidebarPeekPhase()).toBe("closed");
  });

  it("closes at once when a row opens or Esc is pressed", () => {
    peek();
    closeSidebarPeek({ instant: true });
    expect(sidebarPeekPhase()).toBe("closed");
  });

  it("docks the sidebar in place without sliding it again", () => {
    expect(dockSidebarPeek()).toBe(false);
    peek();
    expect(dockSidebarPeek()).toBe(true);
    expect(sidebarCollapsed()).toBe(false);
    expect(sidebarPeekPhase()).toBe("docking-start");
    frames();
    expect(sidebarPeekPhase()).toBe("docking");
    // A close during the dock is ignored: the list is already in place.
    closeSidebarPeek();
    vi.runOnlyPendingTimers();
    expect(sidebarPeekPhase()).toBe("closed");
    expect(sidebarCollapsed()).toBe(false);
  });
});
