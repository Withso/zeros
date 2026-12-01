import { useRef, type KeyboardEvent } from "react";

function isEnter(event: globalThis.KeyboardEvent): boolean {
  return event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";
}

export function createImeEnterGuard() {
  let composing = false;
  let enter: { replayed: boolean } | null = null;

  return {
    onCompositionStart() {
      composing = true;
      enter = null;
    },
    onCompositionEnd() {
      composing = false;
    },
    onKeyUp(event: globalThis.KeyboardEvent) {
      const attempt = enter;
      if (!attempt || !isEnter(event)) return;
      if (attempt.replayed) {
        enter = null;
        return;
      }
      // Chromium can deliver the original keyup just before replaying Enter.
      // A source that doesn't replay releases the guard after that event batch.
      requestAnimationFrame(() => {
        if (enter === attempt && !attempt.replayed) enter = null;
      });
    },
    isComposing: () => composing,
    shouldIgnoreKeyDown(event: globalThis.KeyboardEvent): boolean {
      if (composing || event.isComposing || event.keyCode === 229) {
        if (isEnter(event)) enter = { replayed: false };
        return true;
      }
      if (!enter || !isEnter(event)) return false;
      enter.replayed = true;
      event.preventDefault();
      return true;
    },
  };
}

export function useImeEnterGuard() {
  const ref = useRef<ReturnType<typeof createImeEnterGuard> | null>(null);
  const guard = ref.current ??= createImeEnterGuard();
  return {
    ...guard,
    onKeyUp: (event: KeyboardEvent<HTMLInputElement>) => guard.onKeyUp(event.nativeEvent),
    shouldIgnoreKeyDown: (event: KeyboardEvent<HTMLInputElement>) => guard.shouldIgnoreKeyDown(event.nativeEvent),
  };
}
