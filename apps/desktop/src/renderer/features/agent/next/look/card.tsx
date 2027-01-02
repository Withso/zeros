import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Button, cn } from "@/renderer/shared/ui";
import { Surface } from "@/renderer/shared/ui/layout/surface";
import { Act, ActionButton, Sign, type Action, type SignOf } from "./act";
import { Inner } from "./inner";

/** The grey card in the chat: an agent's own words, a longer explanation, or two or three buttons. At most one button in accent. */
export function Card({ agent, sign, icon, red, title, more, words, details, alsoOpen, code, also, main, children }: SignOf & {
  title: string;
  more?: ReactNode;
  /** Stands in the inner panel from the start. */
  words?: ReactNode;
  /** Stands there after a click on Details. */
  details?: ReactNode;
  /** A grey one that stands there only while Details is open, such as "In a new chat". */
  alsoOpen?: Action;
  /** They are a command or a program's raw message. */
  code?: boolean;
  also?: Action;
  main?: Action;
  /** More buttons, or a menu, between the grey one and the one in accent. */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const shown = words ?? (open ? details : undefined);
  return (
    <Surface as="section" kind="frame" data-chat-card="" role="status" className="flex w-full min-w-0 flex-col rounded-xl p-1 text-xs leading-4.5">
      {/* Without a panel the buttons stand beside the description, so it stays two lines high. They are the same ones with it, so the keyboard stays on them. */}
      <div className={cn("flex min-w-0 flex-wrap items-end gap-1 pt-1.5", !shown && "pb-1")}>
        <div className="box-content flex min-w-0 flex-1 basis-48 items-start gap-2 px-2 pb-0.5">
          <Sign agent={agent} sign={sign} icon={icon} red={red} />
          <span className="flex min-w-0 flex-col">
            <span className="text-fg1 font-medium">{title}</span>
            {more && <span className="text-fg2 wrap-anywhere">{more}</span>}
          </span>
        </div>
        {shown && <Inner code={code} className="mt-0.5 basis-full">{shown}</Inner>}
        {(details || also || main || children) && (
          <span className="mr-1 ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1">
            {details && <Act tone="grey" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Less" : "Details"}</Act>}
            {details && open && alsoOpen && <ActionButton tone="grey" action={alsoOpen} />}
            {also && <ActionButton tone="grey" action={also} />}
            {children}
            {main && <ActionButton action={main} />}
          </span>
        )}
      </div>
    </Surface>
  );
}

/** One grey line in the chat for what only happened. No full stop. */
export function Said({ agent, sign, icon, red, children, more, main, words }: SignOf & {
  children: ReactNode;
  more?: ReactNode;
  /** One word in accent behind it, only when it helps. */
  main?: Action;
  /** A click shows them below: the card it was, or the agent's own words. */
  words?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const line = <>{children}{more && <span className="text-fg3"> {more}</span>}</>;
  return (
    <div data-said="" className="flex min-w-0 flex-col gap-1.5">
      <div role="status" className="text-fg2 flex min-w-0 items-start gap-2 border-y border-transparent py-0.5 text-xs leading-4.5">
        <Sign agent={agent} sign={sign} icon={icon} red={red} />
        <span className="flex min-w-0 flex-wrap items-start gap-x-1">
          {words ? (
            <Button type="button" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}
              className="text-fg2 hover:text-fg1 inline rounded-sm border-0 p-0 text-left font-normal whitespace-normal hover:bg-transparent">
              {line}<ChevronRight size={12} aria-hidden="true" className={cn("text-fg3 ml-1 inline size-3", open && "rotate-90")} />
            </Button>
          ) : <span className="min-w-0 wrap-anywhere">{line}</span>}
          {main && <span className="flex h-4.5 items-center"><ActionButton action={main} /></span>}
        </span>
      </div>
      {open && (
        <div className="flex min-w-0 gap-2">
          <span className="w-3.5 shrink-0" />
          <Surface kind="frame" className="text-fg1 min-w-0 rounded-lg px-2.5 py-1.5 text-xs leading-4.5 wrap-anywhere">{words}</Surface>
        </div>
      )}
    </div>
  );
}
