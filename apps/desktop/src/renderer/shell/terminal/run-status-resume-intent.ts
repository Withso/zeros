type ResumeListener = (intentId: string) => void;

const listenersByFolder = new Map<string, Set<ResumeListener>>();
let nextIntentId = 0;

export function createRunStatusResumeIntentId(): string {
  nextIntentId += 1;
  return `native-resume-${nextIntentId}`;
}

export function publishRunStatusResumeIntent(
  folderKey: string,
  intentId: string,
): void {
  for (const listener of listenersByFolder.get(folderKey) ?? []) {
    listener(intentId);
  }
}

export function subscribeRunStatusResumeIntent(
  folderKey: string,
  listener: ResumeListener,
): () => void {
  const listeners = listenersByFolder.get(folderKey) ?? new Set<ResumeListener>();
  listeners.add(listener);
  listenersByFolder.set(folderKey, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByFolder.delete(folderKey);
  };
}
