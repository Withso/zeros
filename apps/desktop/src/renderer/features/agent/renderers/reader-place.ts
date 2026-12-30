// Once somebody has scrolled, nothing they see moves because a block changes
// its height late. The change waits until the block is at an edge of the view
// or out of it, where the browser keeps everything in view in its place. Right
// after a jump nobody has begun to read, so what follows its target may move.

import { CHAT_SCROLL_NAVIGATION_EVENT, type ChatScrollNavigation } from "../chat-scroll-navigation";

/** How long a page counts as opening, and a scroll as going on. */
const RECENT_MS = 1_000;
/** How long after a jump nobody has begun to read what it brought. */
const UNREAD_MS = 1_500;

interface Reader {
  /** When the page was first seen here. */
  since: number;
  /** When somebody last scrolled in it, or pressed something. */
  moved: number;
  /** When a jump last went to a turn or a match, and to which. */
  jumped: number;
  to?: WeakRef<Node>;
}
const readers = new WeakMap<Element, Reader>();

export function watchReader(scroller: HTMLElement): Reader {
  const watched = readers.get(scroller);
  if (watched) return watched;
  const reader: Reader = { since: performance.now(), moved: -Infinity, jumped: -Infinity };
  readers.set(scroller, reader);
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
    scroller.addEventListener(type, () => { reader.moved = performance.now(); }, { passive: true });
  // A drag of the scroll bar and a fling go on without a new event of theirs.
  scroller.addEventListener("scroll", () => {
    if (performance.now() - reader.moved < RECENT_MS) reader.moved = performance.now();
  }, { passive: true });
  scroller.addEventListener(CHAT_SCROLL_NAVIGATION_EVENT, (event) => {
    const { to } = (event as CustomEvent<ChatScrollNavigation>).detail;
    reader.to = to && new WeakRef(to);
    // The jump's own scroll is not the reader's.
    if (to) Object.assign(reader, { jumped: performance.now(), moved: -Infinity });
  });
  return reader;
}

export function scrollerOf(block: Element): HTMLElement | null {
  for (let at = block.parentElement; at; at = at.parentElement)
    if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  return null;
}

/** Whether a block that came into the page at `appeared` may get `change` px
 * higher now. While a page opens it may; so may it at the end that a chat
 * follows, where the end stays and what is above moves on. */
export function mayGrow(block: Element, change: number, appeared: number): boolean {
  const scroller = scrollerOf(block);
  if (!scroller) return true;
  const follows = scroller.dataset.followsTail;
  if (follows === "true") return true;
  const { since, moved, jumped, to } = watchReader(scroller);
  // A part of a chat that came later was scrolled to.
  if (moved < appeared - RECENT_MS && (follows === undefined || appeared < since + RECENT_MS)) return true;
  const target = to?.deref();
  if (target?.isConnected && moved < jumped && performance.now() - Math.max(jumped, appeared) < UNREAD_MS &&
    block.compareDocumentPosition(target) & (Node.DOCUMENT_POSITION_PRECEDING | Node.DOCUMENT_POSITION_CONTAINED_BY)) return true;
  const view = scroller.getBoundingClientRect();
  const { top, bottom } = block.getBoundingClientRect();
  if (bottom <= view.top || top >= view.bottom || (top < view.top && bottom > view.bottom)) return true;
  // The page must be long enough to take the change up.
  if (top < view.top) return scroller.scrollTop + change >= 0;
  return bottom > view.bottom && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop + change >= 0;
}
