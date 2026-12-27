// Keep the pointer separate. Older versions can rewrite either draft format
// without changing the other one, and no prompt or attachment is copied here.
const STORAGE_KEY = "zeros:create-draft-notes:v1";
const MAX_OWNERS = 128;
export class CreateDraftNotes {
  private readonly notes = new Map<string, { key: string }>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage?: Pick<Storage, "getItem" | "setItem">) {
    try {
      const rows: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? "[]");
      if (Array.isArray(rows)) for (const row of rows.slice(-MAX_OWNERS)) {
        if (Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "string") this.notes.set(row[0], { key: row[1] });
      }
    } catch { /* Unavailable storage leaves ordinary Create routing intact. */ }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get(owner: string) { return this.notes.get(owner)?.key; }
  set(owner: string, key: string | undefined) {
    const previous = this.get(owner);
    // Each edit invalidates an outstanding create, but only a change of
    // destination needs a disk write or a sidebar update.
    if (key) this.notes.set(owner, { key });
    else this.notes.delete(owner);
    if (key === previous) return;
    if (this.notes.size > MAX_OWNERS) this.notes.delete(this.notes.keys().next().value!);
    try { this.storage?.setItem(STORAGE_KEY, JSON.stringify([...this.notes].map(([owner, note]) => [owner, note.key]))); } catch { /* Still available in this window. */ }
    for (const listener of this.listeners) listener();
  }
  /** A slow confirmation doesn't supersede a more recent edit. */
  onCreated(owner: string, destination: string | null) {
    const note = this.notes.get(owner);
    return () => {
      if (note && note === this.notes.get(owner) && note.key !== destination) this.set(owner, undefined);
    };
  }
  move(from: string, to?: string) {
    for (const [owner, { key }] of [...this.notes]) if (key === from) this.set(owner, to);
  }
}

function storage() {
  try { return globalThis.localStorage; } catch { return undefined; }
}
export const createDraftNotes = new CreateDraftNotes(storage());

const workListeners = new Set<(folder: string) => void>();
export function onWorkspaceWork(listener: (folder: string) => void) {
  workListeners.add(listener);
  return () => { workListeners.delete(listener); };
}
export function workspaceWork(folder: string) {
  for (const listener of workListeners) listener(folder);
}
