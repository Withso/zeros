import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Minus, X } from "lucide-react";
import { Button, cn } from "@/renderer/shared/ui";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Act, ActionButton, EnterSign, POINT, Sign, type Action, type SignOf } from "./act";
import { Inner } from "./inner";
import { SoftScroll } from "./soft-scroll";

/** From the edge of the box to its text: its edge and the room behind it. Everything in the frame starts there too. Left and right only. */
const INSET = "border-x border-transparent px-3.5";

/** Half as high as the chat, and no higher. The window's half until the chat is measured. */
function useHalfOfChat(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [half, setHalf] = useState<number>();
  useLayoutEffect(() => {
    const chat = ref.current?.closest(".zeros-agent-surface") ?? ref.current?.closest("[data-pane-root]");
    if (!open || !chat || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => chat.clientHeight > 0 && setHalf(Math.round(chat.clientHeight / 2)));
    observer.observe(chat);
    return () => observer.disconnect();
  }, [open]);
  return { ref, half };
}

/**
 * The quiet frame around the message box, with one thing above the box in it.
 * The box never moves: the frame lies behind it and reaches 6px further to the
 * left, the right and below. Nothing to say, no frame.
 */
export function Frame({ top, open = !!top, children }: { top?: ReactNode; /** Draws the frame. What is in `top` stays while it doesn't. */ open?: boolean; /** The box. */ children: ReactNode }) {
  const { ref, half } = useHalfOfChat(open);
  return (
    <div ref={ref} className="relative flex w-full min-w-0 flex-col" style={half ? { ["--frame-half" as string]: `${half}px` } : undefined}>
      {open ? <div data-composer-frame="" aria-hidden="true" className="bg-frame-bg absolute -inset-x-1.5 top-0 -bottom-1.5 rounded-frame" /> : null}
      <div className={cn("relative flex w-full min-w-0 flex-col [--surface-hover:var(--frame-bg-hover)]", !open && "hidden")}>{top}</div>
      <div className="relative min-w-0">{children}</div>
    </div>
  );
}

/** Rows that lie on the frame, such as messages that wait. */
export const FrameRows = ({ children, ...props }: ComponentProps<"div">) => (
  <div className="flex w-full min-w-0 flex-col py-1.5" {...props}>{children}</div>
);
/** One of them: 28px high, as wide as the box. The first one follows the two corners of the frame. */
export const FrameRow = ({ className, ...props }: ComponentProps<"div">) => (
  <div data-frame-row="" className={cn("relative flex min-h-7 w-full min-w-0 items-start gap-2 rounded-lg border-y py-1 text-xs leading-4.5 first:rounded-t-2xl", INSET, POINT, className)} {...props} />
);

/** The buttons at the right end of a line that is 18px high. They reach over it, so the line stays as high as its text. */
const End = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn("-mr-1.5 flex h-4.5 shrink-0 items-center gap-1", className)}>{children}</span>
);

export interface NoticeProps extends SignOf {
  /** One to three words, five at most, no full stop. */
  title: string;
  /** Five words at most, and only when it says something the title doesn't. No full stop. */
  more?: ReactNode;
  /** The one in accent, which solves it. */
  main?: Action;
  /** The grey one before it. */
  also?: Action;
  onClose?: () => void;
  /** A click on Details shows it in the inner panel between the line and the box. */
  details?: ReactNode;
  /** A grey one that stands there only while Details is open. */
  alsoOpen?: Action;
  /** It is a program's raw message. */
  code?: boolean;
  /** In place of `main`, such as a menu. */
  children?: ReactNode;
}
/** One line above the box, 40px high. In a narrow chat the description goes below the title. */
export function Notice({ agent, sign, icon, red, title, more, main, also, onClose, details, alsoOpen, code, children }: NoticeProps) {
  const [open, setOpen] = useState(false);
  return (
    <div data-notice="" role="status" className="flex max-h-(--frame-half,50vh) min-w-0 flex-col">
      <div className={cn("flex min-h-10 min-w-0 shrink-0 items-start gap-2 border-y py-2.5 text-xs leading-4.5", INSET)}>
        <Sign agent={agent} sign={sign} icon={icon} red={red} />
        <span className="flex min-w-0 flex-1 flex-wrap gap-x-2">
          <span className={red ? "text-red-text" : "text-fg1"}>{title}</span>
          {more && <span className="text-fg2">{more}</span>}
        </span>
        {(main || also || onClose || details || children) && (
          <End>
            {details && <Act tone="grey" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Less" : "Details"}</Act>}
            {details && open && alsoOpen && <ActionButton tone="grey" action={alsoOpen} />}
            {also && <ActionButton tone="grey" action={also} />}
            {children}
            {main && <ActionButton action={main} />}
            {onClose && <IconButton size="compact" type="button" label="Close" onClick={onClose}><X /></IconButton>}
          </End>
        )}
      </div>
      {open && details && (
        <div className="flex min-h-0 flex-col pb-1.5"><Inner code={code} className="flex min-h-0 flex-col p-0"><SoftScroll contentClassName={cn("py-2", INSET)}>{details}</SoftScroll></Inner></div>
      )}
    </div>
  );
}

/** Three answers, and a title of one line with one answer below it. */
const ROOM = 84, ONE_LINE = 40, ONE_ROW = 28;

/** A long title would leave no room for the answers below it. */
function useNoRoom(hasFoot: boolean) {
  const whole = useRef<HTMLElement>(null), [noRoom, setNoRoom] = useState(false);
  useLayoutEffect(() => {
    const own = whole.current;
    if (!own || typeof ResizeObserver === "undefined") return;
    const [title, rows, foot] = ["title", "rows", "foot"].map((name) => own.querySelector<HTMLElement>(`[data-asks-part="${name}"]`));
    const look = () => {
      // Not laid out now: measured as soon as it is.
      if (!title || !rows || own.clientHeight === 0) return;
      const room = Number.parseFloat(getComputedStyle(own).maxHeight) - title.offsetHeight - (foot?.offsetHeight ?? 0);
      setNoRoom(room < Math.min(rows.scrollHeight, title.offsetHeight > ONE_LINE ? ROOM : ONE_ROW));
    };
    look();
    const observer = new ResizeObserver(look);
    for (const element of [own, title, rows, foot]) if (element) observer.observe(element);
    return () => observer.disconnect();
  }, [hasFoot]);
  return { whole, noRoom };
}

/**
 * A question, a permission or a plan. No line anywhere. Inside stand Thing,
 * Grey and Choices. Too long, it scrolls below its title and ends softly; the
 * title and the foot stay. Where a long title leaves no room, it scrolls too.
 */
export function Asks({ title, icon, more, count, close, tools, onFold, foot, children, ...props }: {
  title: ReactNode;
  /** A sign before the title. */
  icon?: ReactNode;
  /** One grey line below the title. */
  more?: ReactNode;
  /** "1 of 2", when more waits. */
  count?: string;
  /** What the cross says and does, such as "Stop agent". */
  close?: { label: string; onClick: () => void };
  /** More at the right end, such as the time that is left. */
  tools?: ReactNode;
  /** "–": it becomes its small round button. Nothing is answered by that. */
  onFold?: () => void;
  /** Stays below the part that scrolls. */
  foot?: ReactNode;
  children?: ReactNode;
} & Omit<ComponentProps<"section">, "title" | "ref">) {
  const { whole, noRoom } = useNoRoom(!!foot);
  return (
    <section data-asks="" {...props} ref={whole} className={cn("flex max-h-(--frame-half,50vh) w-full min-w-0 flex-col pb-1.5", props.className)}>
      <SoftScroll off={!noRoom} className={cn(!noRoom && "flex min-h-0 flex-col")} contentClassName={cn(!noRoom && "flex min-h-0 flex-col")}>
        <div data-asks-part="title" className={cn("flex min-h-10 shrink-0 items-start gap-2 border-t pt-2.5 text-xs leading-4.5", more ? "pb-2" : "border-b pb-2.5", INSET)}>
          {icon && <span aria-hidden="true" className="text-fg2 flex h-4.5 shrink-0 items-center">{icon}</span>}
          <div className="text-fg1 min-w-0 flex-1 font-medium wrap-anywhere">{title}{more && <div className="text-fg2 font-normal">{more}</div>}</div>
          {count && <span className="text-fg2 shrink-0">{count}</span>}
          {tools}
          {(onFold || close) && (
            <End className="gap-0">
              {onFold && <IconButton size="compact" type="button" data-fold="" label="Fold" aria-expanded="true" onClick={onFold}><Minus /></IconButton>}
              {close && <IconButton size="compact" type="button" label={close.label} onClick={close.onClick}><X /></IconButton>}
            </End>
          )}
        </div>
        <SoftScroll off={noRoom} className={cn(!noRoom && "flex-1")}>
          <div data-asks-part="rows" className="flex min-w-0 flex-col gap-1.5">{children}</div>
        </SoftScroll>
      </SoftScroll>
      {/* Its words, not the grounds of its buttons, begin and end where the box's do. */}
      {foot && <div data-asks-part="foot" className="flex min-w-0 shrink-0 items-center gap-1.5 border-x border-transparent px-2 pt-1.5">{foot}</div>}
    </section>
  );
}

/** One grey line below the thing itself. red: why an answer didn't count. */
export const Grey = ({ children, red }: { children: ReactNode; red?: boolean }) => (
  <p className={cn("m-0 text-xs leading-4.5 wrap-anywhere", red ? "text-red-text" : "text-fg2", INSET)}>{children}</p>
);

/** Fields to write in, one below the other. Their edges start where the text of the box starts. */
export const Fields = ({ className, ...props }: ComponentProps<"div">) => <div className={cn("flex min-w-0 flex-col gap-1.5", INSET, className)} {...props} />;

/** The answers stand close together, 28px each. */
export const Choices = ({ className, ...props }: ComponentProps<"div">) => <div className={cn("flex min-w-0 flex-col", className)} {...props} />;
/** An answer as a row. */
export const Choice = ({ n, say, more, on, enter, end, red, className, ...props }: {
  /** The key that chooses it. */
  n?: string | number;
  say: ReactNode;
  more?: ReactNode;
  /** The one that is chosen. */
  on?: boolean;
  /** The one that Enter gives: the same ground, and the key at its end. */
  enter?: boolean;
  end?: ReactNode;
  red?: boolean;
} & Omit<ComponentProps<typeof Button>, "children">) => (
  <Button type="button" variant="ghost" data-choice="" data-on={on || enter ? "" : undefined} aria-pressed={on && !enter ? true : undefined}
    aria-keyshortcuts={[n, enter && "Enter"].filter((key) => key || key === 0).join(" ") || undefined}
    className={cn("min-h-7 w-full shrink-0 items-start justify-start gap-3 rounded-lg px-3.5 text-left font-normal whitespace-normal", POINT, (on || enter) && "bg-(--surface-hover)", className)} {...props}>
    {n !== undefined && <span className="text-fg2 w-3.5 shrink-0 text-center font-mono">{n}</span>}
    <span className="flex min-w-0 flex-1 flex-col">
      <span className={cn("wrap-anywhere", red ? "text-red-text" : "text-fg1")}>{say}</span>
      {more && <span className="text-fg2 wrap-anywhere">{more}</span>}
    </span>
    {end ?? (enter && <EnterSign />)}
  </Button>
);
