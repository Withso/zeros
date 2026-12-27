import { isMacPlatform } from "../../platform/external-links";

/** ProseMirror claims ⌘B (Ctrl+B elsewhere) in every editor, also in one that has no bold text. A handler that
 *  returns true makes it leave the event alone, so the key reaches the app, which toggles the sidebar.
 *  On a Mac, Ctrl+B stays the library's: it moves the cursor. */
export function leavesBoldKeyToTheApp(event: KeyboardEvent): boolean {
  return event.keyCode === 66 && !event.altKey && !event.shiftKey &&
    (isMacPlatform() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
}

/** Where the app doesn't take the key, the browser would turn the text bold by itself. */
export function refusesBoldText(event: InputEvent): boolean {
  if (event.inputType !== "formatBold") return false;
  event.preventDefault();
  return true;
}
