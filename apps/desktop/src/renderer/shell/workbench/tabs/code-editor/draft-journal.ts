import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import { CONTROL_PLANE_URL } from "@/renderer/features/team/control-plane";
import { getTeamStoreState } from "@/renderer/features/team/team-store";

/** Unsaved editor text kept outside the renderer's memory, so closing a tab or
 * the window, quitting, updating or archiving never discards it. `base` is the
 * file content the draft was edited from: a reopened file restores the draft
 * only while the file still holds that content. */
export interface EditorDraft {
  key: string;
  base: string;
  draft: string;
  updatedAt: number;
}

export interface EditorDraftJournal {
  read(key: string): Promise<EditorDraft | undefined>;
  write(draft: EditorDraft): Promise<void>;
  remove(key: string, matches?: (draft: EditorDraft) => boolean): Promise<void>;
}

const RETAIN_MS = 30 * 24 * 60 * 60_000;
const MAX_ENTRIES = 100;
const MAX_TOTAL_CHARS = 32 * 1024 * 1024;

/** Cloud drafts belong to the signed-in account that edited them, so another
 * account on this Mac never restores them. Without that identity nothing is
 * kept. Local files are already this Mac's own. */
export function editorDraftKey(cwd: string, path: string): string | null {
  if (!cwd || !path) return null;
  if (!isCloudWorkspace(cwd)) return JSON.stringify(["local", cwd, path]);
  const accountId = getTeamStoreState().me?.user.id;
  return CONTROL_PLANE_URL && accountId
    ? JSON.stringify(["cloud", CONTROL_PLANE_URL, accountId, cwd, path])
    : null;
}

function prune(rows: EditorDraft[], now: number): string[] {
  const doomed = new Set(rows.filter(row => now - row.updatedAt > RETAIN_MS).map(row => row.key));
  let chars = 0;
  let kept = 0;
  for (const row of [...rows].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (doomed.has(row.key)) continue;
    chars += row.base.length + row.draft.length;
    kept += 1;
    if (kept > MAX_ENTRIES || chars > MAX_TOTAL_CHARS) doomed.add(row.key);
  }
  return [...doomed];
}

export function createIndexedDbDraftJournal(factory: IDBFactory): EditorDraftJournal {
  let database: Promise<IDBDatabase> | null = null;
  const open = () => database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("zeros:editor-drafts:v1", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("drafts", { keyPath: "key" }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = null; reject(request.error ?? new Error("Editor drafts are unavailable")); };
  });
  const run = async <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore, done: (value: T) => void) => void) => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(["drafts"], mode);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Editor draft transaction failed"));
      body(tx.objectStore("drafts"), result => { value = result; });
    });
  };
  return {
    read: key => run<EditorDraft | undefined>("readonly", (store, done) => {
      const request = store.get(key);
      request.onsuccess = () => done(request.result as EditorDraft | undefined);
    }),
    write: draft => run<void>("readwrite", (store, done) => {
      // A refresh can flush two tabs in mount order instead of edit order.
      const request = store.get(draft.key);
      request.onsuccess = () => {
        if (request.result?.updatedAt > draft.updatedAt) return done(undefined);
        store.put(draft);
        const all = store.getAll();
        all.onsuccess = () => {
          for (const key of prune(all.result as EditorDraft[], draft.updatedAt)) if (key !== draft.key) store.delete(key);
          done(undefined);
        };
      };
    }),
    remove: (key, matches) => run<void>("readwrite", (store, done) => {
      // A second tab can write the same key. Compare and delete in one transaction.
      const request = store.get(key);
      request.onsuccess = () => {
        if (request.result && (!matches || matches(request.result))) store.delete(key);
        done(undefined);
      };
    }),
  };
}

export function createMemoryDraftJournal(): EditorDraftJournal {
  const rows = new Map<string, EditorDraft>();
  return {
    read: async key => { const row = rows.get(key); return row && { ...row }; },
    write: async draft => {
      const current = rows.get(draft.key);
      if (current && current.updatedAt > draft.updatedAt) return;
      rows.set(draft.key, { ...draft });
      for (const key of prune([...rows.values()], draft.updatedAt)) if (key !== draft.key) rows.delete(key);
    },
    remove: async (key, matches) => {
      const row = rows.get(key);
      if (row && (!matches || matches(row))) rows.delete(key);
    },
  };
}

let journal: EditorDraftJournal | null = null;
export function editorDraftJournal(): EditorDraftJournal {
  return journal ??= typeof indexedDB === "undefined"
    ? createMemoryDraftJournal()
    : createIndexedDbDraftJournal(indexedDB);
}

/** Tests replace the process journal; production never calls this. */
export function setEditorDraftJournalForTests(next: EditorDraftJournal | null): void {
  journal = next;
}

// Stamp the edit, not its delayed journal flush. Input and confirmation can
// share a millisecond, so order them within this renderer too.
let lastStamp = 0;
export function editorDraftStamp(): number {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}

type DiscardListener = (cwd: string, path: string, confirmed: number) => boolean;
const discardListeners = new Set<DiscardListener>();

export function onEditorDraftDiscard(listener: DiscardListener): () => void {
  discardListeners.add(listener);
  return () => { discardListeners.delete(listener); };
}

/** Return false if a newer edit still needs its tab, even if the watcher
 * already delivered the restored file while Discard was pending. */
export function forgetEditorDraft(cwd: string, path: string, confirmed: number): boolean {
  let retired = true;
  for (const discard of discardListeners) {
    if (!discard(cwd, path, confirmed)) retired = false;
  }
  const key = editorDraftKey(cwd, path);
  if (key) void editorDraftJournal().remove(key, entry => entry.updatedAt <= confirmed).catch(() => {});
  return retired;
}
