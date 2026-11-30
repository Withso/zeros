import { useRef, type KeyboardEvent } from "react";

function isEnter(event: KeyboardEvent<HTMLInputElement>): boolean {
  return event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";
}

export function useImeEnterGuard() {
  const composing = useRef(false);
  const enter = useRef<{ replayed: boolean } | null>(null);

  return {
    onCompositionStart() {
      composing.current = true;
      enter.current = null;
    },
    onCompositionEnd() {
      composing.current = false;
    },
    onKeyUp(event: KeyboardEvent<HTMLInputElement>) {
      const attempt = enter.current;
      if (!attempt || !isEnter(event)) return;
      if (attempt.replayed) {
        enter.current = null;
        return;
      }
      // Chromium can deliver the original keyup just before replaying Enter.
      // A source that doesn't replay releases the guard after that event batch.
      requestAnimationFrame(() => {
        if (enter.current === attempt && !attempt.replayed) enter.current = null;
      });
    },
    isComposing: () => composing.current,
    shouldIgnoreKeyDown(event: KeyboardEvent<HTMLInputElement>): boolean {
      if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
        if (isEnter(event)) enter.current = { replayed: false };
        return true;
      }
      if (!enter.current || !isEnter(event)) return false;
      enter.current.replayed = true;
      event.preventDefault();
      return true;
    },
  };
}
