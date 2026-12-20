import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { CircleStop, Hand, Play } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Toolbar, ToolbarText } from "@/renderer/shared/ui/primitives/toolbar";

export interface AgentControlBarProps {
  /** `strip` is the picture-in-picture hover toolbar; `pill` floats at the
   * bottom center of whatever the agent is controlling. */
  variant: "strip" | "pill";
  /** The page on the strip, the agent on the pill. */
  title: string;
  /** What the agent is doing right now. The strip has no room for it. */
  detail?: string;
  leading?: ReactNode;
  /** Hidden bars fade out and stop taking the pointer. */
  visible?: boolean;
  stopLabel: string;
  stopping?: boolean;
  onStop: () => void;
  /** Esc stops the agent too while its page or this bar has focus. */
  escapeHint?: boolean;
  /** Actions after Stop, such as the picture-in-picture Hide and Restore. */
  actions?: ReactNode;
  /** Pill only, Browser pages: Take over sits before Stop and hands the page
   * to the person while the agent keeps its turn. `lit` draws the eye to it
   * after the person clicks the locked page. */
  takeOver?: { onTakeOver: () => void; lit?: boolean; pending?: boolean };
  /** Pill only: the person took the page over. The pill offers Resume
   * instead of Stop. */
  onResume?: () => void;
  resuming?: boolean;
  /** Pill only: an approval waits in the chat. */
  waiting?: boolean;
  className?: string;
  style?: CSSProperties;
  "data-testid"?: string;
}

const FADE =
  "transition-opacity duration-fast ease-out motion-reduce:transition-none";

/** Shows which agent is in control and lets the user take it back. Stop ends
 * only the agent's control, never the whole turn; Take over pauses the agent
 * until Resume. Esc is announced to assistive technology, never drawn. */
export function AgentControlBar({
  variant,
  title,
  detail,
  leading,
  visible = true,
  stopLabel,
  stopping = false,
  onStop,
  escapeHint = false,
  actions,
  takeOver,
  onResume,
  resuming = false,
  waiting = false,
  className,
  style,
  "data-testid": testId,
}: AgentControlBarProps) {
  const visibility = visible ? "opacity-100" : "pointer-events-none opacity-0";
  const stop = (event: MouseEvent) => {
    // The strip sits over a surface that restores the Browser column on click.
    event.stopPropagation();
    if (!stopping) onStop();
  };
  if (variant === "strip") {
    return (
      <div
        className={cn(
          "border-border1 bg-bg1/95 flex h-7 items-center gap-1.5 border-b px-2 text-left backdrop-blur-sm",
          FADE,
          visibility,
          className,
        )}
        style={style}
        data-testid={testId}
      >
        {leading}
        <span
          className="text-fg1 text-3xxs min-w-0 flex-1 truncate text-left"
          title={title}
        >
          {title}
        </span>
        <IconButton
          type="button"
          className="pointer-events-auto"
          disabled={stopping}
          onClick={stop}
          label={stopLabel}
          {...(escapeHint ? { "aria-keyshortcuts": "Escape" } : {})}
        >
          <CircleStop className="size-3" aria-hidden="true" />
        </IconButton>
        {actions}
      </div>
    );
  }
  return (
    <Toolbar
      aria-label={`${title} control`}
      className={cn("w-max max-w-full", FADE, visibility, className)}
      style={style}
      data-testid={testId}
    >
      {leading}
      {waiting ? (
        <span
          aria-hidden="true"
          className="bg-yellow-text ml-1.5 size-1.5 shrink-0 rounded-full"
        />
      ) : null}
      <ToolbarText>
        <strong>{title}</strong>
        {detail ? (
          <span className="min-w-0 truncate" title={detail}>
            {detail}
          </span>
        ) : null}
      </ToolbarText>
      {onResume ? (
        <Button
          type="button"
          variant="secondary"
          className="shrink-0"
          disabled={resuming}
          onClick={(event) => {
            event.stopPropagation();
            if (!resuming) onResume();
          }}
        >
          <Play aria-hidden="true" />
          Resume
        </Button>
      ) : (
        <>
          {takeOver ? (
            <Button
              type="button"
              variant="ghost"
              title="Take over · click and type yourself"
              className={cn(
                "shrink-0",
                takeOver.lit && "bg-accent-bg text-accent-on-bg hover:bg-accent-bg-hover",
              )}
              disabled={takeOver.pending || stopping}
              onClick={(event) => {
                event.stopPropagation();
                if (!takeOver.pending) takeOver.onTakeOver();
              }}
              data-lit={takeOver.lit ? "" : undefined}
            >
              <Hand aria-hidden="true" />
              Take over
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            className="shrink-0"
            disabled={stopping}
            onClick={stop}
            aria-label={stopLabel}
            {...(escapeHint ? { "aria-keyshortcuts": "Escape" } : {})}
          >
            <CircleStop aria-hidden="true" />
            Stop
          </Button>
        </>
      )}
    </Toolbar>
  );
}
