/** Brings the main window back after its page's process is gone: at once, and from the third time within a minute after
 * a growing wait on a plain page. Every way back (at once, after the wait, Reload, a Dock click, a link) is the same
 * `loadNow`, and it does nothing unless the page is gone, so two loads never run at once. The engine is not involved. */

import { onWindowClosed } from "./window-closed";

type Listener = (...args: never[]) => void;
interface RecoverableWindow {
  isDestroyed(): boolean;
  webContents: { isDestroyed(): boolean; on(event: string, listener: Listener): unknown };
  on(event: string, listener: Listener): unknown;
}
type Log = { info(line: string): void; warn(line: string): void };

export interface MainWindowRecovery {
  /** Starts loading the app's page. */
  load(): void;
  /** A quit or an update's restart is under way. It may still be given up. */
  quitting(): boolean;
  stoppedPage: { show(): void; hide(): void };
  /** A failed load is already tried again elsewhere (the dev server's). */
  failedLoadComesBack: boolean;
}

const CRASHES_BEFORE_WAITING = 3;
const WITHIN_MS = 60_000;
const WAITS_MS = [5_000, 15_000, 60_000] as const;
const QUIT_CHECK_MS = 1_000;

const windows = new WeakMap<object, () => void>();

/** Attach once per created main window. */
export function recoverMainWindow(win: RecoverableWindow, host: MainWindowRecovery, log: Log = console): void {
  let page: "there" | "gone" | "loading" = "there";
  let arrived = false;
  let loadedAt: number | null = null;
  let crashes: number[] = [];
  let waits = 0;
  let closing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const loadNow = () => {
    clearTimeout(timer);
    if (page !== "gone" || closing || win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (host.quitting()) {
      timer = setTimeout(loadNow, QUIT_CHECK_MS);
      return;
    }
    page = "loading";
    log.warn("[main-window] loading again after its page was gone");
    host.load();
  };

  const lost = () => {
    const now = performance.now();
    // Only time spent on a working page counts: a 60 s wait must not reopen the quick loop.
    if (page === "there" && loadedAt !== null && now - loadedAt >= WITHIN_MS) waits = 0;
    page = "gone";
    crashes = [...crashes.filter((at) => now - at < WITHIN_MS), now];
    clearTimeout(timer);
    if (closing) return;
    let wait = 0;
    if (waits > 0 || crashes.length >= CRASHES_BEFORE_WAITING) {
      wait = WAITS_MS[Math.min(waits, WAITS_MS.length - 1)]!;
      waits += 1;
      log.warn(`[main-window] stopped working; next try in ${wait / 1_000} s`);
      host.stoppedPage.show();
    }
    timer = setTimeout(loadNow, wait);
  };

  const end = () => {
    closing = true;
    clearTimeout(timer);
  };

  const contents = win.webContents;
  contents.on("render-process-gone", ((_event: unknown, details?: { reason?: unknown }) => {
    if (details?.reason !== "clean-exit") lost();
  }) as Listener);
  contents.on("did-start-navigation", ((details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (page !== "gone" || !details.isMainFrame || details.isSameDocument) return;
    clearTimeout(timer);
    page = "loading";
  }) as Listener);
  contents.on("did-navigate", () => { arrived = true; });
  contents.on("did-finish-load", () => {
    // Also said for the error page of a failed load, sometimes only once the next load has begun. That one never arrived.
    if (!arrived) return;
    page = "there";
    loadedAt = performance.now();
    clearTimeout(timer);
    host.stoppedPage.hide();
  });
  contents.on("did-fail-load", ((_event: unknown, code: unknown, _text: unknown, _url: unknown, isMainFrame: unknown) => {
    // -3 is a load another one replaced.
    if (isMainFrame !== true || code === -3) return;
    arrived = false;
    if (!host.failedLoadComesBack) lost();
  }) as Listener);
  win.on("close", end);
  onWindowClosed(win, () => {
    end();
    host.stoppedPage.hide();
  });
  windows.set(win, loadNow);
}

/** A kept window whose page is gone would come back blank on a Dock click or a link. */
export function reviveMainWindow<W extends object>(win: W): W {
  windows.get(win)?.();
  return win;
}
