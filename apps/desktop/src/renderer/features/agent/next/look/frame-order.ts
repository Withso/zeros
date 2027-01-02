import type { RoundProps } from "./round";

/** What may stand in the frame, the first one first. */
export const FRAME_RANKS = ["permission", "question", "plan", "wrong", "editing", "information", "waiting"] as const;

/** One thing that wants to be seen above the box. */
export interface FramePiece {
  /** The same as long as it is the same thing: the id of a permission, not "permission". */
  id: string;
  /** Its place in line. "beside": a list of what goes on beside the chat. It stands above the small buttons, starts closed and keeps its button. */
  rank: (typeof FRAME_RANKS)[number] | "beside";
  /** What it is as a small round button, while something else is open or somebody folded it. */
  button: RoundProps;
  /** It always comes as its small button, such as a question nobody has to answer. */
  comesSmall?: boolean;
}

export interface FrameState {
  pieces: readonly FramePiece[];
  /** Made small: by hand, or because it came while somebody wrote or the list was open. */
  folded: ReadonlySet<string>;
  /** Opened by hand. */
  picked: string | null;
  /** What needs somebody and was seen open. It stays until it is gone or folded. */
  held: Pick<FramePiece, "id" | "rank"> | null;
}
export const EMPTY_FRAME: FrameState = { pieces: [], folded: new Set(), picked: null, held: null };

export type FrameChange =
  /** It is there, or it changed. writes: somebody writes in the box right now. */
  | { put: FramePiece; writes?: boolean }
  /** What is open now can be seen. Until then the rank decides among all that came. */
  | { seen: true }
  | { take: string }
  | { fold: string }
  | { open: string };

const same = (a: FramePiece, b: FramePiece) =>
  a.rank === b.rank && a.comesSmall === b.comesSmall && [...new Set([...Object.keys(a.button), ...Object.keys(b.button)])].every((key) => a.button[key as never] === b.button[key as never]);
const without = (ids: ReadonlySet<string>, id: string) => (ids.has(id) ? new Set([...ids].filter((each) => each !== id)) : ids);

/** Gives back the same state when nothing changed. */
export function changeFrame(now: FrameState, change: FrameChange): FrameState {
  let { pieces, folded, picked } = now;
  const listIsOpen = pieces.find((each) => each.id === picked)?.rank === "beside";
  if ("seen" in change) {
    const { open } = arrange(now);
    // The list only covers what needs somebody: that comes back after it.
    const held = open?.rank === "beside" ? now.held : open?.button.needsYou ? { id: open.id, rank: open.rank } : null;
    return held?.id === now.held?.id && held?.rank === now.held?.rank ? now : { ...now, held };
  } else if ("put" in change) {
    const { put: piece, writes } = change, before = pieces.find((each) => each.id === piece.id);
    if (before && same(before, piece)) return now;
    pieces = before ? pieces.map((each) => (each === before ? piece : each)) : [...pieces, piece];
    const needs = piece.button.needsYou && !before?.button.needsYou;
    // Nothing opens by itself behind the list, and no key meant for the box may answer what came.
    const small = piece.rank !== "beside" && ((!before && (piece.comesSmall || listIsOpen)) || (needs && (writes || listIsOpen)));
    if (small) folded = new Set(folded).add(piece.id);
    // What somebody opened gives way to what needs them, unless it needs them too.
    else if (needs && pieces.find((each) => each.id === picked)?.button.needsYou !== true) picked = null;
  } else if ("take" in change) {
    if (!pieces.some((each) => each.id === change.take)) return now;
    pieces = pieces.filter((each) => each.id !== change.take);
    folded = without(folded, change.take);
    // What would come back after the list is gone, so nothing else that needs somebody opens in its place.
    if (listIsOpen && arrange({ ...now, picked: null }).open?.id === change.take)
      folded = new Set([...folded, ...pieces.filter((each) => each.button.needsYou).map((each) => each.id)]);
    if (picked === change.take) picked = null;
  } else if ("fold" in change) {
    if (picked === change.fold) picked = null;
    if (pieces.find((each) => each.id === change.fold)?.rank !== "beside") folded = new Set(folded).add(change.fold);
  } else {
    picked = change.open;
    folded = without(folded, change.open);
  }
  return { pieces, folded, picked, held: now.held };
}

const place = (piece: FramePiece) =>
  piece.button.needsYou ? -2 : piece.rank === "beside" ? -1 : FRAME_RANKS.indexOf(piece.rank);

/** So many small buttons stand in the row. */
export const MOST_BUTTONS = 3;

/**
 * Only one thing is open at a time. What somebody opened comes first. Then what
 * already waits for their answer, and after that answer the next of its kind.
 * Then the first in line that nobody folded. A list beside the chat opens only
 * when asked. All others are a small button, the ones that need somebody first, and the last
 * in line has none when there are more than three. An open list keeps its own.
 * canFold: what is open finds room as a button. Otherwise it stays open, and
 * whoever opens one of the others finds it there.
 */
export function arrange({ pieces, folded, picked, held }: FrameState): { open: FramePiece | null; buttons: FramePiece[]; canFold: boolean } {
  const turn = (piece: FramePiece) => (piece.id === held?.id ? -2 : piece.rank === held?.rank && piece.button.needsYou ? -1 : FRAME_RANKS.indexOf(piece.rank as never));
  const line = pieces.filter((piece) => piece.rank !== "beside" && !folded.has(piece.id)).sort((a, b) => turn(a) - turn(b));
  const open = pieces.find((piece) => piece.id === picked) ?? line[0] ?? null;
  const others = pieces.filter((piece) => piece !== open).sort((a, b) => place(a) - place(b));
  if (open?.rank !== "beside") return { open, buttons: others.slice(0, MOST_BUTTONS), canFold: others.length < MOST_BUTTONS };
  return { open, buttons: [...others.slice(0, MOST_BUTTONS - 1), open].sort((a, b) => place(a) - place(b)), canFold: true };
}
