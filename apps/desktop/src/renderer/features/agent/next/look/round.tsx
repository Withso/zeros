import { useLayoutEffect, useRef, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { Button, cn } from "@/renderer/shared/ui";

const ROUND = "h-8 shrink-0 rounded-full border-(--composer-border) bg-composer-bg font-normal hover:bg-bg1-raised-hover aria-expanded:bg-selected-bg aria-expanded:text-fg1";

export interface RoundProps {
  /** "2 messages wait". Somebody who must do something: "1 question". */
  say: string;
  /** What stays of it where the row has no room, such as 2. */
  short?: string | number;
  /** 14px, a moving one 16. */
  sign?: ComponentType<{ size?: number | string }>;
  /** It needs you: the orange dot in place of the sign, and bright words. */
  needsYou?: boolean;
  /** The time that is left. In its last minute it is yellow. */
  time?: string;
  lastMinute?: boolean;
}
/** The small round button above the box. What is folded, and what goes on beside the chat. */
export const Round = ({ say, short = 1, sign: Icon, needsYou, time, lastMinute, tiny, className, ...props }: RoundProps & { tiny?: boolean } & Omit<ComponentProps<typeof Button>, "children">) => (
  <Button type="button" variant="ghost" aria-label={time ? `${say}, ${time}` : say} title={tiny ? say : undefined}
    className={cn(ROUND, "gap-2 px-3", needsYou ? "text-fg1" : "text-fg2", className)} {...props}>
    <span aria-hidden="true" className="inline-flex size-4 shrink-0 items-center justify-center">
      {needsYou ? <span className="bg-orange-text size-1.5 rounded-full" /> : Icon && <Icon size={14} />}
    </span>
    <span>{tiny ? short : say}</span>
    {time && <span className={cn("tabular-nums", lastMinute ? "text-yellow-text" : "text-fg2")}>{time}</span>}
  </Button>
);

/** The round one with only a sign, such as the arrow to the newest message. */
export const RoundSign = ({ label, children, className, ...props }: { label: string; children: ReactNode } & Omit<ComponentProps<typeof Button>, "children">) => (
  <Button type="button" variant="ghost" aria-label={label} className={cn(ROUND, "text-fg1 w-8 px-0", className)} {...props}>{children}</Button>
);

export interface RoundButton extends RoundProps {
  id: string;
  /** What it opens is open. */
  open?: boolean;
  onClick: () => void;
}
const GAP = 6;

/** At most three of them, and the arrow at the right end. Where their words don't fit, each keeps its sign and its number. */
export function RoundRow({ buttons, end }: { buttons: RoundButton[]; end?: ReactNode }) {
  const row = useRef<HTMLDivElement>(null), needed = useRef(0);
  const shown = buttons.slice(0, 3);
  // A time counts down without changing its width.
  const words = shown.map(({ id, say, time }) => `${id} ${say} ${time?.length ?? 0}`).join("|") + (end ? "|end" : "");
  const [fit, setFit] = useState({ words, tiny: false });
  const tiny = fit.words === words && fit.tiny;
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    needed.current = 0;
    const look = () => {
      // Not laid out now: measured as soon as it is.
      if (element.clientWidth === 0) return;
      // New words are drawn in full first, so this is the room they need.
      needed.current ||= [...element.children].reduce((sum, child) => sum + child.getBoundingClientRect().width, GAP * (element.children.length - 1));
      const next = needed.current > element.clientWidth;
      setFit((now) => (now.words === words && now.tiny === next ? now : { words, tiny: next }));
    };
    look();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(look);
    observer.observe(element);
    return () => observer.disconnect();
  }, [words]);
  if (shown.length === 0 && !end) return null;
  return (
    <div ref={row} data-round-row="" className="flex min-w-0 items-center gap-1.5">
      {shown.map(({ id, open, ...button }) => <Round key={id} data-round={id} aria-expanded={!!open} tiny={tiny} {...button} />)}
      {end && <span className="ml-auto flex shrink-0">{end}</span>}
    </div>
  );
}
