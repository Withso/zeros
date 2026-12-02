import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";

/** A dim, borderless placeholder for loading content: a 5% `fg1` wash, 8px
 * tall, 4px corners and no shimmer. Give it a width; screen readers skip it,
 * so the surrounding region carries `aria-busy` or a label. */
export function SkeletonLine({
  className,
  style,
}: {
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <span
      aria-hidden
      data-slot="skeleton"
      className={cn("bg-fg1/5 block h-2 shrink-0 rounded-sm", className)}
      style={style}
    />
  );
}
