import { ChevronRight, TriangleAlert } from "./design-icons";
import type React from "react";
import type { DesignLintViolationWire } from "../../platform/git";
import { cn } from "../../shared/ui/cn";
import { Button, Popover, PopoverAnchor, PopoverContent, PopoverTrigger, Tooltip } from "../../shared/ui/primitives";
import { designFrameLintBadgeLabel, groupDesignLintViolations } from "./design-lint-summary";

/** Runtime audits report one finding per layer; a frame can carry hundreds. */
const ROWS_PER_RULE = 20;

const stop = (event: React.SyntheticEvent) => event.stopPropagation();

/** A frame's findings as one quiet row under the panel header (S4): its
 * tone glyph and count, opening the list of findings. In the head of the full
 * panel an icon with the number, so that no row moves when they come and go. */
export function DesignFrameLintBadge({ title, icon = false, violations, onSelectLayer }: {
  title: string;
  icon?: boolean;
  violations: readonly DesignLintViolationWire[];
  onSelectLayer: (oid: string) => void;
}) {
  if (violations.length === 0) return null;
  const errors = violations.some((violation) => violation.severity === "error");
  const label = designFrameLintBadgeLabel(violations);
  const trigger = (
    <PopoverTrigger asChild>
      <Button
        type="button"
        variant="ghost"
        data-design-frame-lint=""
        data-severity={errors ? "error" : "warning"}
        aria-label={`${label} in ${title}`}
        className={cn("text-fg2 text-xs leading-4.5 font-normal", icon ? "h-6 shrink-0 gap-1 rounded-md px-1"
          : "h-8 w-full min-w-0 justify-start gap-2 rounded-none pr-1.5 pl-3 text-left")}
        onPointerDown={stop}
        onDoubleClick={stop}
      >
        <TriangleAlert className={cn("shrink-0", icon ? "size-3.5" : "size-4", errors ? "text-red-text" : "text-yellow-text")} aria-hidden="true" />
        {icon ? violations.length : (
          <>
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <ChevronRight className="text-fg3 size-3.5 shrink-0" aria-hidden="true" />
          </>
        )}
      </Button>
    </PopoverTrigger>
  );
  return (
    <Popover>
      {icon ? (
        <>
          <Tooltip label={label}>{trigger}</Tooltip>
          {/* The list opens beside the panel, not over it. The anchor that
            * mounts last counts, so this one stands behind the trigger. */}
          <PopoverAnchor className="pointer-events-none absolute inset-0" />
        </>
      ) : trigger}
      <PopoverContent
        aria-label={`Findings in ${title}`}
        align="start"
        side="left"
        padding="none"
        className="max-h-96"
        // The list is portalled, but React still bubbles its events to the
        // panel and canvas behind it.
        onPointerDown={stop}
        onPointerMove={stop}
        onDoubleClick={stop}
        onContextMenu={stop}
        onDragOver={stop}
        onDrop={stop}
      >
        <DesignFrameLintList violations={violations} onSelectLayer={onSelectLayer} />
      </PopoverContent>
    </Popover>
  );
}

export function DesignFrameLintList({ violations, onSelectLayer }: {
  violations: readonly DesignLintViolationWire[];
  onSelectLayer: (oid: string) => void;
}) {
  const groups = groupDesignLintViolations(violations);
  return (
    <div data-design-frame-lint-list="" className="flex flex-col py-1">
      {groups.map((group) => {
        const rows = violations
          .filter((violation) => violation.ruleId === group.ruleId)
          .sort((left, right) => left.line - right.line || left.column - right.column);
        const hidden = rows.length - ROWS_PER_RULE;
        return (
          <section key={group.ruleId} data-design-frame-lint-group={group.ruleId} className="flex flex-col">
            <h3 className="text-3xxs text-fg3 flex items-center justify-between px-3 pt-2 pb-1 font-medium">
              <span>{group.label}</span>
              <span className="tabular-nums">{group.count}</span>
            </h3>
            {rows.slice(0, ROWS_PER_RULE).map((violation, index) => {
              const content = (
                <>
                  <span className="min-w-0 flex-1 break-words">{violation.message}</span>
                  <span className="text-fg3 shrink-0 tabular-nums">Line {violation.line}</span>
                </>
              );
              const className = cn(
                "text-3xxs flex w-full items-start gap-2 px-3 py-1 text-left leading-4",
                violation.severity === "error" ? "text-red-text" : "text-fg2",
              );
              const oid = violation.oid;
              return oid ? (
                <Button
                  key={`${violation.line}:${violation.column}:${index}`}
                  type="button"
                  variant="ghost"
                  data-design-frame-lint-finding=""
                  className={cn(className, "hover:bg-bg3-hover h-auto justify-start rounded-none border-0 font-normal whitespace-normal")}
                  onClick={() => onSelectLayer(oid)}
                >
                  {content}
                </Button>
              ) : (
                <div key={`${violation.line}:${violation.column}:${index}`} data-design-frame-lint-finding="" className={className}>
                  {content}
                </div>
              );
            })}
            {hidden > 0 ? <p className="text-3xxs text-fg3 px-3 py-1">{hidden} more</p> : null}
          </section>
        );
      })}
    </div>
  );
}
