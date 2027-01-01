// macOS hands the click that brings a window to the front to that window only when it is created with `acceptFirstMouse`.
// Zeros asks for it, so that "Restart" in the update notice works while another app is in front, and holds that one click back
// here. Everywhere else it still only brings Zeros to the front, as it always has.

import { BrowserWindow, screen, type App, type MouseInputEvent, type Point, type WebContents } from "electron";

/** macOS sends the press first and tells that the window came to the front some ms later. This covers the other order. */
const SAME_CLICK_MS = 250;
/** Agents and tests press without the pointer being there. Theirs is never the click that brought the window to the front. */
const AT_POINTER_PX = 8;

export type HeldPress = { down: Point; up: Point };

/** Holds back the click that brings the main window to the front, from its page, the frames in it and the views on it.
 *  `tell` gets where it was pressed and released, in the page's own pixels. */
export function installFirstPress(app: App, mainWindow: () => BrowserWindow | null, tell: (press: HeldPress) => void): void {
  let front = false, since = 0;
  app.on("browser-window-focus", (_event, win) => {
    if (win !== mainWindow() || front) return;
    front = true;
    since = Date.now();
  });
  app.on("browser-window-blur", (_event, win) => { if (win === mainWindow()) front = false; });

  const bringsForward = (win: BrowserWindow, at: Point): boolean => {
    const focused = win.isFocused();
    if (focused && front && Date.now() - since >= SAME_CLICK_MS) return false;
    const pointer = screen.getCursorScreenPoint();
    if (Math.hypot(pointer.x - at.x, pointer.y - at.y) > AT_POINTER_PX) return false;
    front = focused;
    since = 0;
    return true;
  };

  app.on("web-contents-created", (_event, contents: WebContents) => {
    let down: Point | null = null;
    contents.on("before-mouse-event", (event, mouse: MouseInputEvent) => {
      if (mouse.type !== "mouseDown" && !down) return;
      const win = BrowserWindow.fromWebContents(contents);
      if (!win || win !== mainWindow()) return;
      const at = { x: mouse.globalX ?? 0, y: mouse.globalY ?? 0 };
      if (mouse.type === "mouseDown") {
        down = mouse.button === "left" && bringsForward(win, at) ? at : null;
        if (down) event.preventDefault();
      } else if (down && (mouse.type === "mouseMove" || mouse.type === "mouseUp")) {
        event.preventDefault();
        if (mouse.type === "mouseMove") return;
        const from = down;
        down = null;
        if (contents !== win.webContents) return;
        const page = win.getContentBounds(), zoom = contents.getZoomFactor();
        const inPage = (point: Point) => ({ x: (point.x - page.x) / zoom, y: (point.y - page.y) / zoom });
        tell({ down: inPage(from), up: inPage(at) });
      }
    });
  });
}
