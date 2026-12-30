type Deleted = (chatId: string, folder: string) => boolean;
const listeners = new Set<(deleted: Deleted) => void>();

/** Hears which chats are gone for good, for what is kept about them outside the workspace store. */
export function onChatsDeleted(listener: (deleted: Deleted) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function noteChatsDeleted(deleted: Deleted): void {
  for (const listener of listeners) listener(deleted);
}
