/** What a person asked for and only the window can do (a menu item, a zeros:// link). It waits until the window's page
 * listens for it and runs once. It is forgotten after FORGET_AFTER_MS, or when the window closes or its page crashes, so
 * that nothing happens later out of the blue. The time runs only while there is a window: a slow start isn't counted. */

import type { BrowserWindow } from "electron";
import { onWindowClosed } from "../window-closed";

/** The page says here which events it listens for (preload.ts). */
export const LISTENING_CHANNEL = "zeros:event-listening";

const FORGET_AFTER_MS = 15_000;
const MAX_NAMES = 512;

interface Waiting {
  key: string;
  name: string;
  settle(listening: boolean): void;
  timer?: ReturnType<typeof setTimeout>;
}

const strings = (value: unknown) => (Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);

export class WindowRequests {
  private win: BrowserWindow | null = null;
  /** The page that speaks, and the last one that left: its late words don't count. */
  private page: unknown = null;
  private left: unknown = null;
  private leaving = false;
  private readonly names = new Set<string>();
  private waiting: Waiting[] = [];

  attach(win: BrowserWindow): void {
    this.win = win;
    this.pageLeft();
    const current = (listener: (...args: never[]) => void) => (...args: unknown[]) => { if (this.win === win) listener(...args as never[]); };
    const contents = win.webContents as unknown as { mainFrame?: unknown; on(event: string, listener: (...args: unknown[]) => void): unknown };
    contents.on("ipc-message", current((event: { senderFrame?: unknown }, channel: string, message: unknown) => {
      if (channel === LISTENING_CHANNEL && event.senderFrame === contents.mainFrame) this.heard(message);
    }));
    contents.on("did-start-navigation", current((details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) this.leaving = true;
    }));
    // Unless the new page spoke already.
    contents.on("did-navigate", current(() => { if (this.leaving) this.pageLeft(); }));
    contents.on("did-fail-load", current((_event: unknown, code: number, _text: unknown, _url: unknown, isMainFrame: boolean) => {
      // -3 is a load another one replaced, or none: the page stays.
      if (isMainFrame && code !== -3) this.pageLeft();
    }));
    contents.on("did-stop-loading", current(() => {
      this.leaving = false;
      this.run();
    }));
    contents.on("render-process-gone", current((_event: unknown, details?: { reason?: string }) => {
      this.pageLeft();
      if (details?.reason !== "clean-exit") this.forget(() => true);
    }));
    onWindowClosed(win, current(() => {
      this.win = null;
      this.pageLeft();
      this.forget(() => true);
    }));
    for (const request of this.waiting) this.startClock(request);
  }

  /** @param settle Told once: true as soon as the page listens, false when it is forgotten or waits already. */
  ask(name: string, key: string, settle: (listening: boolean) => void): void {
    if (this.listens(name)) return settle(true);
    if (this.waiting.some(request => request.key === key)) return settle(false);
    const request: Waiting = { name, key, settle };
    this.waiting.push(request);
    if (this.win) this.startClock(request);
  }

  private startClock(request: Waiting): void {
    request.timer = setTimeout(() => this.forget(other => other === request), FORGET_AFTER_MS);
  }

  private listens(name: string): boolean {
    // An attempt to leave that the app blocked ends without an event while a frame still loads. The page stayed.
    const leaves = this.leaving && !!this.win?.webContents.isLoadingMainFrame();
    return !leaves && this.names.has(name);
  }

  private pageLeft(): void {
    if (this.page !== null) this.left = this.page;
    this.page = null;
    this.leaving = false;
    this.names.clear();
  }

  private heard(message: unknown): void {
    const { page, on, off } = (message ?? {}) as { page?: unknown; on?: unknown; off?: unknown };
    if (typeof page !== "number" || page === this.left) return;
    if (page !== this.page) {
      this.pageLeft();
      this.page = page;
    }
    for (const name of strings(off)) this.names.delete(name);
    for (const name of strings(on)) if (this.names.size < MAX_NAMES) this.names.add(name);
    this.run();
  }

  private run(): void {
    this.take(request => this.listens(request.name), true);
  }

  private forget(which: (request: Waiting) => boolean): void {
    this.take(which, false);
  }

  private take(which: (request: Waiting) => boolean, listening: boolean): void {
    const taken = this.waiting.filter(which);
    this.waiting = this.waiting.filter(request => !taken.includes(request));
    for (const { timer, settle } of taken) {
      clearTimeout(timer);
      settle(listening);
    }
  }
}
