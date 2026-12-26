import { useCallback, useEffect, useState } from "react";
import { LoaderCircle } from "./design-icons";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";

const OPENING_LIMIT_MS = 6_000;

// The catalog and its canvas share this deadline. Expiry changes only
// presentation, never the lifetime of an in-flight read.
export function useDesignOpening(active: boolean) {
  const [opening, setOpening] = useState(true);
  const reveal = useCallback(() => setOpening(false), []);
  useEffect(() => {
    if (!active || !opening) return;
    const timer = window.setTimeout(reveal, OPENING_LIMIT_MS);
    return () => window.clearTimeout(timer);
  }, [active, opening, reveal]);
  return { opening, reveal };
}

export function LocalDesignOpening() {
  const { opening } = useDesignOpening(true);
  return <DesignOpeningFrame opening={opening} />;
}

export function DesignOpeningFrame({ opening = true }: { opening?: boolean }) {
  if (!opening) return (
    <div role="status" className="text-fg3 pointer-events-none absolute inset-0 flex items-center justify-center text-xs">
      Still loading Design…
    </div>
  );
  return (
    <div data-design-opening-frame="" role="status" aria-busy="true"
      className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden">
      <span className="sr-only">Loading Design…</span>
      <div aria-hidden="true" className="flex aspect-3/2 max-h-3/4 w-3/4 max-w-3xl flex-col gap-2">
        <LoaderCircle className="text-fg3 mb-1 size-4 shrink-0 animate-spin self-center motion-reduce:animate-none" />
        <SkeletonLine className="w-16" />
        <SkeletonLine className="min-h-0 flex-1 rounded-md" />
      </div>
    </div>
  );
}
