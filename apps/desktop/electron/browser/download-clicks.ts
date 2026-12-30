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
  /** The app did, to load it anew. */
  byApp: boolean;
  /** A file that comes now may be what the person sent it to. */
  replaces: boolean;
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
    else {
      this.page(page).clicks += 1;
      this.page(page).replaces = false;
    }
  }

  /** The person sent the page somewhere from outside it: Reload, Back, an
   * address. That is a click too. */
  send(page: string): void {
    this.press(page);
    Object.assign(this.page(page), { sent: "asked", byApp: false, replaces: true });
  }

  /** The app loads the page anew by itself, which is no click: what the person
   * refused stays refused. */
  renew(page: string): void {
    const known = this.pages.get(page);
    if (known && !known.sent) Object.assign(known, { sent: "asked", byApp: true });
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
   * the page before it still started. True: it takes that one's place, also
   * when the app loaded it anew. */
  arrive(page: string): boolean {
    const known = this.pages.get(page);
    if (!known) return false;
    const isSent = known.sent === "loading";
    if (isSent && !known.byApp) known.clicks += 1;
    Object.assign(known, { sent: null, replaces: false });
    return isSent;
  }

  /** A file comes. True once when it stands for the page that the person asked
   * for: an address can be a file, and then no page arrives. */
  replaces(page: string): boolean {
    const known = this.pages.get(page);
    if (!known?.replaces) return false;
    known.replaces = false;
    return true;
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
      page = { clicks: 0, seen: 0, seenElsewhere: this.elsewhere, countedAt: 0, sent: null, byApp: false, replaces: false };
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
