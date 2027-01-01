// ──────────────────────────────────────────────────────────
// Zeros Electron — event bus (main → renderer)
// ──────────────────────────────────────────────────────────
//
// Electron has no app-wide renderer event analogue by default.
// We channel all events through a single IPC message ("zeros:event")
// tagged with a name, so the preload can route them to the renderer's
// subscribers by name. This lets the same facade code in the renderer
// subscribe to `project-changed`, `deep-link`, etc.
// subscribe through one native-shell abstraction.
//
// Event names (canonical across native-shell emissions):
//   project-changed    { root: string, port: number }
//   project-opening    { root: string } (early "folder picked" signal, pre-respawn)
//   menu-open-project  {} (File → Open Folder / Cmd+O → renderer openProject)
//   menu-edit-history  { direction: "undo" | "redo" } (focused app surface)
//   menu-app-command   { command } (Settings…, View panel toggles; renderer shell/menu-app-commands.ts)
//   menu-help          { item: "shortcuts" | "feedback" } (Help menu)
//   deep-link          string
//   first-press        { down, up } (the click that brought the window to the front, which only the update notice acts on)
//   local-navigation   string (validated Local chat/workspace, cloud workspace or Create link; navigation only)
//   app-zoom-changed   number (window zoom factor from View or Settings)
//   shortcut-pressed   { key, code, control, alt, shift, meta } (a press the window never sees: ⌘R, and any reload key while a shortcut row waits)
//   engine-restarted   { port: number }
//   engine-crash       { ... } (watchdog could not respawn)
//   data-problem       DataProblem | null (shared/data-problem.ts: this Mac's data can't be opened, or can again)
//   gh:device-code     { ... } (GitHub device-flow verification code)
//   auth-signin-complete / auth-signin-error (main-owned WorkOS hosted flow)
//   updater-status     { ... } (auto-updater progress)
//   local-storage-progress { ... } (Settings → Local Storage sizes as measured)
//   main-process-error { ... }
//   browser-confirmation-request { ... } (trusted consequence prompt)
//   browser-session-state { ... } (Zeros-owned browser activity)
//   agent-control-confirmation-request { ... } (app or simulator approval)
//   agent-control-confirmation-settled { confirmationId }
//   computer-use-state { ... } (which chat uses the Mac, which wait)
//   remote-hosts       { kind: "hosts" | "event" | "sync", ... } (remote workspaces; while the internal feature is on, plus one { kind: "hosts", enabled: false } when it turns off)
//   mac-access-changed {} (what a page shows of remote access to this Mac may be out of date: ask again)
//   mac-devices-changed {} (a device that may open this Mac's app came, went or lost its access: ask again)
//   simulator-hub-state { ... } (devices, setup and idle-shutdown notices)
//   simulator-frame    { viewId, seq, width, height, jpeg } (a live view)
//   simulator-agent-state { version, holders } (which chats use which simulators)
//   simulator-agent-touch { deviceId, kind, at, to? } (where an agent touched)
//   simulator-recordings { version, recordings } (which simulators are recording)
//   simulator-recording-end { deviceId, reason, capture | error } (a recording the tab didn't stop)
//   browser-frame-navigated { frameName, url, title, loading, inPage?, cancelled?, cancelledUrl? }
//   browser-frame-favicon { frameName, pageUrl, faviconDataUrl }
//   browser-frame-load-failed { frameName, url, errorCode } (net error behind a failed Browser iframe load)
//   browser-frame-sign-in { origin } (a Browser iframe's site asked for HTTP sign-in)
//   browser-frame-permission { id, origin, kinds, frameNames } (camera/microphone ask) and
//     browser-frame-permission-settled { id }
//   browser-frame-permission-blocked { origin, kinds, reason, frameNames } (denied, say why)
//   browser-frame-popup { frameNames, url } (a Browser iframe's page tried to open a window)
//   browser-frame-link { frameName, url } (Open link on a page of another computer, whose own address it is)
//   browser-frame-leave { frameName, action, url?, fromPage? } (a Browser iframe's page may have unsaved changes and held back this
//     action) and browser-frame-leave-settled { frameName } (it is leaving)
//   browser-frame-crashed { frameName } (a Browser iframe's renderer process died)
//   browser-download TabDownload (shared/browser-downloads.ts: a card in the Browser tab of its frameName)
//   html-frame-left { frameName } (the page of an HTML artifact went elsewhere by itself)
//   html-frame-toggle-annotate { frameName } (Annotate's key while the page of an HTML file or artifact has the keyboard)
//   browser-session-notice { browserSessionId, workspaceId, conversationId, notice } (download, popup, dialog, sign-in, approval timeout)
// ──────────────────────────────────────────────────────────

import { onWindowClosed } from "../window-closed";
import { WindowRequests } from "./window-requests";
import type { BrowserWindow } from "electron";

export const IPC_EVENT_CHANNEL = "zeros:event";

export interface ZerosEventEnvelope {
  name: string;
  payload: unknown;
}

let mainWindow: BrowserWindow | null = null;
let localNavigationReady = false;
let pendingLocalNavigation: { url: string; wanted?: () => boolean } | null = null;
let openLocalNavigationWindow: (() => boolean) | undefined;
const requests = new WindowRequests();

/** Window construction stays in main, shared with macOS dock activation. `open` says whether there is a window now. */
export function setLocalNavigationWindowOpener(open: () => boolean): void {
  openLocalNavigationWindow = open;
}

/** Brings the window forward, or opens it as a Dock click does. False when there is none: Zeros quits, or still starts. */
export function showMainWindow(): boolean {
  try {
    return openLocalNavigationWindow?.() ?? false;
  } catch (error) {
    console.error("[Zeros] the window couldn't be opened:", error);
    return false;
  }
}

/** Whether what a person asked for can still come to the window. Before the first one, Zeros starts and it will open. */
function reachesWindow(open: boolean): boolean {
  return (open && showMainWindow()) || !!getMainWindow() || !everHadWindow;
}

/** Sends the window what a person asked for, once its page listens: the window opens or comes forward first. Chosen again
 * while it waits, it is still sent once. See window-requests.ts for when it is forgotten.
 * `open: false`: it makes no sense without a window, so it never opens one. */
export function tellWindow(
  name: string,
  payload: unknown,
  { open = true, sent }: { open?: boolean; sent?: (win: BrowserWindow) => void } = {},
): void {
  if (!reachesWindow(open)) return;
  requests.ask(name, JSON.stringify([name, payload]), (listening) => {
    const win = getMainWindow();
    if (!listening || !win) return;
    send(win, { name, payload });
    sent?.(win);
  });
}

/** For what takes long and is then told to the window: opens it, and says whether its page listens for `name`. False when
 * it doesn't in time, or when the same `about` waits already. */
export function windowListens(name: string, about: string): Promise<boolean> {
  if (!reachesWindow(true)) return Promise.resolve(false);
  return new Promise((resolve) => requests.ask(name, JSON.stringify([name, about]), resolve));
}

/** Navigation is one latest intent, not a replay of windowless agent traffic.
 * The renderer subscribes before consuming it through local_navigation_ready. */
export function emitLocalNavigation(url: string, wanted?: () => boolean): void {
  if (!getMainWindow() || !localNavigationReady) {
    pendingLocalNavigation = { url, wanted };
  } else {
    emitEvent("local-navigation", url);
  }
  showMainWindow();
}

export function takePendingLocalNavigation(): string | null {
  if (!getMainWindow()) return null;
  localNavigationReady = true;
  const pending = pendingLocalNavigation;
  pendingLocalNavigation = null;
  // What waited for a window may no longer be wanted once there is one.
  return pending && pending.wanted?.() !== false ? pending.url : null;
}

export function suspendLocalNavigation(): void {
  localNavigationReady = false;
}

// COLD-LAUNCH BUFFER. When the app is launched BY a zeros:// deep link (e.g. a
// sign-in callback `zeros://auth/callback#code=…`), the URL is handled before the
// BrowserWindow exists, so a naive send would drop silently and the sign-in
// would never complete. We buffer events emitted before the FIRST window binds
// and flush them once the renderer has loaded (+ a short grace so its React
// subscribers have mounted). Bounded, and only active until the first window —
// a mid-session window close/reopen does NOT buffer (avoids replaying stale
// agent/pty traffic). Sign-in completion events carry no credential, so a
// slightly-late delivery is safe.
let everHadWindow = false;
const preWindowBuffer: ZerosEventEnvelope[] = [];
const MAX_PRE_WINDOW_EVENTS = 50;
const PRE_WINDOW_FLUSH_DELAY_MS = 800;

/** The live main window, or null when none is open (macOS keeps the app running
 *  with every window closed).
 *
 *  The app only ever owns ONE window, and this module already tracks it for
 *  event delivery — so this is the authoritative handle for anything outside
 *  main.ts that needs to act on "the app window". Prefer it over
 *  `BrowserWindow.getFocusedWindow()`, which can hand back a window we did not
 *  create: a DETACHED DevTools window holds focus the whole time the user is
 *  typing in the console, and toggling DevTools on THAT opens
 *  DevTools-on-DevTools instead of closing the panel. */
export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

/** Called once from main.ts after BrowserWindow creation. */
export function setMainWindow(win: BrowserWindow): void {
  mainWindow = win;
  localNavigationReady = false;
  requests.attach(win);
  win.webContents.on("did-start-navigation", (details) => {
    if (mainWindow === win && details.isMainFrame && !details.isSameDocument) {
      localNavigationReady = false;
    }
  });
  // The page that listened is gone; the one that comes back asks for what waited.
  win.webContents.on("render-process-gone", () => {
    if (mainWindow === win) localNavigationReady = false;
  });
  onWindowClosed(win, () => {
    if (mainWindow === win) {
      mainWindow = null;
      localNavigationReady = false;
    }
  });

  if (!everHadWindow) {
    everHadWindow = true;
    if (preWindowBuffer.length > 0) {
      const pending = preWindowBuffer.splice(0, preWindowBuffer.length);
      // Flush after the renderer document has loaded, plus a short grace so the
      // renderer's event subscribers (e.g. AuthProvider's sign-in listeners)
      // have mounted before we send.
      win.webContents.once("did-finish-load", () => {
        setTimeout(() => {
          for (const envelope of pending) send(win, envelope);
        }, PRE_WINDOW_FLUSH_DELAY_MS);
      });
    }
  }
}

/** Resolve once the renderer can actually receive events.
 *
 *  The cold-launch buffer above only covers emitters that run BEFORE the first
 *  window binds. A deep-link handler that awaits anything (`app.whenReady()`,
 *  safeStorage, a network call) resumes AFTER main.ts created the window in the
 *  same whenReady turn, so `emitEvent` takes the direct-send path into a
 *  document whose JS has not run yet and the event is dropped. Awaiting this
 *  first restores the buffer's guarantee — same `did-finish-load` + subscriber
 *  grace, so it holds for a mid-session window too. */
export async function whenRendererReady(): Promise<void> {
  const win = getMainWindow();
  if (!win) return; // No window yet → emitEvent still buffers.
  if (win.webContents.isLoadingMainFrame()) {
    await new Promise<void>((resolve) => {
      // Settle on any terminal outcome, and detach all three so repeated calls
      // cannot accumulate listeners on a long-lived window.
      const contents = win.webContents;
      const done = () => {
        contents.off("did-finish-load", done);
        contents.off("did-fail-load", done);
        stopClosed();
        resolve();
      };
      contents.once("did-finish-load", done);
      contents.once("did-fail-load", done);
      const stopClosed = onWindowClosed(win, done);
    });
    if (win.isDestroyed()) return;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, PRE_WINDOW_FLUSH_DELAY_MS),
    );
  }
}

/** Emit a named event to the renderer. Safe to call before the window exists or
 *  after it's closed. Before the FIRST window it buffers (cold-launch deep
 *  links); otherwise it drops silently. */
export function emitEvent(name: string, payload: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!everHadWindow && preWindowBuffer.length < MAX_PRE_WINDOW_EVENTS) {
      preWindowBuffer.push({ name, payload });
    }
    return;
  }
  send(mainWindow, { name, payload });
}

/** Electron destroys a window's WebContents before the window reports itself destroyed, and `send` throws in between.
 * A WebContents "destroyed" listener that emits runs exactly there, as does the uncaughtException relay. */
function send(win: BrowserWindow, envelope: ZerosEventEnvelope): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(IPC_EVENT_CHANNEL, envelope);
}
