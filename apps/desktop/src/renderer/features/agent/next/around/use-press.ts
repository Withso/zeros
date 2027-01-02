import { useRef, useState } from "react";

/** One press at a time. It turns only when it takes longer. `why`: the reason it didn't work, until the next press. */
export function usePress(run: () => unknown) {
  const running = useRef(false), [busy, setBusy] = useState(false), [why, setWhy] = useState<string | null>(null);
  const press = async () => {
    if (running.current) return;
    running.current = true;
    setWhy(null);
    // Most of them are over at once, and then nothing turns.
    const turning = setTimeout(() => setBusy(true), 150);
    try { await run(); }
    catch (error) { setWhy(error instanceof Error && error.message ? error.message : "Try again."); }
    finally { clearTimeout(turning); running.current = false; setBusy(false); }
  };
  return { press: () => void press(), busy, why };
}
