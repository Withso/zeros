export type ComposerSubmitPrimary = "send" | "queue" | "stop" | "save";

export function composerSubmitState(input: {
  streaming: boolean;
  hasDraft: boolean;
  editingQueuedMessage: boolean;
}): { primary: ComposerSubmitPrimary; separateStop: boolean } {
  if (input.streaming && input.hasDraft && !input.editingQueuedMessage) {
    return { primary: "queue", separateStop: true };
  }
  if (input.streaming) return { primary: "stop", separateStop: false };
  if (input.editingQueuedMessage) return { primary: "save", separateStop: false };
  return { primary: "send", separateStop: false };
}
