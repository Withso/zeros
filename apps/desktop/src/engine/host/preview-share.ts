import { z } from "zod";
import { RELAY_ALLOWANCE } from "@zeros/protocol/relay/allowance";
import { BODY, wireSize } from "@zeros/protocol/relay/records";
import { readPrivateFile, writePrivateFile } from "./private-file";

/**
 * What pages take of the line that chats need too. The Relay gives a computer 50 messages and 2 MiB a second, and ends
 * a connection that takes more: pages have half of that.
 *
 * `pages`: of the day's allowance. A quarter is about two hundred first loads of a page with 300 files, or two thousand
 * reloads, and leaves chats three times as much. That is from one measured page, not from many people's days.
 * `person`: of that, where others can use this computer too, so that nobody uses up everybody's pages.
 * `everything`: with this much of the day used by whatever it was, the rest is for chats alone.
 */
export const PREVIEW_SHARE = Object.freeze({ messagesPerSecond: 25, bytesPerSecond: 2 ** 20, pages: 0.25, person: 0.5, everything: 0.7 });

const DAY_MS = 86_400_000, FILE = "relay-day.json", MAX_FILE = 65_536;
/** After so many bytes the other side confirms them, with a message of its own. */
const CONFIRMS = 65_536;
/** What a frame, with its length before it, is for the Relay: every message is filled up to one of a few sizes. */
const carried = (frame: number) => {
  const all = frame + 4, full = Math.floor(all / BODY.bulk), rest = all % BODY.bulk;
  return { messages: full + (rest ? 1 : 0), bytes: full * wireSize("bulk", BODY.bulk) + (rest ? wireSize("bulk", rest) : 0) };
};

const count = z.strictObject({ messages: z.number().min(0), bytes: z.number().min(0) });
const saved = z.strictObject({ day: z.int(), pages: count, people: z.record(z.string(), count), everything: count });
type Count = z.infer<typeof count>;
type Day = z.infer<typeof saved>;

/** Counts what goes over the Relay today: for pages, for each person's pages, and in all. It keeps two numbers of each, until the day ends, and nothing else. */
export class PreviewShare {
  private today: Day;
  private changed = false;
  private isSlow: { month: boolean } | null = null;
  private tokens = { at: 0, messages: PREVIEW_SHARE.messagesPerSecond as number, bytes: PREVIEW_SHARE.bytesPerSecond as number };

  constructor(private readonly root: string, private readonly now: () => number = Date.now, private readonly clock: () => number = () => performance.now()) {
    this.tokens.at = clock();
    this.today = this.read() ?? this.fresh();
  }

  /** Milliseconds until pages may send again. */
  wait(): number {
    const { tokens } = this, at = this.clock(), seconds = Math.max(0, at - tokens.at) / 1_000, { messagesPerSecond, bytesPerSecond } = PREVIEW_SHARE;
    tokens.at = at;
    tokens.messages = Math.min(messagesPerSecond, tokens.messages + seconds * messagesPerSecond);
    tokens.bytes = Math.min(bytesPerSecond, tokens.bytes + seconds * bytesPerSecond);
    // A message may borrow what it is too large for. The next one waits for that.
    return Math.ceil(Math.max((1 - tokens.messages) / messagesPerSecond, -tokens.bytes / bytesPerSecond, 0) * 1_000 - 1e-6);
  }

  sent(frame: number, account: string): void {
    const { messages, bytes } = carried(frame);
    this.tokens.messages -= messages;
    this.tokens.bytes -= bytes;
    this.heard(frame, account);
  }

  /** A frame of so many bytes with parts of this person's pages, from either side. */
  heard(frame: number, account: string): void {
    const { pages, people } = this.day(), { messages, bytes } = carried(frame), confirmed = frame / CONFIRMS;
    this.changed = true;
    for (const used of [pages, people[account] ??= { messages: 0, bytes: 0 }]) {
      used.messages += messages + confirmed;
      used.bytes += bytes + confirmed * wireSize("bulk", 0);
    }
  }

  /** Any message, as the Relay counts it. */
  everything(bytes: number): void {
    const { everything } = this.day();
    this.changed = true;
    everything.messages += 1;
    everything.bytes += bytes;
  }

  /** The Relay's own word. For the rest of the month it doesn't say when that ends. */
  slow(slow: boolean, month = false): void { this.isSlow = slow ? { month } : null; }

  /** Why this person's pages wait, or null while they may go on. `others`: whether anybody else can use this computer. */
  paused(account: string, others: boolean): { resetIn?: number } | null {
    const { pages, people, everything } = this.day(), mine = people[account], reached = (used: Count, part: number) =>
      used.messages >= RELAY_ALLOWANCE.dailyMessages * part || used.bytes >= RELAY_ALLOWANCE.dailyBytes * part;
    if (this.isSlow?.month) return {};
    return this.isSlow || reached(pages, PREVIEW_SHARE.pages) || (others && mine && reached(mine, PREVIEW_SHARE.pages * PREVIEW_SHARE.person)) || reached(everything, PREVIEW_SHARE.everything)
      ? { resetIn: (this.today.day + 1) * DAY_MS - this.now() } : null;
  }

  /** Called about every minute, and at the end. Without it a restart would begin the day again. */
  save(): void {
    if (!this.changed) return;
    try { writePrivateFile(this.root, FILE, JSON.stringify(this.today), { exclusive: false }); this.changed = false; }
    catch { /* A full disk, for example. It counts on, and tries again. */ }
  }

  private day(): Day {
    if (Math.floor(this.now() / DAY_MS) !== this.today.day) this.today = this.fresh();
    return this.today;
  }

  private fresh(): Day { return { day: Math.floor(this.now() / DAY_MS), pages: { messages: 0, bytes: 0 }, people: {}, everything: { messages: 0, bytes: 0 } }; }

  private read(): Day | null {
    try {
      const day = saved.parse(JSON.parse(readPrivateFile(this.root, FILE, MAX_FILE) ?? ""));
      return day.day === Math.floor(this.now() / DAY_MS) ? day : null;
    } catch { return null; }
  }
}
