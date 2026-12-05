/** The prompt Retry sends after a turn that already produced work. A
 *  provider that can continue its own saved turn (Cursor's resumeTurn)
 *  recognises it and continues instead of resending. */
export const TURN_CONTINUATION_PREAMBLE =
  "Continue the interrupted request below. Check the current state and preserve completed work; do not repeat completed actions.\n\nOriginal request:\n";

/** True when the preamble opens the text or one of its blocks (Zeros may
 *  put context blocks ahead of the user's text). */
export function isTurnContinuation(text: string): boolean {
  return text.startsWith(TURN_CONTINUATION_PREAMBLE) || text.includes(`\n${TURN_CONTINUATION_PREAMBLE}`);
}
