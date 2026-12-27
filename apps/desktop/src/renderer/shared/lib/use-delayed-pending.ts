import { useEffect, useState } from "react";

/** True once something was pending for a moment, so a quick answer shows no spinner. */
export function useDelayedPending(pending: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!pending) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(true), 250);
    return () => clearTimeout(t);
  }, [pending]);
  return shown;
}
