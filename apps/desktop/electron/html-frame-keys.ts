import type { BrowserWindow, Input } from "electron";
import type { ShortcutStates } from "../shared/shortcut-changes";
import { shortcutAnswers } from "../shared/shortcut-keys";
import { htmlFrameWithKeyboard } from "./html-frames";
import { emitEvent } from "./ipc/events";
import { waitsForShortcut } from "./shortcut-recording";
import { shortcutStates } from "./shortcuts-store";
import { inputPress } from "./side-key";
import { isToldPress } from "./window-keys";

/** Whether the page types this press in a field of its own, which keeps it as the app's fields do. */
const IN_FIELD = `(() => {
  let at = document.activeElement;
  for (let depth = 0; depth < 32 && at?.shadowRoot?.activeElement; depth += 1) at = at.shadowRoot.activeElement;
  if (!at) return false;
  if (at.isContentEditable) return true;
  if (/^(TEXTAREA|SELECT)$/i.test(at.tagName)) return !at.disabled;
  return /^INPUT$/i.test(at.tagName) && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/i.test(at.type) && !at.disabled && !at.readOnly;
})()`;

function isAnnotateKey(input: Input, states: ShortcutStates = shortcutStates()): boolean {
  if (input.type !== "keyDown" || input.isAutoRepeat || input.isComposing) return false;
  const { now } = states.get("browser-design-mode")!, press = inputPress(input);
  if (!now) return false;
  // The standard keys count with Control as well as with Command.
  const also = !now.code && press.control && !press.meta;
  return shortcutAnswers(now, also ? { ...press, control: false, meta: true } : press) === "yes";
}

/** Annotate's key while the page of an HTML file or artifact has the keyboard. Main reads the press itself: such a page
 * may send the app any message, and must not be able to turn Annotate on with one. */
export function listenForAnnotateKey(win: BrowserWindow): void {
  const contents = win.webContents;
  contents.on("before-input-event", (_event, input) => {
    // The window is told of ⌘R itself, wherever the keyboard is.
    if (!isAnnotateKey(input) || isToldPress(input) || waitsForShortcut(win)) return;
    const at = contents.focusedFrame, frameName = at && htmlFrameWithKeyboard(contents);
    if (!frameName) return;
    at.executeJavaScript(IN_FIELD).then(inField => {
      // The person may have gone on while the page looked.
      if (inField !== true && htmlFrameWithKeyboard(contents) === frameName && !waitsForShortcut(win)) emitEvent("html-frame-toggle-annotate", { frameName });
    }, () => {});
  });
}
