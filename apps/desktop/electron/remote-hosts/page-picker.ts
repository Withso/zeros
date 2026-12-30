// Annotate's picker in a page of another computer: the same script that this Mac's own tabs put into theirs
// (iframe-picker-script.ts). There it speaks to the window around it. Here the page has none, so it speaks to itself, and what
// it says is heard from a world of its own, which no script of the page can reach into. It's the page's word all the same.
import type { WebContents } from "electron";
import { PICKER_SCRIPT } from "../iframe-picker-script";
import { pickerAllowedForUrl } from "../iframe-picker-policy";

/** Neither the page's own (0) nor the one that Electron keeps for preloads (999). */
const WORLD = 1_001;
/** What one answer may hold, in messages and in letters. */
const MESSAGES = 64, LETTERS = 512 * 1024;
/** Once a frame at most, and a page that says a lot is heard more seldom. */
const PAUSE_MS = 16, LETTERS_PER_MS = 2_000;
/** A page draws in the next frame what it was told to, and that is there with the one after. */
const DRAWN = "new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))", DRAWN_MS = 250;
const SAYS = /^zeros:picker:(ready|exited|toggle-request|single-selected|batch-selected|picks-changed|space-held|pin-hover|pin-click|pins-status|region-drag|page-scroll|capture-ready|regions-escape|region-key)$/;

/** Waits in the page until there is something to tell. A symbol, because the names of a page's elements are the window's too. */
const LISTEN = `new Promise(done => {
  const key = Symbol.for("zeros-picker");
  (window[key] ??= (() => {
    const said = [];
    let letters = 0, wake = null;
    const give = () => { if (wake && said.length) { wake(said.splice(0)); wake = null; letters = 0; } };
    window.addEventListener("message", ({ source, data }) => {
      if (source !== window || typeof data?.type !== "string" || !${SAYS}.test(data.type) || said.length >= ${MESSAGES}) return;
      const text = JSON.stringify(data);
      if (letters + text.length > ${LETTERS}) return;
      letters += text.length;
      said.push(text);
      give();
    }, true);
    return next => { wake = next; give(); };
  })())(done);
})`;

export class PagePicker {
  /** The page that is listened to. */
  private page: object | null = null;

  constructor(private readonly contents: WebContents, private readonly hears: (said: string[]) => void) {}

  /** It has loaded. The picker sleeps in it until it's told to pick. */
  load(): void {
    const { contents } = this;
    if (contents.isDestroyed() || !pickerAllowedForUrl(contents.getURL())) return;
    if (!this.page) void this.listen(this.page = {});
    // No gesture of the person's: the page could take it for its own.
    void contents.mainFrame.executeJavaScript(PICKER_SCRIPT, false).catch(() => {});
  }

  /** Another page takes its place. */
  left(): void { this.page = null; }

  /** Only where its picker is: to any other page it would be a message of nobody's. */
  say(message: object): void {
    if (!this.page) return;
    void this.contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `window.postMessage(${JSON.stringify(message)}, "*")` }]).catch(() => {});
  }

  async drawn(): Promise<void> {
    if (!this.page) return;
    let late: NodeJS.Timeout | undefined;
    await Promise.race([
      this.contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code: DRAWN }]).catch(() => {}),
      new Promise(done => { late = setTimeout(done, DRAWN_MS); }),
    ]);
    clearTimeout(late);
  }

  private async listen(page: object): Promise<void> {
    while (this.page === page && !this.contents.isDestroyed()) {
      const answer: unknown = await this.contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code: LISTEN }]).catch(() => null);
      if (this.page !== page) return;
      if (!Array.isArray(answer)) { this.page = null; return; }
      const said = answer.filter((text): text is string => typeof text === "string").slice(0, MESSAGES);
      const letters = said.reduce((sum, text) => sum + text.length, 0);
      if (letters <= LETTERS) this.hears(said);
      await new Promise(done => setTimeout(done, Math.max(PAUSE_MS, letters / LETTERS_PER_MS)));
    }
  }
}
