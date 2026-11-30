type LayoutMap = Pick<ReadonlyMap<string, string>, "get">;
type LayoutKeyboard = {
  getLayoutMap(): Promise<LayoutMap>;
};

export function matchesShortcutLetter(event: Pick<KeyboardEvent, "key">, letter: string): boolean {
  return event.key.toLowerCase() === letter;
}

const layoutByEvent = new WeakMap<KeyboardEvent, Promise<LayoutMap>>();

export function handleShortcutLetter(
  event: KeyboardEvent,
  letter: string,
  action: () => void,
  signal?: AbortSignal,
): void {
  if (event.defaultPrevented || event.isComposing || signal?.aborted) return;
  if (matchesShortcutLetter(event, letter)) {
    event.preventDefault();
    action();
    return;
  }
  if (!event.altKey || /^[a-z]$/i.test(event.key) ||
      (event.key.length !== 1 && event.key !== "Dead" && event.key !== "Unidentified")) return;
  const keyboard = (navigator as Navigator & { keyboard?: LayoutKeyboard }).keyboard;
  if (!keyboard?.getLayoutMap) return;

  // Electron can deliver the first Option chord after a layout switch without
  // a modifier keydown. Read the current layout for this event.
  let layout = layoutByEvent.get(event);
  if (!layout) {
    layout = keyboard.getLayoutMap();
    layoutByEvent.set(event, layout);
  }
  const focused = document.activeElement;
  void layout.then((map) => {
    if (signal?.aborted || event.defaultPrevented || focused !== document.activeElement) return;
    if (map.get(event.code)?.toLowerCase() === letter) action();
  }, () => {});
}
