// ──────────────────────────────────────────────────────────
// RefreshBar — a thin indeterminate line for a background refresh
// ──────────────────────────────────────────────────────────
//
// For a surface that keeps its last snapshot on screen while it reloads: a
// 2px accent line whose gradient sweeps across the full width. It appears only
// after `delayMs`, so a quick refresh never flashes. The sweep is the
// `zeros-refresh-bar` class in styles/global/animations.css; reduced motion
// holds it still as a faint full-width line.
// ──────────────────────────────────────────────────────────

import { useEffect, useState } from "react";

import { cn } from "@/renderer/shared/ui/cn";

export const REFRESH_BAR_DELAY_MS = 400;

export function RefreshBar({
  active,
  label,
  delayMs = REFRESH_BAR_DELAY_MS,
  className,
}: {
  /** True while the refresh runs. Pass false for a hidden surface. */
  active: boolean;
  label: string;
  delayMs?: number;
  className?: string;
}) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const id = window.setTimeout(() => setShown(true), delayMs);
    return () => window.clearTimeout(id);
  }, [active, delayMs]);
  if (!active || !shown) return null;
  return (
    <div
      role="progressbar"
      aria-label={label}
      data-zeros-refresh-bar=""
      className={cn(
        "zeros-refresh-bar pointer-events-none relative h-0.5 overflow-hidden",
        className,
      )}
    />
  );
}
