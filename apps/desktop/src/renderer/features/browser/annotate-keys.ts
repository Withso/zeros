import type { AnnotateTool } from "./annotate-region";
import { browserShortcutAllowed } from "./browser-shortcuts";

/** What a key pressed on the Browser tab's own chrome means while Annotate is
 * on. The page's picker handles these keys itself when the page has focus;
 * this covers focus on the tab around the page (its toolbar, its frame, or
 * nothing at all), so the keys work wherever the hint says they do. */
export type AnnotateKeyAction =
  | { type: "space"; held: boolean }
  | { type: "move"; direction: "up" | "down"; add: boolean }
  | { type: "tool"; tool: AnnotateTool }
  | { type: "undo" };

type AnnotateKeyEvent = Pick<
  KeyboardEvent,
  | "key"
  | "target"
  | "defaultPrevented"
  | "shiftKey"
  | "metaKey"
  | "ctrlKey"
  | "altKey"
> & { isComposing?: boolean; keyCode?: number; repeat?: boolean };

/** The drawing tools' keys while a region is on the page; ⌘Z takes back the
 * last mark. The page's picker maps the same keys. */
export const ANNOTATE_TOOL_KEYS: Readonly<Record<string, AnnotateTool>> = {
  p: "pen",
  o: "ellipse",
  r: "rect",
  a: "arrow",
};

/** Controls that answer Space themselves: pressing Space there clicks them,
 * so it must not also hold the page. */
const SPACE_CONTROLS =
  "button, a[href], select, summary, [role='button'], [role='menuitem'], [role='menuitemcheckbox'], [role='menuitemradio'], [role='switch'], [role='checkbox'], [role='radio'], [role='tab'], [role='option'], [role='link']";

/** Controls that answer ↑/↓ themselves (lists, sliders, menus). */
const ARROW_CONTROLS =
  "select, [role='listbox'], [role='menu'], [role='menubar'], [role='slider'], [role='spinbutton'], [role='radiogroup'], [role='tablist'], [role='tree'], [role='grid']";

function onTab(target: EventTarget | null, tab: Element | null): target is Element | Document {
  if (!tab || !(target instanceof Node)) return false;
  const doc = tab.ownerDocument;
  if (target === doc || target === doc.body || target === doc.documentElement) {
    return true;
  }
  return tab.contains(target);
}

/** Keydown: Space holds the page, ↑/↓ move the pick and ⇧↑/⇧↓ add the
 * parent or child; with regions on the page, P O R A pick a drawing tool and
 * ⌘Z takes back a mark. Never while typing in a text field or composing with
 * an input method (D13), never with ⌘, Ctrl or ⌥ held (but ⌘Z), and never
 * from outside the Browser tab. */
export function annotateKeyDownAction(
  event: AnnotateKeyEvent,
  tab: Element | null,
  options: { regions?: boolean } = {},
): AnnotateKeyAction | null {
  if (!browserShortcutAllowed(event) || event.keyCode === 229) return null;
  const target = event.target;
  if (!onTab(target, tab)) return null;
  const element = target instanceof Element ? target : null;
  // Rich text fields (the note) report contenteditable on an ancestor.
  if (element?.closest("[contenteditable]:not([contenteditable='false'])")) {
    return null;
  }
  if (options.regions) {
    const lower = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && lower === "z") {
      return { type: "undo" };
    }
    const tool = ANNOTATE_TOOL_KEYS[lower];
    if (
      tool &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      !event.repeat
    ) {
      return { type: "tool", tool };
    }
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.key === " ") {
    if (element?.closest(SPACE_CONTROLS)) return null;
    return { type: "space", held: true };
  }
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    if (element?.closest(ARROW_CONTROLS)) return null;
    return {
      type: "move",
      direction: event.key === "ArrowUp" ? "up" : "down",
      add: event.shiftKey,
    };
  }
  return null;
}

/** Keyup: releasing Space always lets go of the page, wherever focus went
 * in between, so a hold can never get stuck. */
export function annotateKeyUpAction(
  event: Pick<KeyboardEvent, "key">,
): AnnotateKeyAction | null {
  return event.key === " " ? { type: "space", held: false } : null;
}
