import { useCallback, useSyncExternalStore } from "react";

// Which iframe Browser tabs are loading, by frame name, for the tab strip.
// Agent tabs read `loading` from their session activity instead.
const loadingFrames = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

export function publishBrowserTabLoading(
  frameName: string,
  loading: boolean,
): void {
  if (loading === loadingFrames.has(frameName)) return;
  if (loading) loadingFrames.add(frameName);
  else loadingFrames.delete(frameName);
  for (const listener of listeners.get(frameName) ?? []) listener();
}

export function browserTabLoading(frameName: string | undefined): boolean {
  return frameName ? loadingFrames.has(frameName) : false;
}

export function useBrowserTabLoading(frameName: string | undefined): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!frameName) return () => {};
      let set = listeners.get(frameName);
      if (!set) {
        set = new Set();
        listeners.set(frameName, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0 && listeners.get(frameName) === set) {
          listeners.delete(frameName);
        }
      };
    },
    [frameName],
  );
  const read = useCallback(() => browserTabLoading(frameName), [frameName]);
  return useSyncExternalStore(subscribe, read, read);
}
