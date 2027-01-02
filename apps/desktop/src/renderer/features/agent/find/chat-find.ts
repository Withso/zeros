// Find in one chat, while its bar is open. The matches come from the loaded
// messages (find-rows.ts), so folded and scrolled away steps count. The page is
// only asked where a match is: its folds open, the match scrolls into place and
// lights up. Nothing here writes to the transcript.

import { parseFindQuery, type FindQuery } from "@/renderer/shared/lib/find-query";
import { createFindHighlights } from "@/renderer/shared/ui/find-highlights";
import type { FindResult } from "@/renderer/shared/ui/find-bar";
import { beginChatScrollNavigation } from "../chat-scroll-navigation";
import { TRANSCRIPT_SELECTION_REVEAL_EVENT } from "../chat-selection";
import { captureHistoryPageScrollPosition, historyPageScrollTarget, type HistoryPageScrollPosition } from "../transcript-paging";
import type { AgentMessage } from "../use-agent-session";
import type { FindFolds } from "./find-folds";
import { FindHistory, type FindHistoryHost, type FindHistoryOutcome } from "./find-history";
import { createFindReader, findRowId, type FindRow, type FindTranscript } from "./find-rows";
import {
  collectPreviews,
  collectRowText,
  diffRoots,
  FIND_ROW,
  findMatches,
  isDrawn,
} from "./find-text";

const TYPING_MS = 80;
/** The chat only moves, or reads older messages, once typing pauses. */
const MOVE_MS = 300;
/** How often a growing chat is counted again, and its page marked again. */
const GROWTH_MS = 250;
const REPAINT_MS = 100;
/** Rows tried in a row when the page does not show what the data has. */
const MOVE_ROUNDS = 50;
/** Marked this far above and below the view, so a scroll meets marked text. */
const PAINT_MARGIN_PX = 600;
/** Frames a row may take to mount and draw before the page counts as right. */
const DRAW_FRAMES = 20;
const REVEAL_MS = 3_000;
/** How long older messages may take to appear once they are loaded. */
const APPEAR_MS = 3_000;
/** Frames a found match is kept in place while the text around it lays out. */
const SETTLE_FRAMES = 30;
const EDGE_PX = 24;

export interface ChatFindTranscript extends FindTranscript {
  /** Every loaded message, oldest first. */
  messages: readonly AgentMessage[];
}

interface ChatFindHost {
  scroller: HTMLElement;
  folds: FindFolds;
  history: FindHistoryHost;
  onResult(result: FindResult): void;
  /** How much of the top of the chat the bar covers. */
  covered(): number;
}

interface Hit {
  /** The row part it is in. */
  id: string;
  /** Which match of that part, from 0. */
  index: number;
}

interface PaintedPart {
  id: string;
  ranges: StaticRange[];
}

const GESTURES = ["wheel", "touchstart", "pointerdown"];
const folded = (text: string) => text.normalize("NFC").toLowerCase();
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

export class ChatFind {
  private readonly reader = createFindReader();
  private readonly history: FindHistory;
  private readonly highlights = createFindHighlights();
  private transcript: ChatFindTranscript | null = null;
  private hasOlder = false;
  private query: FindQuery | null = null;
  private typed = "";
  private rows: FindRow[] = [];
  private byId = new Map<string, FindRow>();
  private total = 0;
  private current: Hit | null = null;
  /** Where the current match was on screen, so a longer word stays on it. */
  private anchor: number | null = null;
  /** Older messages hold no match of this query. */
  private olderRead = false;
  /** Older messages turned up that this query has not looked at yet. */
  private olderIsNew = false;
  private loading = false;
  /** Counts what moves the chat. An older move stops when a newer one starts. */
  private move = 0;
  private settling = false;
  /** Where the chat stood before older messages loaded. */
  private held: HistoryPageScrollPosition | null = null;
  /** Boxes the person can't scroll, which had to scroll for the current match. */
  private readonly shifted = new Map<HTMLElement, { left: number; top: number }>();
  private painted = new Map<Element, { parts: PaintedPart[]; previews: StaticRange[] }>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private paintFrame = 0;
  /** The drawn diagram that shows its code, for the match in it. */
  private opened: Element | null = null;
  private disposed = false;
  private readonly growth: MutationObserver;

  constructor(private readonly host: ChatFindHost) {
    const { scroller, history } = host;
    this.history = new FindHistory(history);
    this.growth = new MutationObserver(() => this.after("repaint", REPAINT_MS, () => this.repaint()));
    this.observe(scroller);
    scroller.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
    for (const type of GESTURES) scroller.addEventListener(type, this.onGesture, { passive: true });
  }

  dispose(): void {
    this.disposed = true;
    this.move += 1;
    for (const timer of this.timers.values()) clearTimeout(timer);
    cancelAnimationFrame(this.paintFrame);
    this.growth.disconnect();
    this.highlights.clear();
    this.openDiagram(null);
    const { scroller } = this.host;
    scroller.removeEventListener("scroll", this.onScroll, { capture: true });
    for (const type of GESTURES) scroller.removeEventListener(type, this.onGesture);
    this.unshift();
  }

  /** The loaded chat changed: it grew, or older messages came in. */
  update(transcript: ChatFindTranscript, hasOlder: boolean): void {
    // Whether a chat has older messages is only known a moment after it opens.
    this.olderIsNew ||= hasOlder && !this.hasOlder;
    const grewBack = this.transcript?.messages[0]?.id !== transcript.messages[0]?.id;
    this.transcript = transcript;
    this.hasOlder = hasOlder;
    if (grewBack) this.holdStill();
    if (!this.query) return;
    this.after("growth", GROWTH_MS, () => {
      this.read();
      this.paint();
      if (this.olderIsNew && !this.total && !this.loading && this.older) void this.readOlder();
    });
  }

  find(text: string): void {
    this.typed = text;
    this.cancel("move");
    this.after("typing", text.trim() ? TYPING_MS : 0, () => this.search());
    this.publish();
  }

  step(direction: 1 | -1): void {
    if (this.cancel("typing")) this.search();
    this.cancel("move");
    // While older messages are read, only a step forward has somewhere to go.
    if (!this.query || (this.loading && (direction < 0 || !this.total))) return;
    this.read();
    const position = this.position();
    this.seek(position ? position + direction : this.nearest(), direction);
  }

  private search(): void {
    const query = parseFindQuery(this.typed);
    const last = this.query?.text;
    if (query && query.text === last) return this.start();
    // Older messages without "coo" have no "cookie" either.
    this.olderRead &&= !!query && !!last && folded(query.text).includes(folded(last));
    this.query = query;
    this.move += 1;
    this.settling = false;
    this.loading = false;
    this.olderIsNew = false;
    this.current = null;
    this.painted.clear();
    this.unshift();
    if (!query) {
      this.rows = [];
      this.total = 0;
      this.anchor = null;
      this.highlights.clear();
      this.openDiagram(null);
      this.publish();
      return;
    }
    this.read();
    this.paint();
    this.start();
  }

  /** Picks the match to begin at: one in view, else the nearest above it. */
  private start(): void {
    if (!this.current && !this.loading) {
      this.current = this.shownHit();
      if (this.current) {
        // Already in view: the chat stays where it is, also while it grows.
        beginChatScrollNavigation(this.host.scroller);
        this.paint();
      } else if (this.total || this.older) {
        this.after("move", MOVE_MS, () => this.seek(this.nearest(), -1));
      }
    }
    this.publish();
  }

  /** Goes to a match by its place, or to an older one before the loaded ones. */
  private seek(position: number, direction: 1 | -1): void {
    const from = this.position();
    const edge = this.edge();
    if (this.older && position <= edge && (position < 1 || !from || from > edge)) void this.readOlder();
    else if (this.total) void this.go(this.hitAt(position < 1 ? this.total : position > this.total ? 1 : position), direction);
    else this.publish();
  }

  private read(): void {
    if (!this.transcript || !this.query) return;
    this.rows = this.reader.rows(this.transcript);
    this.byId = new Map(this.rows.map((row) => [row.id, row]));
    if (this.olderRead && !this.history.isComplete()) {
      // The chat reads from somewhere else now, or let go of its oldest part.
      this.olderRead = false;
      this.olderIsNew = true;
    }
    this.count();
  }

  private count(): void {
    const { query, current } = this;
    this.total = query ? this.rows.reduce((total, { source }) => total + source.count(query), 0) : 0;
    if (query && current && current.index >= (this.byId.get(current.id)?.source.count(query) ?? 0)) this.current = null;
    this.publish();
  }

  private publish(): void {
    if (this.disposed) return;
    this.host.onResult({
      position: this.position(),
      total: this.total,
      more: !!this.query && this.older,
      searching: this.loading || this.timers.has("typing") || (!this.total && this.timers.has("move")),
    });
  }

  /** Whether older messages may still hold a match. */
  private get older(): boolean {
    return this.hasOlder && !this.olderRead;
  }

  /** Matches before a row, in the order of the chat. All of them without one. */
  private before(id: string | undefined): number {
    let count = 0;
    for (const row of this.rows) {
      if (row.id === id) break;
      count += row.source.count(this.query!);
    }
    return count;
  }

  private position(): number {
    return this.current && this.query ? this.before(this.current.id) + this.current.index + 1 : 0;
  }

  private hitAt(position: number): Hit | null {
    let rest = position;
    for (const { id, source } of this.rows) {
      const count = source.count(this.query!);
      if (rest <= count) return rest > 0 ? { id, index: rest - 1 } : null;
      rest -= count;
    }
    return null;
  }

  /** The oldest row with nothing missing after it. A chat that starts inside a
   * long turn shows that turn's message above a gap. */
  private firstLoaded(): string | undefined {
    const top = this.rows[0]?.path[0];
    if (top === undefined || this.transcript?.messages.some(({ id }) => id === top)) return this.rows[0]?.id;
    return this.rows.find(({ path }) => path[0] !== top)?.id;
  }

  /** The last match above that gap, or 0. */
  private edge(): number {
    return this.total ? this.before(this.firstLoaded()) : 0;
  }

  /** The match closest above the end of the view, or the first below it. 0 when
   * nothing loaded matches. */
  private nearest(): number {
    if (!this.total) return 0;
    const { bottom } = this.host.scroller.getBoundingClientRect();
    const turn = this.turns().filter((element) => element.getBoundingClientRect().top < bottom).at(-1);
    if (!turn) return this.total;
    const last = [...turn.querySelectorAll(`[${FIND_ROW}]`)]
      .filter((element) => element.getBoundingClientRect().top < bottom)
      .flatMap((element) => this.partsOf(element)).at(-1)
      ?? this.rows.filter(({ turnKey }) => turnKey === turn.dataset.turnKey).at(-1);
    return last ? Math.max(1, this.before(last.id) + last.source.count(this.query!)) : this.total;
  }

  private turns(): HTMLElement[] {
    return [...this.host.scroller.querySelectorAll<HTMLElement>("[data-turn-key]")];
  }

  private partsOf(element: Element): FindRow[] {
    const key = element.getAttribute(FIND_ROW)!;
    return (["head", "body"] as const).flatMap((part) => this.byId.get(findRowId(key, part)) ?? []);
  }

  private observe(root: Node): void {
    this.growth.observe(root, { childList: true, characterData: true, subtree: true });
  }

  private readonly onScroll = () => {
    if (!this.paintFrame) this.paintFrame = requestAnimationFrame(() => this.paint());
  };

  private readonly onGesture = () => {
    this.settling = false;
  };

  /** Marks the matches around the view, and trusts what the page shows: a row
   * whose words differ from its data is counted as it reads. */
  private paint(): void {
    cancelAnimationFrame(this.paintFrame);
    this.paintFrame = 0;
    const { query } = this;
    if (!query || this.disposed) return;
    const view = this.host.scroller.getBoundingClientRect();
    const near = (element: Element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return bottom > view.top - PAINT_MARGIN_PX && top < view.bottom + PAINT_MARGIN_PX;
    };
    const ranges: StaticRange[] = [];
    let current: StaticRange | null = null;
    let corrected = false;
    for (const turn of this.turns()) {
      if (!near(turn)) continue;
      for (const element of turn.querySelectorAll(`[${FIND_ROW}]`)) {
        if (!near(element)) continue;
        let row = this.painted.get(element);
        if (!row) {
          for (const root of diffRoots(element)) this.observe(root);
          row = { parts: [], previews: collectPreviews(element).flatMap((text) => findMatches(text, query)) };
          for (const part of this.partsOf(element)) {
            const text = collectRowText(element, part.part);
            if (!text) continue;
            const found = findMatches(text, query);
            if (found.length !== part.source.count(query)) {
              part.source.correct(query, found.length);
              corrected = true;
            }
            row.parts.push({ id: part.id, ranges: found });
          }
          this.painted.set(element, row);
        }
        ranges.push(...row.previews);
        for (const part of row.parts) {
          for (const [index, range] of part.ranges.entries()) {
            if (this.current?.index === index && this.current.id === part.id) current = range;
            else ranges.push(range);
          }
        }
      }
    }
    this.highlights.paint(ranges, current ? [current] : []);
    this.openDiagram(current);
    if (current) this.anchor = rectOf(current)?.top ?? this.anchor;
    if (corrected) this.count();
  }

  /** A diagram's words are its code, under the drawing (diagram-block.tsx). */
  private openDiagram(match: StaticRange | null): void {
    const diagram = match?.startContainer.parentElement?.closest("[data-diagram]") ?? null;
    if (diagram === this.opened) return;
    this.opened?.removeAttribute("data-find-here");
    diagram?.setAttribute("data-find-here", "");
    this.opened = diagram;
  }

  /** The match to start at without moving: the one the last word was on, else
   * the newest in view. */
  private shownHit(): Hit | null {
    const hits = [...this.painted.values()].flatMap(({ parts }) => parts)
      .flatMap(({ id, ranges }) => ranges.map((range, index) => ({ id, index, range, top: rectOf(range)?.top ?? 0 })));
    const { anchor } = this;
    if (anchor !== null) hits.sort((a, b) => Math.abs(b.top - anchor) - Math.abs(a.top - anchor));
    const shown = hits.reverse().find(({ range }) => this.inView(range));
    return shown ? { id: shown.id, index: shown.index } : null;
  }

  private inView(range: StaticRange): boolean {
    const rect = rectOf(range);
    if (!rect || undrawnBox(range.startContainer)) return false;
    const view = this.safeArea();
    if (rect.top < view.top || rect.bottom > view.bottom) return false;
    return clippingAncestors(range.startContainer, this.host.scroller).every((element) => {
      const box = element.getBoundingClientRect();
      return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1 && rect.left >= box.left - 1 && rect.left < box.right;
    });
  }

  private safeArea(): { top: number; bottom: number } {
    const { top, bottom } = this.host.scroller.getBoundingClientRect();
    return { top: top + this.host.covered(), bottom: bottom - EDGE_PX };
  }

  private async go(hit: Hit | null, direction: 1 | -1): Promise<void> {
    const move = ++this.move;
    const isCurrent = () => this.move === move;
    this.loading = false;
    this.unshift();
    // From here the chat stays where the match is, also while it grows.
    beginChatScrollNavigation(this.host.scroller);
    let next = hit;
    for (let round = 0; next && round < MOVE_ROUNDS; round++) {
      this.current = next;
      this.publish();
      const found = await this.reveal(next, isCurrent);
      if (!isCurrent()) return;
      if (found) return this.settle(isCurrent);
      // The page shows fewer matches here than the data has. Go past them.
      const { id } = next;
      this.count();
      const end = this.before(id) + (this.byId.get(id)?.source.count(this.query!) ?? 0);
      if (direction < 0 && end <= this.edge() && this.older) return this.readOlder();
      next = direction > 0 ? this.hitAt(end + 1) ?? this.hitAt(1) : this.hitAt(end || this.total);
    }
    this.current = null;
    this.paint();
    this.publish();
  }

  /** Opens what stands in front of a match. False once the page has drawn the
   * row without it. */
  private async reveal({ id, index }: Hit, isCurrent: () => boolean): Promise<boolean> {
    const query = this.query!;
    const deadline = performance.now() + REVEAL_MS;
    let row = this.byId.get(id);
    for (let drawn = 0; row && isCurrent() && performance.now() < deadline; await nextFrame(), row = this.byId.get(id)) {
      const { turnKey } = row;
      const turn = this.turns().find((element) => element.dataset.turnKey === turnKey);
      if (turn?.hasAttribute("data-transcript-deferred")) {
        turn.dispatchEvent(new Event(TRANSCRIPT_SELECTION_REVEAL_EVENT));
        continue;
      }
      if (this.host.folds.reveal(row)) continue;
      const found = this.locate(row, query);
      if (found?.[index]) return true;
      // A diff may first have to load its syntax colours.
      if (!found && this.awaitsDiff(row)) continue;
      drawn += 1;
      if (drawn >= DRAW_FRAMES) {
        row.source.correct(query, found?.length ?? 0);
        return false;
      }
    }
    if (isCurrent()) row?.source.correct(query, 0);
    return false;
  }

  private elementOf(row: FindRow): Element | null {
    return this.host.scroller.querySelector(`[${FIND_ROW}="${CSS.escape(row.key)}"]`);
  }

  private awaitsDiff(row: FindRow): boolean {
    const element = this.elementOf(row);
    return !!element && diffRoots(element).some((root) => !isDrawn(root));
  }

  private locate(row: FindRow, query: FindQuery): StaticRange[] | null {
    const element = this.elementOf(row);
    const text = element && collectRowText(element, row.part);
    return text && findMatches(text, query);
  }

  /** Keeps the current match in place while the turns around it, which had only
   * an estimated height, lay out. A gesture takes over at once. */
  private async settle(isCurrent: () => boolean): Promise<void> {
    const { scroller, folds } = this.host;
    this.settling = true;
    for (let frame = 0; frame < SETTLE_FRAMES && this.settling && isCurrent(); frame++) {
      const row = this.current && this.byId.get(this.current.id);
      if (!row) break;
      // A long message only folds once it is on screen.
      const opened = folds.reveal(row);
      const range = this.locate(row, this.query!)?.[this.current!.index];
      const moved = !!range && !opened && this.bringIntoView(range);
      if (moved) frame = Math.min(frame, SETTLE_FRAMES / 2);
      if (frame === 0) this.repaint();
      await nextFrame();
      // A match near the end of the chat must not start following the agent.
      if (moved && this.settling && isCurrent()) beginChatScrollNavigation(scroller, { to: range.startContainer });
    }
    if (isCurrent()) this.repaint();
  }

  private repaint(): void {
    this.painted.clear();
    this.paint();
  }

  /** Whether anything had to scroll. */
  private bringIntoView(range: StaticRange): boolean {
    if (this.inView(range)) return false;
    const { scroller } = this.host;
    const view = this.safeArea();
    const scrollBy = (distance: number) => {
      const { scrollTop } = scroller;
      scroller.scrollTop += distance;
      return scroller.scrollTop !== scrollTop;
    };
    const undrawn = undrawnBox(range.startContainer);
    if (undrawn) {
      // Chromium can skip a visible turn for one frame as it switches to
      // content-visibility: auto. Let settle measure the line next frame.
      const box = undrawn.getBoundingClientRect();
      if (box.bottom > view.top && box.top < view.bottom) return false;
      return scrollBy(box.top - view.top);
    }
    let moved = false;
    for (const element of clippingAncestors(range.startContainer, scroller)) {
      const rect = rectOf(range);
      if (!rect) return false;
      const box = element.getBoundingClientRect();
      const { scrollTop: top, scrollLeft: left } = element;
      if (rect.top < box.top || rect.bottom > box.bottom) element.scrollTop += rect.top - box.top - box.height / 3;
      if (rect.left < box.left || rect.right > box.right) element.scrollLeft += rect.left - box.left - box.width / 3;
      if (element.scrollTop === top && element.scrollLeft === left) continue;
      moved = true;
      const { overflowX, overflowY } = getComputedStyle(element);
      if ((overflowX === "hidden" || overflowY === "hidden") && !this.shifted.has(element)) this.shifted.set(element, { left, top });
    }
    const rect = rectOf(range);
    if (rect && (rect.top < view.top || rect.bottom > view.bottom)) {
      moved = scrollBy(rect.top - view.top - (view.bottom - view.top) / 3) || moved;
    }
    return moved;
  }

  /** Cut off text goes back to its start once the match in it is left. */
  private unshift(): void {
    for (const [element, { left, top }] of this.shifted) element.scrollTo({ left, top, behavior: "instant" });
    this.shifted.clear();
  }

  /** The loaded part has run out: read back to the next match and go there. */
  private async readOlder(): Promise<void> {
    const query = this.query!;
    const move = ++this.move;
    const isCurrent = () => this.move === move && !this.disposed;
    const oldest = this.transcript?.messages[0]?.id;
    this.loading = true;
    this.olderIsNew = false;
    this.publish();
    let outcome: FindHistoryOutcome;
    let hit: Hit | null = null;
    do {
      const start = this.transcript?.messages[0]?.id;
      outcome = await this.history.through({
        holds: (messages) => this.reader.holds(messages, query, this.transcript?.steps),
        isWanted: isCurrent,
        onLoad: () => {
          this.held = captureHistoryPageScrollPosition(this.host.scroller);
        },
      });
      const deadline = performance.now() + APPEAR_MS;
      const appeared = () => this.transcript?.messages[0]?.id !== start;
      while (outcome === "found" && isCurrent() && !appeared() && performance.now() < deadline) await nextFrame();
      if (!isCurrent()) return;
      if (outcome === "found" && !appeared()) outcome = "failed";
      this.read();
      hit = this.lastBefore(oldest);
      // Without one, the match was in a message the chat does not show. Read on.
    } while (outcome === "found" && !hit);
    this.loading = false;
    this.olderRead = outcome === "none";
    // It could not look any further yet. The next step goes on from there.
    if (!hit && outcome !== "none" && this.current) return this.publish();
    hit ??= this.hitAt(this.edge() || this.total);
    this.publish();
    if (hit) await this.go(hit, -1);
  }

  /** The last match in a message before this one. Agents that ran side by side
   * each show their own steps together, so it can stand below newer ones. */
  private lastBefore(messageId: string | undefined): Hit | null {
    const older = new Set<string>();
    for (const { id } of this.transcript?.messages ?? []) {
      if (id === messageId) break;
      older.add(id);
    }
    const row = this.rows.filter(({ path, source }) => older.has(path.at(-1)!) && source.count(this.query!) > 0).at(-1);
    return row ? { id: row.id, index: row.source.count(this.query!) - 1 } : null;
  }

  /** Older messages came in above: what is on screen stays where it is. */
  private holdStill(): void {
    const { held, host: { scroller } } = this;
    this.held = null;
    const top = held && historyPageScrollTarget(scroller, held, true);
    if (top !== null && top !== scroller.scrollTop) scroller.scrollTop = top;
  }

  /** Runs once after `ms`. A repeat keeps the first deadline, except typing. */
  private after(name: "typing" | "move" | "growth" | "repaint", ms: number, run: () => void): void {
    if (name === "typing" || name === "move") this.cancel(name);
    if (this.timers.has(name) || this.disposed) return;
    this.timers.set(name, setTimeout(() => {
      this.timers.delete(name);
      run();
    }, ms));
  }

  private cancel(name: string): boolean {
    const timer = this.timers.get(name);
    clearTimeout(timer);
    return this.timers.delete(name);
  }
}

/** The first line of a match on screen, or null while it has no box. */
function rectOf(range: StaticRange): DOMRect | null {
  if (!range.startContainer.isConnected) return null;
  const live = document.createRange();
  try {
    live.setStart(range.startContainer, range.startOffset);
    live.setEnd(range.endContainer, range.endOffset);
  } catch {
    return null; // The text changed after it was read. The next paint reads it.
  }
  return live.getClientRects()[0] ?? null;
}

const parentOf = (node: Node): Element | null =>
  node.parentElement ?? (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null);

/** The box around a node that the browser has not drawn inside yet, because it
 * is far outside the view (`content-visibility`). */
function undrawnBox(node: Node): Element | null {
  let undrawn = false;
  for (let element = parentOf(node); element; element = parentOf(element)) {
    if (element.checkVisibility({ contentVisibilityAuto: true })) return undrawn ? element : null;
    // An element without a box of its own always answers no.
    undrawn ||= getComputedStyle(element).display !== "contents";
  }
  return null;
}

/** The boxes between a match and the chat that can hide it, innermost first. */
function clippingAncestors(node: Node, scroller: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (let parent: Node | null = node.parentNode; parent && parent !== scroller; ) {
    if (parent instanceof ShadowRoot) {
      parent = parent.host;
      continue;
    }
    if (parent instanceof HTMLElement) {
      const { overflowX, overflowY } = getComputedStyle(parent);
      if (overflowX !== "visible" || overflowY !== "visible") found.push(parent);
    }
    parent = parent.parentNode;
  }
  return found;
}
