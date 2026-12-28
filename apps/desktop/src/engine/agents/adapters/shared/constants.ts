// ──────────────────────────────────────────────────────────
// Shared constants for the agent adapter subsystem.
// ──────────────────────────────────────────────────────────
//
// Constants that ride across multiple adapters live here so a future
// change ("make the permission timeout 5 minutes") hits one place
// instead of three. Each adapter still gets to override locally if
// it has a genuine reason (e.g. a CLI that needs a longer waiver),
// but the default sits here as the source of truth.
// ──────────────────────────────────────────────────────────

/** Questions keep their countdown. Approval deadlines apply only on other
 * computers. Local approvals wait for an answer or their turn to end. */
export const PERMISSION_RESPONSE_TIMEOUT_MS = 30 * 60_000;

/** A click or a key moves on through the modes, so Full Access is also passed on the way to another one. What waits is let
 *  through once it has stood this long, by Claude's adapter and by a computer for the chats of its people. */
export const FULL_ACCESS_STAYS_MS = 2_000;

/** Where an error's message goes on with what the agent's process printed on stderr. */
export const STDERR_TAIL = "\nstderr tail:\n";
