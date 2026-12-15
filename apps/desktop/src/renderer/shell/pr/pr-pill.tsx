import type { MouseEvent } from "react";

import { cn } from "../../shared/ui/cn";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import type { WorkspacePrTone } from "../workspace-glyph";
import { PrBadgeMenu } from "./pr-badge-menu";

// --- CONSTANTS ---

// The PR status island's #N chip as one 24px pill: a quiet outline in the
// PR's colour, the same --pr-status-chip-border-* ramp shades the island uses.
// Only ready is green; an open PR still waiting is neutral, conflicts and
// failed checks yellow.
const PR_PILL_TONE: Record<WorkspacePrTone, string> = {
  open: "border-border2 text-fg2 hover:text-fg1",
  conflicts: "border-(--pr-status-chip-border-warning) text-yellow-text hover:text-yellow-on-bg",
  ready: "border-(--pr-status-chip-border-success) text-green-text hover:text-green-on-bg",
  merged: "border-(--pr-status-chip-border-merged) text-violet-text hover:text-violet-on-bg",
  closed: "border-(--pr-status-chip-border-closed) text-red-text hover:text-red-on-bg",
};

export const PR_PILL_CLS =
  "inline-flex h-6 shrink-0 items-center rounded-full border px-2 text-xs leading-4 font-medium tabular-nums transition-colors duration-fast ease-out focus-visible:ring-1 focus-visible:ring-accent focus-visible:outline-none";

// --- COMPONENT ---

/** A workspace's PR number, opening the PR on GitHub. One anatomy for Home
 * cards, Home list rows, the repository page and the workspace hover card:
 * no link icon, the state is the colour. Right-click for the PR badge menu. */
export function PrPill({
  number,
  url,
  tone,
  className,
  onMenuOpenChange,
}: {
  number: number;
  url: string;
  tone: WorkspacePrTone;
  className?: string;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  return (
    <Tooltip label="Open PR">
      <PrBadgeMenu pulls={[{ number, url }]} onOpenChange={onMenuOpenChange}>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open PR #${number}`}
          data-pr-tone={tone}
          // Cards and rows open their workspace on click; the pill opens the PR.
          onClick={(event: MouseEvent) => event.stopPropagation()}
          className={cn(PR_PILL_CLS, PR_PILL_TONE[tone], className)}
        >
          #{number}
        </a>
      </PrBadgeMenu>
    </Tooltip>
  );
}
