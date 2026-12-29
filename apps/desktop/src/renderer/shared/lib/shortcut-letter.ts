import { matchesShortcutLetter, matchesShortcutPeriod, optionHidesLetter } from "../../../../shared/shortcut-keys";

export { matchesShortcutLetter, matchesShortcutPeriod };

type LayoutMap = Pick<ReadonlyMap<string, string>, "get">;
type LayoutKeyboard = {
  getLayoutMap(): Promise<LayoutMap>;
};

const layoutByEvent = new WeakMap<KeyboardEvent, { map: Promise<LayoutMap>; handled: boolean }>();

/** Something else has taken the press. Reading the layout for it does not count:
 * several listeners share that claim, and the key may be none of theirs. */
export function shortcutPressTaken(event: KeyboardEvent): boolean {
  return event.defaultPrevented && !layoutByEvent.has(event);
}

const layoutKeyboard = () => (navigator as Navigator & { keyboard?: LayoutKeyboard }).keyboard;

/** What each key types by itself, or undefined where the layout can't be read. */
export async function readLayoutKeys(): Promise<LayoutMap | undefined> {
  return layoutKeyboard()?.getLayoutMap?.().catch(() => undefined);
}

export async function readLayoutKey(code: string): Promise<string | undefined> {
  return (await readLayoutKeys())?.get(code);
}

/** Runs `action` when `matches` accepts what the key types without Option. */
export function handleLayoutKey(
  event: KeyboardEvent,
  matches: (key: string) => boolean,
  action: () => void,
  signal?: AbortSignal,
): void {
  if (shortcutPressTaken(event) || event.isComposing || signal?.aborted) return;
  const keyboard = layoutKeyboard();
  if (!keyboard?.getLayoutMap) return;

  // Electron can deliver the first Option chord after a layout switch without
  // a modifier keydown. Read the current layout for this event.
  let layout = layoutByEvent.get(event);
  if (!layout) {
    // The native default runs when dispatch ends, before the layout resolves.
    // Other shortcut listeners may share this claim and check the same map.
    event.preventDefault();
    layout = { map: keyboard.getLayoutMap(), handled: false };
    layoutByEvent.set(event, layout);
  }
  const pending = layout;
  const focused = document.activeElement;
  void pending.map.then((map) => {
    if (signal?.aborted || pending.handled || focused !== document.activeElement) return;
    const key = map.get(event.code);
    if (key !== undefined && matches(key)) {
      pending.handled = true;
      action();
    }
  }, () => {});
}

export function handleShortcutLetter(
  event: KeyboardEvent,
  letter: string,
  action: () => void,
  signal?: AbortSignal,
): void {
  if (optionHidesLetter({ key: event.key, alt: event.altKey })) {
    handleLayoutKey(event, (key) => matchesShortcutLetter({ key, code: event.code }, letter), action, signal);
    return;
  }
  if (shortcutPressTaken(event) || event.isComposing || signal?.aborted) return;
  if (matchesShortcutLetter(event, letter)) {
    event.preventDefault();
    action();
  }
}
