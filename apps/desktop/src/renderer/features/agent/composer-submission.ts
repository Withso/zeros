/** An attachment transfer can outlive further typing. Only clear the document
 * that was submitted; a newer draft remains owned by the composer. */
export function isSubmittedComposerDocument(
  submitted: object,
  current: object | undefined,
): boolean {
  return (
    current !== undefined &&
    JSON.stringify(submitted) === JSON.stringify(current)
  );
}

/** Whether a send retires the chat's saved draft: when nothing stays in the
 * composer its document went out from, or when another surface sent text for
 * it. A message sent beside the composer (a transcript reply) keeps the draft. */
export function sendClearsChatDraft(input: {
  override: boolean;
  keepDraft: boolean;
  emptied: boolean;
}): boolean {
  return input.emptied || (input.override && !input.keepDraft);
}
