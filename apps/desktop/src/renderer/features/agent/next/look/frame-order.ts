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

const place = (piece: FramePiece) =>
  piece.button.needsYou ? -2 : piece.rank === "beside" ? -1 : FRAME_RANKS.indexOf(piece.rank);

/**
 * Only one thing is open at a time. What somebody opened comes first, then the
 * first in line that nobody folded. A list beside the chat opens only when
 * asked. All others are a small button, the ones that need somebody first.
 */
export function arrange(pieces: readonly FramePiece[], folded: ReadonlySet<string>, picked: string | null): { open: FramePiece | null; buttons: FramePiece[] } {
  const line = pieces.filter((piece) => piece.rank !== "beside" && !folded.has(piece.id))
    .sort((a, b) => FRAME_RANKS.indexOf(a.rank as never) - FRAME_RANKS.indexOf(b.rank as never));
  const open = pieces.find((piece) => piece.id === picked) ?? line[0] ?? null;
  const buttons = pieces.filter((piece) => piece !== open || piece.rank === "beside").sort((a, b) => place(a) - place(b));
  return { open, buttons };
}
