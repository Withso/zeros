/** Main-window and helper-process cause lines for main.log. Only Electron's own event names, reasons and codes are
 * written: never a URL, title or path, since a failed load may name a workspace file. */

import { onWindowClosed } from "./window-closed";

type Listener = (...args: never[]) => void;
interface WindowContents {
  isCrashed(): boolean;
  isDestroyed(): boolean;
  reload(): void;
  on(event: string, listener: Listener): unknown;
}
interface LifecycleWindow {
  isDestroyed(): boolean;
  webContents: WindowContents;
  on(event: string, listener: Listener): unknown;
}
export type MainWindowOrigin = "launch" | "reopen";
type Log = { info(line: string): void; warn(line: string): void };

let sequence = 0;
const REASON = /^[a-z-]{1,32}$/;
const word = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value) ? value : "unknown";
const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : "unknown";

/** Attach once per created main window. Each window gets a process-local number so a close and a later reopen can be
 * told apart in one log. */
export function logMainWindowLifecycle(win: LifecycleWindow, origin: MainWindowOrigin, log: Log = console): number {
  const id = ++sequence;
  const line = (text: string) => `[main-window] #${id} ${text}`;
  log.info(line(`created (${origin})`));
  win.on("close", () => log.info(line("close")));
  onWindowClosed(win, () => log.info(line("closed")));
  win.on("unresponsive", () => log.warn(line("unresponsive")));
  win.on("responsive", () => log.info(line("responsive")));
  const contents = win.webContents;
  contents.on("render-process-gone", ((_event: unknown, details: { reason?: unknown; exitCode?: unknown }) => {
    log.warn(line(`render-process-gone reason=${word(details?.reason, REASON)} exitCode=${integer(details?.exitCode)}`));
  }) as Listener);
  contents.on("did-fail-load", ((_event: unknown, errorCode: unknown, errorDescription: unknown, _url: unknown,
    isMainFrame: unknown) => {
    // -3 is a navigation superseded by a newer one, not a failure; subframes are workbench browser tabs.
    if (isMainFrame !== true || errorCode === -3) return;
    const code = typeof errorCode === "number" && Number.isSafeInteger(errorCode) ? errorCode : "unknown";
    const description = typeof errorDescription === "string" && /^[A-Z0-9_]{1,64}$/.test(errorDescription) ? errorDescription : "unknown";
    log.warn(line(`did-fail-load code=${code} description=${description}`));
  }) as Listener);
  contents.on("preload-error", () => log.warn(line("preload-error")));
  contents.on("destroyed", () => log.info(line("webContents destroyed")));
  return id;
}

/** A page in a Browser tab may ask the person to stay. Once this window closes (quit, close or an update's restart, which
 * all send `close` before any page is asked) that question can't hold it: by then the engine may already be stopped. */
export function closePastPageQuestions(win: LifecycleWindow): void {
  let closing = false;
  win.on("close", () => { closing = true; });
  win.webContents.on("will-prevent-unload", ((event: { preventDefault(): void }) => {
    // Preventing this event lets the page go.
    if (closing) event.preventDefault();
  }) as Listener);
}

/** A window whose renderer is gone still exists, so a Dock click or link would return it blank. Reload it instead. */
export function reviveMainWindow<W extends LifecycleWindow>(win: W, log: Log = console): W {
  if (!win.isDestroyed() && !win.webContents.isDestroyed() && win.webContents.isCrashed()) {
    log.warn("[main-window] reloading after its renderer was gone");
    win.webContents.reload();
  }
  return win;
}

/** The GPU process or a utility service (network, audio) can die while the renderer lives, leaving a blank or stalled
 * window with no window event. Utility services also exit cleanly when idle; those are not logged. */
export function logChildProcessGone(app: { on(event: string, listener: Listener): unknown }, log: Log = console): void {
  app.on("child-process-gone", ((_event: unknown, details?: { type?: unknown; reason?: unknown; exitCode?: unknown; serviceName?: unknown }) => {
    if (details?.reason === "clean-exit") return;
    const type = word(details?.type, /^[A-Za-z ]{1,32}$/).replaceAll(" ", "-");
    const service = details?.serviceName === undefined ? "none" : word(details.serviceName, /^[A-Za-z0-9_.]{1,64}$/);
    log.warn(`[child-process] gone type=${type} service=${service} reason=${word(details?.reason, REASON)} exitCode=${integer(details?.exitCode)}`);
  }) as Listener);
}

export function resetMainWindowLifecycleForTests(): void { sequence = 0; }
