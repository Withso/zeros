import type { ChatAwaitingKind } from "./sessions-store";

/** What a chat waits for from the person: in its row in the sidebar, and at every link to it. */
export const AWAITING_WORDS: Readonly<Record<Exclude<ChatAwaitingKind, null>, string>> = { input: "Needs input", approval: "Needs approval", plan: "Plan ready" };
