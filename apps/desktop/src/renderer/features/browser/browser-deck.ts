// ──────────────────────────────────────────────────────────
// The Browser deck: floats and agent pictures in picture
// ──────────────────────────────────────────────────────────
//
// Floated tabs and every working agent's page share one deck in a corner of
// the chat column. The front card is live; the others tuck behind it, 10px
// apart, and slide 40px apart on hover so each bar shows. Clicking a bar
// brings that card to the front. Pure geometry and state live here; the
// stack component draws them.

import type { BrowserSessionState } from "@zeros/protocol/browser-tools";

export type BrowserDeckCorner =
  | "bottom-right"
  | "bottom-left"
  | "top-right"
  | "top-left";

export const BROWSER_DECK_TUCK_PX = 10;
export const BROWSER_DECK_SPREAD_PX = 40;
/** Cards drawn at once; a count names the rest. */
export const BROWSER_DECK_VISIBLE_CARDS = 3;
/** A finished agent's card stays this long with Open, then leaves. */
export const BROWSER_DECK_DONE_LINGER_MS = 4_000;
/** Height of a card's title bar and of an agent card's status bar. */
export const BROWSER_DECK_BAR_PX = 28;

/** Front card first, then the rest newest first. `keys` is oldest first. */
export function browserDeckOrder(
  keys: readonly string[],
  front: string | null,
): string[] {
  const rest = [...keys].reverse();
  if (!front || !keys.includes(front)) return rest;
  return [front, ...rest.filter((key) => key !== front)];
}

/** How far each card sits from the front card, along the deck's open side. */
export function browserDeckOffsets(
  count: number,
  expanded: boolean,
): { offset: number; visible: boolean }[] {
  const step = expanded ? BROWSER_DECK_SPREAD_PX : BROWSER_DECK_TUCK_PX;
  return Array.from({ length: Math.max(0, count) }, (_, index) => ({
    offset: index * step,
    visible: index < BROWSER_DECK_VISIBLE_CARDS,
  }));
}

export function browserDeckOverflow(count: number): number {
  return Math.max(0, count - BROWSER_DECK_VISIBLE_CARDS);
}

/** The corner a drag ends nearest to, within the deck's area. */
export function nearestBrowserDeckCorner(
  point: { x: number; y: number },
  area: { left: number; top: number; width: number; height: number },
): BrowserDeckCorner {
  const right = point.x - area.left >= area.width / 2;
  const bottom = point.y - area.top >= area.height / 2;
  return `${bottom ? "bottom" : "top"}-${right ? "right" : "left"}`;
}

export function browserDeckCornerSides(corner: BrowserDeckCorner): {
  bottom: boolean;
  right: boolean;
} {
  return {
    bottom: corner.startsWith("bottom"),
    right: corner.endsWith("right"),
  };
}

export type BrowserDeckAgentState =
  | "working"
  | "thinking"
  | "waiting"
  | "paused"
  | "done";

export const BROWSER_DECK_AGENT_STATE_LABEL: Record<
  BrowserDeckAgentState,
  string
> = {
  working: "Working",
  thinking: "Working",
  waiting: "Needs approval",
  paused: "Paused",
  done: "Done",
};

/** What an agent card says about its page, or null once it has no place in
 * the deck. */
export function browserDeckAgentState(
  activity: Pick<BrowserSessionState, "status" | "actor" | "paused">,
  done: boolean,
): BrowserDeckAgentState | null {
  if (activity.status === "closed") return null;
  if (activity.paused) return "paused";
  if (activity.actor === "agent") {
    if (activity.status === "awaiting-confirmation") return "waiting";
    return activity.status === "working" ? "working" : "thinking";
  }
  return done ? "done" : null;
}

/** Which agents' pages finished while in the deck, and until when each
 * lingers. A page the agent picks up again leaves the list; so does one whose
 * linger ran out or whose session closed. */
export function nextBrowserDeckDone(input: {
  previousAgentSessions: ReadonlySet<string>;
  activities: readonly Pick<
    BrowserSessionState,
    "browserSessionId" | "status" | "actor" | "paused"
  >[];
  done: ReadonlyMap<string, number>;
  now: number;
}): Map<string, number> {
  const next = new Map<string, number>();
  for (const activity of input.activities) {
    const id = activity.browserSessionId;
    if (activity.status === "closed") continue;
    if (activity.actor === "agent" || activity.paused) continue;
    const until =
      input.done.get(id) ??
      (input.previousAgentSessions.has(id)
        ? input.now + BROWSER_DECK_DONE_LINGER_MS
        : undefined);
    if (until !== undefined && until > input.now) next.set(id, until);
  }
  return next;
}

/** An agent's page joins the deck while the agent has it and its tab is not
 * on screen (N14), and leaves when the person hides that card. */
export function browserDeckAgentJoins(input: {
  state: BrowserDeckAgentState | null;
  tabVisible: boolean;
  hidden: boolean;
}): boolean {
  return input.state !== null && !input.tabVisible && !input.hidden;
}

/** A free-corner resize of an agent card scales its automatic size. */
export const BROWSER_DECK_AGENT_SCALE_RANGE = { min: 0.6, max: 2 } as const;

export function browserDeckAgentScale(
  start: { scale: number; width: number; height: number },
  growX: number,
  growY: number,
  max: { width: number; height: number },
): number {
  const grow = Math.max(
    (start.width + growX) / start.width,
    (start.height + growY) / start.height,
  );
  const limit = Math.min(
    BROWSER_DECK_AGENT_SCALE_RANGE.max,
    (start.scale * max.width) / start.width,
    (start.scale * max.height) / start.height,
  );
  return Math.max(
    BROWSER_DECK_AGENT_SCALE_RANGE.min,
    Math.min(limit, start.scale * grow),
  );
}
