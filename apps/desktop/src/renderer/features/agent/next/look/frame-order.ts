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
}

export interface FrameState {
  pieces: readonly FramePiece[];
  /** Made small: by hand, or because it came while somebody wrote. */
  folded: ReadonlySet<string>;
  /** Opened by hand. */
  picked: string | null;
  /** What needs somebody and is open. It stays until it is gone or folded. */
  held: Pick<FramePiece, "id" | "rank"> | null;
}
export const EMPTY_FRAME: FrameState = { pieces: [], folded: new Set(), picked: null, held: null };

export type FrameChange =
  /** It is there, or it changed. writes: somebody writes in the box right now. */
  | { put: FramePiece; writes?: boolean }
  | { take: string }
  | { fold: string }
  | { open: string };

const same = (a: FramePiece, b: FramePiece) =>
  a.rank === b.rank && [...new Set([...Object.keys(a.button), ...Object.keys(b.button)])].every((key) => a.button[key as never] === b.button[key as never]);
const without = (ids: ReadonlySet<string>, id: string) => (ids.has(id) ? new Set([...ids].filter((each) => each !== id)) : ids);

/** Gives back the same state when nothing changed. */
export function changeFrame(now: FrameState, change: FrameChange): FrameState {
  let { pieces, folded, picked } = now;
  if ("put" in change) {
    const { put: piece, writes } = change, before = pieces.find((each) => each.id === piece.id);
    if (before && same(before, piece)) return now;
    pieces = before ? pieces.map((each) => (each === before ? piece : each)) : [...pieces, piece];
    if (piece.button.needsYou && !before?.button.needsYou) {
      // No key meant for the box may answer it.
      if (writes) folded = new Set(folded).add(piece.id);
      const hand = pieces.find((each) => each.id === picked);
      // What somebody opened gives way, unless it needs them too or is the list.
      if (!writes && hand && hand !== piece && hand.rank !== "beside" && !hand.button.needsYou) picked = null;
    }
  } else if ("take" in change) {
    if (!pieces.some((each) => each.id === change.take)) return now;
    pieces = pieces.filter((each) => each.id !== change.take);
    folded = without(folded, change.take);
    if (picked === change.take) picked = null;
  } else if ("fold" in change) {
    if (picked === change.fold) picked = null;
    if (pieces.find((each) => each.id === change.fold)?.rank !== "beside") folded = new Set(folded).add(change.fold);
  } else {
    picked = change.open;
    folded = without(folded, change.open);
  }
  const next = { pieces, folded, picked, held: now.held }, { open } = arrange(next);
  // The list only covers what needs somebody: that comes back after it.
  return { ...next, held: open?.rank === "beside" ? now.held : open?.button.needsYou ? { id: open.id, rank: open.rank } : null };
}

const place = (piece: FramePiece) =>
  piece.button.needsYou ? -2 : piece.rank === "beside" ? -1 : FRAME_RANKS.indexOf(piece.rank);

/**
 * Only one thing is open at a time. What somebody opened comes first. Then what
 * already waits for their answer, and after that answer the next of its kind.
 * Then the first in line that nobody folded. A list beside the chat opens only
 * when asked. All others are a small button, the ones that need somebody first.
 */
export function arrange({ pieces, folded, picked, held }: FrameState): { open: FramePiece | null; buttons: FramePiece[] } {
  const turn = (piece: FramePiece) => (piece.id === held?.id ? -2 : piece.rank === held?.rank && piece.button.needsYou ? -1 : FRAME_RANKS.indexOf(piece.rank as never));
  const line = pieces.filter((piece) => piece.rank !== "beside" && !folded.has(piece.id)).sort((a, b) => turn(a) - turn(b));
  const open = pieces.find((piece) => piece.id === picked) ?? line[0] ?? null;
  const buttons = pieces.filter((piece) => piece !== open || piece.rank === "beside").sort((a, b) => place(a) - place(b));
  return { open, buttons };
}
