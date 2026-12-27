// ──────────────────────────────────────────────────────────
// A setting kept apart for each owner of the sidebar
// ──────────────────────────────────────────────────────────
//
// An owner is the device's Local work, or one account in one organization
// (sidebarRepositoryFilterOwner). Reads are validated once and stay the same
// object until a write, so React can subscribe to them.

import { useSyncExternalStore } from "react";
import { getSetting, setSetting } from "../platform/settings";

const MAX_OWNERS = 32;
const MAX_ID_LENGTH = 512;

export const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;

/** `read` makes a stored value safe; `isEmpty` says when an owner has nothing worth keeping. */
export function createOwnerSetting<T>(key: string, { empty, read, isEmpty }: { empty: T; read: (stored: unknown) => T; isEmpty: (value: T) => boolean }) {
  type Owners = Readonly<Record<string, T>>;
  const listeners = new Set<() => void>();
  let snapshot: Owners | null = null;

  const all = (): Owners => {
    if (snapshot) return snapshot;
    const stored = getSetting<unknown>(key, null);
    return (snapshot = stored && typeof stored === "object" && !Array.isArray(stored)
      ? Object.fromEntries(Object.entries(stored).filter(([owner]) => validId(owner)).slice(-MAX_OWNERS).map(([owner, value]) => [owner, read(value)]))
      : {});
  };
  /** False when the change could not be saved: everything then stays as it was. */
  const write = (next: Owners): boolean => {
    if (!setSetting(key, next)) return false;
    snapshot = next;
    for (const listener of listeners) listener();
    return true;
  };
  const get = (owner: string): T => {
    const owners = all();
    return Object.hasOwn(owners, owner) ? owners[owner] : empty;
  };
  const set = (owner: string, value: T): boolean => {
    if (!validId(owner)) return false;
    const others = Object.entries(all()).filter(([key]) => key !== owner);
    return write(Object.fromEntries(isEmpty(value) ? others : [...others, [owner, value] as const].slice(-MAX_OWNERS)));
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  return {
    get,
    set,
    subscribe,
    /** Change every owner's value; the ones that come back the same are left alone. */
    update(change: (value: T) => T): void {
      const before = all(), next = Object.fromEntries(Object.entries(before).map(([owner, value]) => [owner, change(value)]));
      if (Object.entries(next).some(([owner, value]) => value !== before[owner])) write(next);
    },
    /** The device owner's value becomes `owner`'s, unless it has its own. */
    adoptLocal(owner: string): void {
      const local = get("local");
      if (owner !== "local" && !isEmpty(local) && !Object.hasOwn(all(), owner)) set(owner, local);
    },
    prune(keep: (owner: string) => boolean): void {
      const entries = Object.entries(all()), kept = entries.filter(([owner]) => keep(owner));
      if (kept.length !== entries.length) write(Object.fromEntries(kept));
    },
    use(owner: string): T {
      const read = () => get(owner);
      return useSyncExternalStore(subscribe, read, read);
    },
    resetForTests(): void {
      snapshot = null;
      listeners.clear();
    },
  };
}
