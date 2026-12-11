import {
  isOlderPersonalPreferencesRevision,
  PERSONAL_PREFERENCE_LEGACY_STORAGE,
  PERSONAL_PREFERENCE_STORAGE,
  personalPreferencesRevisionSchema,
  personalPreferencesSchema,
  readPersonalPreferences,
  type PersonalPreferenceKey,
  type PersonalPreferencesRevision,
} from "@zeros/protocol/personal-preferences";

const keyByStorage = new Map(
  Object.entries(PERSONAL_PREFERENCE_STORAGE).map(([key, storage]) => [
    storage,
    key as PersonalPreferenceKey,
  ]),
);
const listeners = new Map<string, Set<() => void>>();
const pendingListeners = new Set<() => void>();
const acceptedListeners = new Set<() => void>();
const cache = new Map<string, string | null>();
const volatileKeys = new Set<string>();
/** Unsent edits, shared by every window: each window adds its own and removes
 *  only what it sent and saw saved, so no window erases another's. */
const OUTBOX = "zeros-personal-preferences-pending";
/** The newest store answer any window has applied to the shared caches. */
const REVISION = "zeros-personal-preferences-revision";
/** A burst of edits (a slider drag) is saved once, this long after the last. */
export const PREFERENCE_COALESCE_MS = 400;
interface PendingEntry {
  value: unknown;
  /** The cache string the edit wrote; this window reads it until the edit is saved. */
  raw: string | null;
  version: number;
  /** Taken from the outbox at load, maybe another window's: sent only while the outbox still holds it. */
  adopted?: boolean;
  /** Part of a burst that is not saved until it settles. */
  held?: boolean;
}
const pending = new Map<PersonalPreferenceKey, PendingEntry>();
let version = 0;
let heldTimer: ReturnType<typeof setTimeout> | undefined;

function readOutbox(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(OUTBOX) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

for (const [key, value] of Object.entries(readOutbox())) {
  if (!Object.hasOwn(PERSONAL_PREFERENCE_STORAGE, key)) continue;
  if (
    value === null ||
    personalPreferencesSchema.safeParse({ [key]: value }).success
  )
    pending.set(key as PersonalPreferenceKey, {
      value,
      raw: value === null ? null : JSON.stringify(value),
      version: ++version,
      adopted: true,
    });
}

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Record this window's edit in the shared outbox, leaving other keys alone. */
function outboxPut(key: PersonalPreferenceKey, value: unknown): void {
  try {
    localStorage.setItem(OUTBOX, JSON.stringify({ ...readOutbox(), [key]: value }));
  } catch {
    /* memory copy remains */
  }
}

/** Drop the edits this window saw saved, unless another window has since queued a different value. */
function outboxSaved(saved: ReadonlyMap<PersonalPreferenceKey, PendingEntry>): void {
  try {
    const outbox = readOutbox();
    let changed = false;
    for (const [key, entry] of saved) {
      if (pending.has(key) || !Object.hasOwn(outbox, key)) continue;
      if (!sameValue(outbox[key], entry.value)) continue;
      delete outbox[key];
      changed = true;
    }
    if (changed) localStorage.setItem(OUTBOX, JSON.stringify(outbox));
  } catch {
    /* the next acknowledgement retries */
  }
}

function readStoredCache(storage: string): string | null {
  if (volatileKeys.has(storage)) return cache.get(storage) ?? null;
  try {
    return localStorage.getItem(storage);
  } catch {
    return cache.get(storage) ?? null;
  }
}

function readAppliedRevision(): PersonalPreferencesRevision | null {
  try {
    const parsed = personalPreferencesRevisionSchema.safeParse(
      JSON.parse(localStorage.getItem(REVISION) ?? "null"),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function notifyPending(): void {
  for (const listener of pendingListeners) listener();
}

/** Release a burst of edits to be saved now (a drag ended, or the window is going away). */
export function flushPreferenceWrites(): void {
  if (heldTimer) clearTimeout(heldTimer);
  heldTimer = undefined;
  let released = false;
  for (const entry of pending.values())
    if (entry.held) {
      entry.held = false;
      released = true;
    }
  if (released) notifyPending();
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  // Held edits are already in the outbox; this only saves them before the window loses its chance.
  for (const type of ["blur", "pagehide", "beforeunload"])
    window.addEventListener(type, flushPreferenceWrites);
}

/** The cached value, or this window's own edit while it is unsaved, so an
 *  answer another window wrote to the shared cache cannot show over it. An
 *  edit found in the outbox at load may be another window's: the cache shows it. */
export function readPreferenceCache(storage: string): string | null {
  const key = keyByStorage.get(storage);
  const own = key ? pending.get(key) : undefined;
  if (own && !own.adopted) return own.raw;
  return readStoredCache(storage);
}
/** `coalesce` holds the save until edits stop for PREFERENCE_COALESCE_MS (or
 *  flushPreferenceWrites runs); the edit is cached and kept in the outbox at once. */
export function writePreferenceCache(
  storage: string,
  raw: string | null,
  options: { coalesce?: boolean } = {},
): boolean {
  const key = keyByStorage.get(storage);
  if (key) {
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (
      value === null ||
      personalPreferencesSchema.safeParse({ [key]: value }).success
    ) {
      cache.set(storage, raw);
      pending.set(key, { value, raw, version: ++version, ...(options.coalesce ? { held: true } : {}) });
      outboxPut(key, value);
      if (options.coalesce) {
        if (heldTimer) clearTimeout(heldTimer);
        heldTimer = setTimeout(flushPreferenceWrites, PREFERENCE_COALESCE_MS);
      } else notifyPending();
    }
  }
  try {
    if (raw === null) localStorage.removeItem(storage);
    else localStorage.setItem(storage, raw);
    volatileKeys.delete(storage);
    return true;
  } catch {
    if (key) volatileKeys.add(storage);
    return false;
  }
}
export function subscribePreferenceCache(
  storage: string,
  listener: () => void,
): () => void {
  let set = listeners.get(storage);
  if (!set) {
    set = new Set();
    listeners.set(storage, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}
export function onPendingPreferences(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}
/** Every unsaved edit, held ones included. */
export function pendingPreferences() {
  return new Map(pending);
}
/** The edits to save now: not held, and an adopted edit only while the outbox
 *  still holds it (else its window saved it, or queued a newer one). */
export function preferencesToSend() {
  const outbox = readOutbox();
  for (const [key, entry] of pending)
    if (entry.adopted && (!Object.hasOwn(outbox, key) || !sameValue(outbox[key], entry.value)))
      pending.delete(key);
  return new Map([...pending].filter(([, entry]) => !entry.held));
}
export function legacyPersonalPreferences(): Record<string, unknown> {
  const legacy: Record<string, unknown> = {};
  for (const [key, storage] of Object.entries(PERSONAL_PREFERENCE_STORAGE)) {
    try {
      const source =
        PERSONAL_PREFERENCE_LEGACY_STORAGE[key as PersonalPreferenceKey];
      const raw =
        readPreferenceCache(storage) ??
        (source ? readPreferenceCache(source) : null);
      const value: unknown = JSON.parse(raw ?? "null");
      // Parsed, so a source holding more than the preference (the theme's paint cache) sends only the preference.
      const parsed =
        value === null
          ? null
          : personalPreferencesSchema.shape[
              key as PersonalPreferenceKey
            ].safeParse(value);
      if (parsed?.success && parsed.data !== undefined)
        legacy[key] = parsed.data;
    } catch {
      /* invalid legacy values are retained in their cache */
    }
  }
  return legacy;
}
function notifyCache(storage: string): void {
  for (const listener of listeners.get(storage) ?? []) listener();
}
/** Take a store answer: `sent` is what this window sent with it. An answer
 *  older than one any window applied (`revision`) acknowledges `sent` but
 *  leaves the caches alone; an answer without one (an older engine) is applied. */
export function acceptPersonalPreferences(
  doc: unknown,
  sent: ReturnType<typeof pendingPreferences>,
  revision?: PersonalPreferencesRevision,
): void {
  // A value this build cannot read (from a newer build) is left out, so it reads as unset.
  const parsed = readPersonalPreferences(doc).preferences;
  const saved = new Map<PersonalPreferenceKey, PendingEntry>();
  for (const [key, entry] of sent)
    if (pending.get(key)?.version === entry.version) {
      pending.delete(key);
      saved.set(key, entry);
    }
  outboxSaved(saved);
  const changed = new Set<string>();
  const stale =
    revision !== undefined &&
    isOlderPersonalPreferencesRevision(revision, readAppliedRevision());
  if (revision && !stale) {
    try {
      localStorage.setItem(REVISION, JSON.stringify(revision));
    } catch {
      /* answers are then applied unordered */
    }
  }
  if (!stale)
    for (const [key, storage] of Object.entries(PERSONAL_PREFERENCE_STORAGE)) {
      if (pending.has(key as PersonalPreferenceKey)) continue;
      const value = parsed[key as PersonalPreferenceKey];
      const raw = value === undefined ? null : JSON.stringify(value);
      if (readStoredCache(storage) === raw) continue;
      cache.set(storage, raw);
      try {
        if (raw === null) localStorage.removeItem(storage);
        else localStorage.setItem(storage, raw);
        volatileKeys.delete(storage);
      } catch {
        volatileKeys.add(storage);
      }
      changed.add(storage);
    }
  // A saved edit stops standing in for the cache, which another window may have moved on since.
  for (const [key, entry] of saved) {
    const storage = PERSONAL_PREFERENCE_STORAGE[key];
    if (readStoredCache(storage) !== entry.raw) changed.add(storage);
  }
  for (const storage of changed) notifyCache(storage);
  for (const listener of acceptedListeners) listener();
}
/** After every answer from the store: the caches now hold what it holds, apart from unsent edits. */
export function onPersonalPreferencesAccepted(
  listener: () => void,
): () => void {
  acceptedListeners.add(listener);
  return () => {
    acceptedListeners.delete(listener);
  };
}
