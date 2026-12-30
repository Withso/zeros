// The one notice shape inside a Browser tab: a floating card 12px above the
// tab body's bottom edge. Every notice, error and question the tab shows uses
// it; the tab never adds a top banner of its own.
//
//   <BrowserBottomCardLayer>
//     <BrowserBottomCard
//       tone="error"
//       title="Couldn't check for local servers"
//       description="Zeros will keep checking every few seconds."
//       actions={[{ label: "Try again", onClick: retry }]}
//       onClose={dismiss}
//     />
//   </BrowserBottomCardLayer>
//
// The layer positions its children (bottom-center, 12px from the left, right
// and bottom edges, at most 520px wide) and lets pointer events through its
// empty area. Several cards in one layer stack upward with an 8px gap.

import * as React from "react";
import { CircleAlert, CircleCheck, Info, TriangleAlert, X, type LucideIcon } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { FLOATING_SURFACE } from "@/renderer/shared/ui/layout/surface";
import { MENU_SURFACE_RADIUS } from "@/renderer/shared/ui/menu-surface";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";

export type BrowserBottomCardTone = "neutral" | "ok" | "warn" | "error";

export interface BrowserBottomCardAction {
  label: string;
  onClick: () => void;
  /** `primary` for the one action the card asks for; `secondary` otherwise. */
  variant?: "primary" | "secondary";
  /** Busy: the button disables and shows the shared spinner. */
  loading?: boolean;
  disabled?: boolean;
}

export interface BrowserBottomCardProps {
  tone?: BrowserBottomCardTone;
  /** Replaces the tone's default glyph; the tone still colours it. */
  icon?: LucideIcon;
  title: string;
  /** One line under the title. */
  description?: string;
  /** The words end with what matters, such as a site: they wrap as far as they
   * have to, and nothing is cut. */
  whole?: boolean;
  /** In place of the description, for a card that asks for input. */
  body?: React.ReactNode;
  /** At most two; the first sits on the left. */
  actions?: readonly [BrowserBottomCardAction] | readonly [BrowserBottomCardAction, BrowserBottomCardAction];
  /** Shows the close button; Escape inside the card calls it too. */
  onClose?: () => void;
  /** The close button's accessible name. */
  closeLabel?: string;
  className?: string;
}

const TONE_ICON: Record<BrowserBottomCardTone, LucideIcon> = {
  neutral: Info,
  ok: CircleCheck,
  warn: TriangleAlert,
  error: CircleAlert,
};

const TONE_CLASS: Record<BrowserBottomCardTone, string> = {
  neutral: "text-fg2",
  ok: "text-green-text",
  warn: "text-yellow-text",
  error: "text-red-text",
};

/** Bottom-center slot for the tab's cards. Render it inside the tab body's
 * positioned container, after the content it floats over. */
export function BrowserBottomCardLayer({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="browser-bottom-cards"
      className={cn(
        "pointer-events-none absolute inset-x-3 bottom-3 z-2 flex flex-col-reverse items-center gap-2",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** An error is announced at once (`role="alert"`); every other tone politely
 * (`role="status"`). */
export function BrowserBottomCard({
  tone = "neutral",
  icon,
  title,
  description,
  whole = false,
  body,
  actions,
  onClose,
  closeLabel = "Dismiss",
  className,
}: BrowserBottomCardProps) {
  const Icon = icon ?? TONE_ICON[tone];
  // A question keeps its title and both answers whole: in a narrow pane the
  // buttons move under the text.
  const question = !description && !body && actions?.length === 2;
  const titleId = React.useId();
  const descriptionId = React.useId();
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      aria-labelledby={titleId}
      aria-describedby={description && !body ? descriptionId : undefined}
      data-slot="browser-bottom-card"
      data-tone={tone}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !onClose || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      className={cn(
        "border-border2 text-fg1 pointer-events-auto flex w-full max-w-130 gap-2.5 border py-3 pr-2.5 pl-3 text-xs leading-4.5 shadow-[var(--shadow-dropdown)]",
        description || body ? "items-start" : "items-center",
        question && "flex-wrap",
        FLOATING_SURFACE,
        MENU_SURFACE_RADIUS,
        className,
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn("size-4 shrink-0", (description || body) && "mt-px", TONE_CLASS[tone])}
      />
      <div className={cn("flex min-w-0 flex-1 flex-col gap-0.5", question && "basis-45")}>
        {/* A long title wraps to a second line (frame 4, certificate card). */}
        <span id={titleId} dir="auto" className={cn("text-fg1 font-medium", whole ? "wrap-anywhere" : "line-clamp-2 break-words")}>
          {title}
        </span>
        {body ??
          (description ? (
            <span id={descriptionId} dir="auto" className={cn("text-fg2", whole ? "wrap-anywhere" : "truncate")}>
              {description}
            </span>
          ) : null)}
      </div>
      {actions?.length || onClose ? (
        <div className={cn("flex shrink-0 items-center gap-1.5 self-center", question && "ml-auto max-w-full flex-wrap justify-end")}>
          {actions?.map((action) => (
            <Button
              key={action.label}
              size="compact"
              variant={action.variant ?? "secondary"}
              loading={action.loading}
              disabled={action.disabled}
              onClick={action.onClick}
            >
              {action.label}
            </Button>
          ))}
          {onClose ? (
            <IconButton size="compact" label={closeLabel} onClick={onClose}>
              <X />
            </IconButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
