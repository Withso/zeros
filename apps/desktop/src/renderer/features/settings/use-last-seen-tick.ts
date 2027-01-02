import { useEffect, useReducer } from "react";
import { useDocumentActive } from "../../state/use-document-active";

const MINUTE_MS = 60_000;

/** Draws again at each full minute since any of these times, as their "last seen" moves on then. Only while the page shows. */
export function useLastSeenTick(times: readonly (number | null | undefined)[], active: boolean): void {
  const since = times.filter(at => at != null && Number.isFinite(at)).map(at => at! % MINUTE_MS), key = since.join();
  const ticking = useDocumentActive(active && since.length > 0);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!ticking) return;
    const offsets = key.split(",").map(Number);
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      const now = Date.now() % MINUTE_MS;
      timer = setTimeout(() => { tick(); next(); }, Math.min(...offsets.map(at => (at - now + MINUTE_MS) % MINUTE_MS || MINUTE_MS)));
    };
    next();
    return () => clearTimeout(timer);
  }, [key, ticking]);
}
