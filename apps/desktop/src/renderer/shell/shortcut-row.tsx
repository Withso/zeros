import * as React from "react";
import { Lock } from "lucide-react";

import { controlKeyLimit, shortcutPress, shortcutWords } from "../../../shared/shortcut-keys";
import type { ShortcutState } from "../../../shared/shortcut-changes";
import { shortcutFixedReason } from "../../../shared/shortcut-table";
import { cn } from "../shared/ui/cn";
import { Button, Kbd } from "../shared/ui/primitives";
import { CommandItem } from "../shared/ui/primitives/command";
import { inputVariants } from "../shared/ui/primitives/input";
import { MessageRow, type MessageTone } from "../shared/ui/primitives/message-row";
import { shortcutName } from "./shortcut-check";
import type { useShortcutEditor } from "./use-shortcut-editor";

const SMALL = "text-3xxs leading-4 whitespace-nowrap";
/** Chips share the tabs' translucent wash, so they stay glassy on the frosted panel. */
const CHIP = "border-transparent bg-[var(--selected-glass)]";

/** A button of a row or of its message. The search field keeps the keyboard when it is clicked. */
export function ShortcutAction({ onClick, className, ...props }: React.ComponentProps<typeof Button>) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      className={cn("text-fg1", className)}
      onPointerDown={(event) => event.preventDefault()}
      // The row under it would start a change.
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.stopPropagation();
      }}
      {...props}
    />
  );
}

/** Zeros' message row with buttons beside it: MessageRow dims its own, and a choice should not look off. */
export const ShortcutMessage = React.forwardRef<HTMLDivElement, {
  tone: MessageTone;
  role?: "alert";
  className?: string;
  text: string;
  children?: React.ReactNode;
}>(({ tone, role, className, text, children }, ref) => (
  <div ref={ref} className={cn("flex items-center gap-2", className)}>
    <MessageRow flush role={role} tone={tone} className="min-w-0 flex-1">{text}</MessageRow>
    {children && <div className="flex shrink-0 items-center gap-1">{children}</div>}
  </div>
));
ShortcutMessage.displayName = "ShortcutMessage";

/** Where the person's keys stand down, said after the name. */
function limitText({ now, row }: ShortcutState): string | null {
  if (!now?.code) return null;
  const press = shortcutPress(now), limit = controlKeyLimit(press);
  if (limit) return limit === "text" ? "Not while typing or in a terminal" : "Not in a terminal";
  // Its standard keys work there, because the menu bar has them.
  return row.menu && !press.meta ? "Not in a web page" : null;
}

function spokenRow(slots: readonly ShortcutState[], fixed: string | null, limit: string | null): string {
  const [{ row }] = slots;
  const keys = slots.map(({ now }) => (now ? shortcutWords(now.keys) : "off")).join(", ");
  return fixed ? `${row.label}, ${keys}. ${fixed}.` : `Change keys for ${row.label}, ${keys}${limit ? `. ${limit}.` : ""}`;
}

export function ShortcutRow({ slots, tag, lit, canChange, editor }: {
  /** The row's sets of keys, usually one. */
  slots: readonly ShortcutState[];
  /** Its group, where rows of several groups are listed together. */
  tag?: string;
  /** Under the pointer, or chosen with the arrow keys. */
  lit: boolean;
  canChange: boolean;
  editor: ReturnType<typeof useShortcutEditor>;
}) {
  const [slot] = slots, { row, change, now, standard, id } = slot;
  const fixed = shortcutFixedReason(row);
  const waiting = editor.wait?.id === id ? editor.wait : null;
  const asked = waiting?.asked;
  const field = React.useRef<HTMLSpanElement>(null), message = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (waiting) field.current?.focus({ preventScroll: true });
  }, [!waiting]); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => {
    if (asked) message.current?.scrollIntoView({ block: "nearest" });
  }, [asked]);
  const limit = limitText(slot);
  const tabIndex = lit ? undefined : -1;
  const chip = waiting && (waiting.held || asked?.keys.keys);
  return (
    <div data-shortcut-row={row.id} data-shortcut-waiting={waiting ? "" : undefined}>
      <CommandItem
        value={row.id}
        aria-label={canChange ? spokenRow(slots, fixed, limit) : undefined}
        // The search field keeps the keyboard, also where a click changes nothing.
        onMouseDown={(event) => event.preventDefault()}
        onSelect={() => { if (canChange && !fixed && !waiting) editor.start(id); }}
        // Where nothing can be changed the list is only read: no row looks as if it does something.
        className={cn("gap-2", canChange ? "data-[selected=true]:bg-[var(--selected-glass)]" : "data-[selected=true]:bg-transparent")}
      >
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="text-fg1 shrink-0 text-sm">{row.label}</span>
          {limit && !waiting && <span className={cn(SMALL, "text-fg2 min-w-0 truncate")}>{limit}</span>}
        </span>
        <span className="flex h-5 shrink-0 items-center gap-2">
          {waiting ? (
            <>
              {!asked && (
                <span className="flex items-center gap-1">
                  {now && <ShortcutAction onClick={() => editor.turnOff(id)}>Turn off</ShortcutAction>}
                  <ShortcutAction onClick={() => editor.stop()}>Cancel</ShortcutAction>
                </span>
              )}
              <span
                ref={field}
                tabIndex={-1}
                role="group"
                aria-label="Press new keys. Escape cancels, Delete turns off."
                className={cn(inputVariants({ size: "compact" }), "border-accent hover:border-accent w-36 shrink-0 items-center justify-center outline-hidden")}
              >
                {chip ? <Kbd className={CHIP}>{chip}</Kbd> : <span className={cn(SMALL, "text-fg3")}>Press new keys</span>}
              </span>
            </>
          ) : (
            <>
              {(change || !now) && (
                <>
                  <span className={cn(SMALL, "text-fg2")}>Was {now ? standard : change?.keys ?? standard}</span>
                  {now
                    ? <ShortcutAction tabIndex={tabIndex} onClick={() => editor.reset(id)}>Reset</ShortcutAction>
                    : <ShortcutAction tabIndex={tabIndex} onClick={() => editor.turnOn(id)}>Turn on</ShortcutAction>}
                </>
              )}
              {canChange && lit && (fixed
                ? <span className={cn(SMALL, "text-fg2")}>{fixed}</span>
                : <span className="text-fg1 text-xs font-medium whitespace-nowrap">Change</span>)}
              {tag && <span className="text-3xxs text-fg2 shrink-0 rounded-sm bg-[var(--selected-glass)] px-1.5 py-px font-medium">{tag}</span>}
              {canChange && fixed && <Lock className="text-fg2 size-3" aria-hidden />}
              {now
                ? <span className="flex items-center gap-1">{slots.map((set) => set.now && <Kbd key={set.id} className={CHIP}>{set.now.keys}</Kbd>)}</span>
                : <span className={cn(SMALL, "text-fg2")}>Off</span>}
            </>
          )}
        </span>
      </CommandItem>
      {asked && (
        <ShortcutMessage ref={message} role="alert" tone="warning" className="px-2" text={asked.text}>
          {asked.owner && !shortcutFixedReason(asked.owner.row) && (
            <ShortcutAction variant="secondary" aria-label={`Replace. ${shortcutName(asked.owner.row)} will be off.`} onClick={editor.replace}>Replace</ShortcutAction>
          )}
          <ShortcutAction onClick={() => editor.stop()}>Cancel</ShortcutAction>
        </ShortcutMessage>
      )}
    </div>
  );
}
