// Older messages of the open chat, read while its find bar is open. They wait
// here until one of them holds a match: the chat only loads what find will
// show, and the next word looks through them before anything is read again.

import type { AgentMessage } from "../use-agent-session";

/** One search reads at most this many pages. The next step goes on from there,
 * so a rare word in a huge cloud chat can't use up the account's requests. */
export const FIND_PAGES_PER_SEARCH = 25;
/** Looks through what it holds this long before other work gets a turn. */
const SLICE_MS = 12;
const BUSY_RETRY_MS = 50;

export interface FindHistoryPage<P> {
  messages: AgentMessage[];
  /** Set for this Mac's copy of a cloud chat, which can end before the chat does. */
  cached: P | null;
}

export interface FindHistoryHost<P = unknown> {
  /** The oldest loaded message, and a mark that changes with what the chat reads from. Null while nothing can load. */
  loaded(): { oldestId: string; source: unknown } | null;
  /** The page before a message, null when it can't be told. An empty one is the start of the chat. */
  read(beforeId: string): Promise<FindHistoryPage<P> | null>;
  /** Scrolling up is loading a page of its own. */
  busy(): boolean;
  /** Loads messages in front of the oldest one. */
  publish(messages: AgentMessage[], cached: P | null): void;
}

export interface FindHistorySearch {
  /** Whether a page has a match the chat would show. */
  holds(messages: AgentMessage[]): boolean;
  isWanted(): boolean;
  /** The chat is about to grow at its start. */
  onLoad(): void;
}

/** `paused` read its share without a match; asking again goes on from there. */
export type FindHistoryOutcome = "found" | "none" | "paused" | "failed";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class FindHistory<P = unknown> {
  /** Oldest first. The last page leads up to `before`. */
  private pages: FindHistoryPage<P>[] = [];
  private before: string | null = null;
  private source: unknown = null;
  private ended = false;

  constructor(private readonly host: FindHistoryHost<P>) {}

  /** Whether the start of the chat has been reached. */
  isComplete(): boolean {
    this.align();
    return this.ended;
  }

  /** Loads the chat through the nearest older page that holds a match. */
  async through(search: FindHistorySearch): Promise<FindHistoryOutcome> {
    const searched = new Set<FindHistoryPage<P>>();
    let slice = performance.now();
    for (let reads = 0; search.isWanted() && this.align(); ) {
      const page = this.pages.filter((held) => !searched.has(held)).at(-1);
      if (page) {
        searched.add(page);
        if (search.holds(page.messages)) return this.load(page, search);
        if (performance.now() - slice > SLICE_MS) {
          await pause(0);
          slice = performance.now();
        }
      } else if (this.ended) {
        return "none";
      } else if (reads === FIND_PAGES_PER_SEARCH) {
        return "paused";
      } else {
        reads += 1;
        if (!(await this.readPage())) return "failed";
        slice = performance.now();
      }
    }
    return "failed";
  }

  private cursor(): string | null {
    return this.pages[0]?.messages[0].id ?? this.before;
  }

  private async readPage(): Promise<boolean> {
    const { source } = this;
    const cursor = this.cursor();
    const page = cursor && await this.host.read(cursor);
    if (!this.align()) return false;
    // The chat reads from somewhere else now, or another search was first. Look again.
    if (this.source !== source || cursor !== this.cursor()) return true;
    if (!page) return false;
    if (page.messages.length) this.pages.unshift(page);
    else if (page.cached) return false;
    else this.ended = true;
    return true;
  }

  private async load(page: FindHistoryPage<P>, { isWanted, onLoad }: FindHistorySearch): Promise<FindHistoryOutcome> {
    while (this.host.busy() && isWanted()) await pause(BUSY_RETRY_MS);
    if (!isWanted() || !this.align()) return "failed";
    const index = this.pages.indexOf(page);
    // Scrolling up loaded it in the meantime.
    if (index < 0) return "found";
    onLoad();
    this.host.publish(this.pages.slice(index).flatMap(({ messages }) => messages), page.cached);
    return "found";
  }

  /** Keeps the held pages next to the loaded chat, which also grows when the
   * person scrolls up and can drop its oldest messages while the agent writes. */
  private align(): boolean {
    const loaded = this.host.loaded();
    if (!loaded) return false;
    if (loaded.source === this.source && loaded.oldestId === this.before) return true;
    const index = loaded.source === this.source
      ? this.pages.findIndex(({ messages }) => messages.some(({ id }) => id === loaded.oldestId))
      : -1;
    if (index < 0) {
      this.pages = [];
      this.ended = false;
    } else {
      const page = this.pages[index];
      const messages = page.messages.slice(0, page.messages.findIndex(({ id }) => id === loaded.oldestId));
      this.pages = [...this.pages.slice(0, index), ...(messages.length ? [{ ...page, messages }] : [])];
    }
    this.before = loaded.oldestId;
    this.source = loaded.source;
    return true;
  }
}
