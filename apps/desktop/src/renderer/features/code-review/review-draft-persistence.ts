import { CODE_REVIEW_BODY_LIMIT } from "@zeros/protocol/code-review";
import { registerPrWorkspaceCacheForget } from "@/renderer/shell/pr/pr-cache-forget";

/** Unsent review comment text, per review owner and draft key, kept on this
 *  device so a restart or reload does not lose it. Device-local only: the
 *  same for Local and cloud workspaces. */
export interface ReviewDraftPersistence {
  get(draftKey: string): string;
  set(draftKey: string, body: string): void;
}

interface Entry {
  body: string;
  at: number;
}

const STORAGE_KEY = "zeros:review-drafts:v1";
const MAX_ENTRIES = 100;
const DEBOUNCE_MS = 500;

let entries: Map<string, Entry> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function entryKey(owner: string, draftKey: string): string {
  return JSON.stringify([owner, draftKey]);
}

function load(): Map<string, Entry> {
  if (entries) return entries;
  entries = new Map();
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(STORAGE_KEY) ?? "null",
    );
    const stored = (parsed as { entries?: unknown } | null)?.entries;
    if (stored && typeof stored === "object") {
      for (const [key, value] of Object.entries(stored)) {
        const { body, at } = (value ?? {}) as Partial<Entry>;
        if (typeof body === "string" && body && typeof at === "number")
          entries.set(key, { body: body.slice(0, CODE_REVIEW_BODY_LIMIT), at });
      }
    }
  } catch {
    // Unreadable storage starts empty.
  }
  bound(entries);
  return entries;
}

function bound(map: Map<string, Entry>): void {
  if (map.size <= MAX_ENTRIES) return;
  const oldest = [...map].sort(([, a], [, b]) => a.at - b.at);
  for (const [key] of oldest.slice(0, map.size - MAX_ENTRIES)) map.delete(key);
}

function writeNow(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  if (!entries) return;
  try {
    if (entries.size)
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ entries: Object.fromEntries(entries) }),
      );
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Quota or disabled storage: the draft stays in memory for this session.
  }
}

function schedule(): void {
  if (timer === null) timer = setTimeout(writeNow, DEBOUNCE_MS);
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", writeNow);
  window.addEventListener("pagehide", writeNow);
}

export function reviewDraftPersistence(owner: string): ReviewDraftPersistence {
  return {
    get: (draftKey) => load().get(entryKey(owner, draftKey))?.body ?? "",
    set: (draftKey, body) => {
      const map = load();
      const key = entryKey(owner, draftKey);
      if (body) {
        map.delete(key);
        map.set(key, { body: body.slice(0, CODE_REVIEW_BODY_LIMIT), at: Date.now() });
        bound(map);
      } else if (!map.delete(key)) return;
      schedule();
    },
  };
}

/** Owners are `[workspaceId or cwd, scope]`; a deleted workspace's drafts can
 *  never be opened again. */
export function forgetReviewDrafts(workspaceId: string): void {
  const map = load();
  let changed = false;
  for (const key of [...map.keys()]) {
    try {
      const [owner] = JSON.parse(key) as [string];
      const [target] = JSON.parse(owner) as [unknown];
      if (target !== workspaceId) continue;
    } catch {
      continue;
    }
    map.delete(key);
    changed = true;
  }
  if (changed) writeNow();
}
registerPrWorkspaceCacheForget(forgetReviewDrafts);

/** Test seam: drop the in-memory mirror so the next read comes from storage. */
export function resetReviewDraftPersistenceForTests(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  entries = null;
}

export function flushReviewDraftPersistence(): void {
  writeNow();
}
