import { useEffect, useSyncExternalStore } from "react";

/** A large library that only some content needs: imported once, on first use,
 * by whichever surface needs it first. A failed import leaves `current()` null
 * and the next surface that needs it tries again. */
export interface LazyModule<T> {
  current(): T | null;
  load(): void;
  subscribe(listener: () => void): () => void;
}

export function lazyModule<T>(importModule: () => Promise<T>): LazyModule<T> {
  let value: T | null = null;
  let loading = false;
  const listeners = new Set<() => void>();
  return {
    current: () => value,
    load() {
      if (value !== null || loading) return;
      loading = true;
      importModule().then((loaded) => {
        value = loaded;
        for (const listener of [...listeners]) listener();
      }, () => {
        loading = false;
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const nothing = () => null;
const noSubscription = () => () => {};

/** The module once loaded, or null. A caller that doesn't `need` it neither
 * loads it nor renders again when it arrives for others. */
export function useLazyModule<T>(module: LazyModule<T>, needed: boolean): T | null {
  useEffect(() => {
    if (needed) module.load();
  }, [module, needed]);
  return useSyncExternalStore(needed ? module.subscribe : noSubscription, needed ? module.current : nothing, nothing);
}
