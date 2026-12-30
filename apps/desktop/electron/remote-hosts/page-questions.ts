// `alert` and `confirm` of a page that lies over the window with contents of its own.
import { dialog, type BrowserWindow, type WebContents } from "electron";

type Asks = "-run-dialog" | "-cancel-dialogs";
interface Dialogs {
  listenerCount(name: Asks): number;
  removeAllListeners(name: Asks): void;
  on(name: "-run-dialog", asked: (question: { dialogType: string; messageText: string }, answer: (yes: boolean, text: string) => void) => void): void;
  on(name: "-cancel-dialogs", over: () => void): void;
}
/** As Electron has it for every page that may be silenced. */
const NO_MORE = "Prevent this app from creating additional dialogs", LONGEST = 10_000;

/**
 * Asks in the app's window, as a page of Local does, but only while the person sees the page. Electron asks for any page of a
 * window and has no public way to tell them apart, so this takes the place of its own listener. A version without that keeps
 * the view's `disableDialogs`: nothing is asked then.
 */
export function askInWindow(contents: WebContents, window: () => BrowserWindow | null, onScreen: () => boolean): { outOfSight(): void } {
  const page = contents as unknown as Dialogs, open = new Set<{ closes: AbortController; no: () => void }>();
  let asked = 0, silent = false;
  if (!page.listenerCount("-run-dialog")) return { outOfSight: () => {} };
  page.removeAllListeners("-run-dialog");
  page.on("-run-dialog", ({ dialogType, messageText }, answer) => {
    const confirms = dialogType === "confirm", win = window();
    if (silent || !win || !onScreen() || (!confirms && dialogType !== "alert")) return answer(false, "");
    const closes = new AbortController(), question = { closes, no: () => answer(false, "") };
    open.add(question);
    void dialog.showMessageBox(win, {
      message: messageText.slice(0, LONGEST), checkboxLabel: ++asked > 1 ? NO_MORE : "", signal: closes.signal,
      ...(confirms ? { buttons: ["OK", "Cancel"], defaultId: 0, cancelId: 1 } : { buttons: ["OK"], defaultId: -1, cancelId: 0 }),
    }).then(({ response, checkboxChecked }) => {
      silent ||= checkboxChecked;
      if (open.delete(question)) answer(response === 0, "");
    }, () => { if (open.delete(question)) question.no(); });
  });
  const close = (say: boolean) => { for (const { closes, no } of [...open]) { open.clear(); closes.abort(); if (say) no(); } };
  // Its page is gone, and with it whoever waits for the answer.
  page.on("-cancel-dialogs", () => close(false));
  return { outOfSight: () => close(true) };
}
