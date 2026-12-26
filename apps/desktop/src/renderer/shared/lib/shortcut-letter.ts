type LayoutMap = Pick<ReadonlyMap<string, string>, "get">;
type LayoutKeyboard = {
  getLayoutMap(): Promise<LayoutMap>;
};

const LATIN_LETTER = /^[a-z]$/i;
const SINGLE_UNICODE_LETTER = /^\p{L}$/u;

export function matchesShortcutLetter(event: Pick<KeyboardEvent, "key" | "code">, letter: string): boolean {
  return LATIN_LETTER.test(event.key)
    ? event.key.toLowerCase() === letter
    : SINGLE_UNICODE_LETTER.test(event.key) && event.code === `Key${letter.toUpperCase()}`;
}

/** The full stop of the layout, or its physical key where that types a letter (Russian ю). */
export function matchesShortcutPeriod(event: Pick<KeyboardEvent, "key" | "code">): boolean {
  return event.key === "." ||
    (event.code === "Period" && SINGLE_UNICODE_LETTER.test(event.key) && !LATIN_LETTER.test(event.key));
}

const layoutByEvent = new WeakMap<KeyboardEvent, { map: Promise<LayoutMap>; handled: boolean }>();

export function handleShortcutLetter(
  event: KeyboardEvent,
  letter: string,
  action: () => void,
  signal?: AbortSignal,
): void {
  let layout = layoutByEvent.get(event);
  if ((event.defaultPrevented && !layout) || event.isComposing || signal?.aborted) return;
  if (!event.altKey || LATIN_LETTER.test(event.key)) {
    if (matchesShortcutLetter(event, letter)) {
      event.preventDefault();
      action();
    }
    return;
  }
  if (event.key.length !== 1 && event.key !== "Dead" && event.key !== "Unidentified") return;
  const keyboard = (navigator as Navigator & { keyboard?: LayoutKeyboard }).keyboard;
  if (!keyboard?.getLayoutMap) return;

  // Electron can deliver the first Option chord after a layout switch without
  // a modifier keydown. Read the current layout for this event.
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
    if (key !== undefined && matchesShortcutLetter({ key, code: event.code }, letter)) {
      pending.handled = true;
      action();
    }
  }, () => {});
}
