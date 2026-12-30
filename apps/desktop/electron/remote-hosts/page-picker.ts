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

/** Waits in the page until there is something to tell. One waits at a time: what a page before this one still sends ends with
 * nothing. A symbol, because the names of a page's elements are the window's too. */
const listenTo = (page: number) => `new Promise(done => {
  const key = Symbol.for("zeros-picker");
  (window[key] ??= (() => {
    const said = [];
    let letters = 0, wake = null, last = 0;
    const give = () => { if (wake && said.length) { wake(said.splice(0)); wake = null; letters = 0; } };
    window.addEventListener("message", ({ source, data }) => {
      if (source !== window || typeof data?.type !== "string" || !${SAYS}.test(data.type) || said.length >= ${MESSAGES}) return;
      const text = JSON.stringify(data);
      if (letters + text.length > ${LETTERS}) return;
      letters += text.length;
      said.push(text);
      give();
    }, true);
    return (page, next) => {
      if (page < last) return next([]);
      last = page;
      wake?.([]);
      wake = next;
      give();
    };
  })())(${page}, done);
})`;

export class PagePicker {
  /** The page that is listened to. */
  private page: number | null = null;
  private pages = 0;

  constructor(private readonly contents: WebContents, private readonly hears: (said: string[]) => void) {}

  /** It has loaded. The picker sleeps in it until it's told to pick. */
  load(): void {
    const { contents } = this;
    if (contents.isDestroyed() || !pickerAllowedForUrl(contents.getURL())) return;
    if (!this.page) void this.listen(this.page = this.pages += 1);
    // No gesture of the person's: the page could take it for its own.
    void contents.mainFrame.executeJavaScript(PICKER_SCRIPT, false).catch(() => {});
  }

  /** Another page takes its place. */
  left(): void { this.page = null; }

  /** Only where its picker is: to any other page it would be a message of nobody's. */
  say(message: object): void {
    if (!this.page) return;
    void this.run(`window.postMessage(${JSON.stringify(message)}, "*")`).catch(() => {});
  }

  async drawn(): Promise<void> {
    if (!this.page) return;
    let late: NodeJS.Timeout | undefined;
    await Promise.race([
      this.run(DRAWN).catch(() => {}),
      new Promise(done => { late = setTimeout(done, DRAWN_MS); }),
    ]);
    clearTimeout(late);
  }

  /** In the page that is there now. Electron keeps a script for such a world until the page has loaded: one that never finishes
   * would never get it, and one that is on its way would get what was meant for this one. For that it asks the contents'
   * own method, which says for this one call that nothing loads. */
  private run(code: string): Promise<unknown> {
    const contents: Partial<Pick<WebContents, "isLoadingMainFrame">> & Omit<WebContents, "isLoadingMainFrame"> = this.contents;
    contents.isLoadingMainFrame = () => false;
    try { return contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]); } finally { delete contents.isLoadingMainFrame; }
  }

  private async listen(page: number): Promise<void> {
    while (this.page === page && !this.contents.isDestroyed()) {
      const answer: unknown = await this.run(listenTo(page)).catch(() => null);
      if (this.page !== page) return;
      if (!Array.isArray(answer)) { this.page = null; return; }
      const said = answer.filter((text): text is string => typeof text === "string").slice(0, MESSAGES);
      const letters = said.reduce((sum, text) => sum + text.length, 0);
      if (letters <= LETTERS) this.hears(said);
      await new Promise(done => setTimeout(done, Math.max(PAUSE_MS, letters / LETTERS_PER_MS)));
    }
  }
}
