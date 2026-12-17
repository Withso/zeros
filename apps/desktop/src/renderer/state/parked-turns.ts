// Messages sent before a new chat can run them (its workspace is still being
// set up, or its session is still starting) wait as rows in the queue card.
// Each Send is its own row; they send in order, each exactly once.

import type { ComposerDraft, ParkedTurn } from "./store";

/** The most rows one chat can hold while it waits. */
export const MAX_PARKED_TURNS = 20;

export function newParkedTurnId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `parked-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The draft a row holds, without its row identity. */
export function parkedTurnDraft({ id: _id, ...draft }: ParkedTurn): ComposerDraft {
  return draft;
}
