import * as React from "react";
import { Lock } from "lucide-react";

import { controlKeyLimit, shortcutPress, shortcutWords } from "../../../shared/shortcut-keys";
import type { ShortcutState } from "../../../shared/shortcut-changes";
import { cn } from "../shared/ui/cn";
import { Button, Kbd } from "../shared/ui/primitives";
import { CommandItem } from "../shared/ui/primitives/command";
import { inputVariants } from "../shared/ui/primitives/input";
import { MessageRow, type MessageTone } from "../shared/ui/primitives/message-row";
import { isShortcutChanged, replaceText } from "./shortcut-check";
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
  // A composer's own keys only have to work there.
  if (!now?.code || row.place) return null;
  const press = shortcutPress(now), limit = controlKeyLimit(press);
  if (limit) return limit === "text" ? "Not while typing or in a terminal" : "Not in a terminal";
  // Its standard keys work there, because the menu bar has them.
  return row.menu && !press.meta ? "Not in a web page" : null;
}

function spokenRow(slots: readonly ShortcutState[], words: readonly string[] = []): string {
  const [{ row }] = slots;
  const keys = slots.map(({ now }) => (now ? shortcutWords(now.keys) : "off")).join(", ");
  return row.fixed ? `${row.label}, ${keys}. ${row.fixed}.` : `Change keys for ${row.label}, ${keys}${words.map((text) => `. ${text}`).join("")}${words.length ? "." : ""}`;
}

const Keys = ({ now }: ShortcutState) => (now
  ? <Kbd className={CHIP}>{now.keys}</Kbd>
  : <span className={cn(SMALL, "text-fg2")}>Off</span>);

export function ShortcutRow({ slots, words: more, tag, lit, canChange, editor }: {
  /** The row's sets of keys, usually one. */
  slots: readonly ShortcutState[];
  /** What to know about its keys and other rows. */
  words: readonly string[];
  /** Its group, where rows of several groups are listed together. */
  tag?: string;
  /** Under the pointer, or chosen with the arrow keys. */
  lit: boolean;
  canChange: boolean;
  editor: ReturnType<typeof useShortcutEditor>;
}) {
  const [{ row, id }] = slots;
  const { fixed } = row;
  const waiting = slots.some((slot) => slot.id === editor.wait?.id) ? editor.wait : null;
  const asked = waiting?.asked;
  const field = React.useRef<HTMLSpanElement>(null), message = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, [waiting?.id]);
  React.useEffect(() => {
    if (asked) message.current?.scrollIntoView({ block: "nearest" });
  }, [asked]);
  const limit = slots.map(limitText).find(Boolean), words = limit ? [limit, ...more] : more;
  const tabIndex = lit ? undefined : -1;
  const chip = waiting && (waiting.held || asked?.keys?.keys);
  const keysOf = (slot: ShortcutState) => (canChange && !fixed && slots.length > 1 ? (
    // Of two sets of keys, a click changes the one it hits.
    <ShortcutAction
      key={slot.id}
      tabIndex={tabIndex}
      aria-label={spokenRow([slot])}
      className="h-auto rounded-sm px-0 py-0 hover:[&_[data-slot=kbd]]:text-fg1"
      onClick={() => editor.start(slot.id)}
    >
      <Keys {...slot} />
    </ShortcutAction>
  ) : <Keys key={slot.id} {...slot} />);
  return (
    <div data-shortcut-row={row.id} data-shortcut-waiting={waiting ? "" : undefined}>
      <CommandItem
        value={row.id}
        aria-label={canChange ? spokenRow(slots, words) : undefined}
        // The search field keeps the keyboard, also where a click changes nothing.
        onMouseDown={(event) => event.preventDefault()}
        onSelect={() => { if (canChange && !fixed && !waiting) editor.start(id); }}
        // Where nothing can be changed the list is only read: no row looks as if it does something.
        className={cn("gap-2", canChange ? "data-[selected=true]:bg-[var(--selected-glass)]" : "data-[selected=true]:bg-transparent")}
      >
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="text-fg1 max-w-full shrink-0 truncate text-sm">{row.label}</span>
          {/* Cut before the name when the row gets tight. */}
          {words.length > 0 && !waiting && <span title={words.join(" · ")} className={cn(SMALL, "text-fg2 min-w-0 truncate")}>{words.join(" · ")}</span>}
        </span>
        <span className="flex h-5 shrink-0 items-center gap-2">
          {waiting ? (
            <>
              {!asked && (
                <span className="flex items-center gap-1">
                  {slots.find((slot) => slot.id === waiting.id)!.now && <ShortcutAction onClick={() => editor.turnOff(waiting.id)}>Turn off</ShortcutAction>}
                  <ShortcutAction onClick={() => editor.stop()}>Cancel</ShortcutAction>
                </span>
              )}
              {slots.map((slot) => (slot.id !== waiting.id ? keysOf(slot) : (
                <span
                  key={slot.id}
                  ref={field}
                  tabIndex={-1}
                  role="group"
                  aria-label="Press new keys. Escape cancels, Delete turns off."
                  className={cn(inputVariants({ size: "compact" }), "border-accent hover:border-accent w-36 shrink-0 items-center justify-center outline-hidden")}
                >
                  {chip ? <Kbd className={CHIP}>{chip}</Kbd> : <span className={cn(SMALL, "text-fg3")}>Press new keys</span>}
                </span>
              )))}
            </>
          ) : (
            <>
              {slots.filter(isShortcutChanged).map(({ id, change, now, standard }) => (
                <React.Fragment key={id}>
                  <span className={cn(SMALL, "text-fg2")}>Was {now ? standard : change?.keys ?? standard}</span>
                  {now
                    ? <ShortcutAction tabIndex={tabIndex} onClick={() => editor.reset(id)}>Reset</ShortcutAction>
                    : <ShortcutAction tabIndex={tabIndex} onClick={() => editor.turnOn(id)}>Turn on</ShortcutAction>}
                </React.Fragment>
              ))}
              {canChange && lit && (fixed
                ? <span className={cn(SMALL, "text-fg2")}>{fixed}</span>
                : <span className="text-fg1 text-xs font-medium whitespace-nowrap">Change</span>)}
              {tag && <span className="text-3xxs text-fg2 shrink-0 rounded-sm bg-[var(--selected-glass)] px-1.5 py-px font-medium">{tag}</span>}
              {canChange && fixed && <Lock className="text-fg2 size-3" aria-hidden />}
              <span className="flex items-center gap-1">{slots.map(keysOf)}</span>
            </>
          )}
        </span>
      </CommandItem>
      {asked && (
        <ShortcutMessage ref={message} role="alert" tone="warning" className="px-2" text={asked.text}>
          {asked.owner && !asked.owner.row.fixed && (
            <ShortcutAction variant="secondary" aria-label={replaceText(asked.owner)} onClick={editor.replace}>Replace</ShortcutAction>
          )}
          {!asked.keys && <ShortcutAction onClick={() => void editor.openSettings()}>Open System Settings</ShortcutAction>}
          <ShortcutAction onClick={() => editor.stop()}>Cancel</ShortcutAction>
        </ShortcutMessage>
      )}
    </div>
  );
}
