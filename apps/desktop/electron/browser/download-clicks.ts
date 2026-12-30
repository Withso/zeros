// Which downloads belong to one click. "Ask every time" asks again for each
// click that starts a download, and a page that starts files by itself gets
// one question for all of them.

/** Chromium counts a download as the person's for five seconds after a click,
 * also one that a script starts on its own. */
const GESTURE_MS = 5_500;

interface Page {
  clicks: number;
  seen: number;
  seenElsewhere: number;
  countedAt: number;
  /** Where the person sent it: not under way yet, or no page arrived yet. */
  sent: "asked" | "loading" | null;
}

export class DownloadClicks {
  private readonly pages = new Map<string, Page>();
  private elsewhere = 0;
  private lastAt = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** A press in the window, `page` when it went into one. A page can keep the
   * focus from moving, so a press without a page may still be one in it. */
  press(page: string | null): void {
    this.lastAt = this.now();
    if (page === null) this.elsewhere += 1;
    else this.page(page).clicks += 1;
  }

  /** The person sent the page somewhere from outside it: Reload, Back, an
   * address. That is a click too. */
  send(page: string): void {
    this.press(page);
    this.page(page).sent = "asked";
  }

  /** A load starts in it. Chromium doesn't say when one leads to no page (a
   * file, or Stop), so that shows only when the next one starts, and that one
   * is the page's own. */
  start(page: string, inPage: boolean): void {
    const known = this.pages.get(page);
    if (!known?.sent || (inPage && known.sent === "loading")) return;
    known.sent = known.sent === "asked" && !inPage ? "loading" : null;
  }

  /** A page arrived. Where the person sent it, its files are apart from those
   * the page before it still started. */
  arrive(page: string): void {
    const known = this.pages.get(page);
    if (known?.sent === "loading") known.clicks += 1;
    if (known) known.sent = null;
  }

  /** The person answered this page's card, which isn't a click in the page. */
  answered(page: string): void {
    this.settle(this.page(page));
  }

  /** Whether this download comes from another click than the page's last one.
   * `gesture` is what Chromium says about it. */
  isNew(name: string, gesture: boolean): boolean {
    const known = this.pages.has(name);
    const page = this.page(name);
    const isNew =
      !known ||
      page.clicks !== page.seen ||
      (gesture &&
        (this.elsewhere !== page.seenElsewhere ||
          // A press nobody reported, such as one by VoiceOver.
          this.now() - Math.max(this.lastAt, page.countedAt) > GESTURE_MS));
    if (isNew) this.settle(page);
    return isNew;
  }

  forget(page: string): void {
    this.pages.delete(page);
  }

  private settle(page: Page): void {
    page.seen = page.clicks;
    page.seenElsewhere = this.elsewhere;
    page.countedAt = this.now();
  }

  private page(name: string): Page {
    let page = this.pages.get(name);
    if (!page) {
      page = { clicks: 0, seen: 0, seenElsewhere: this.elsewhere, countedAt: 0, sent: null };
      this.pages.set(name, page);
    }
    return page;
  }
}

/** The presses that can start a download: one per double click, and the keys
 * that press what has the focus. */
export function isPress(input: { type: string; clickCount?: number; key?: string; isAutoRepeat?: boolean }): boolean {
  if (input.type === "mouseUp") return (input.clickCount ?? 1) <= 1;
  return input.type === "keyDown" && !input.isAutoRepeat && (input.key === "Enter" || input.key === " ");
}
