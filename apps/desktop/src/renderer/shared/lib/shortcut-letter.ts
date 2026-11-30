type LayoutMap = Pick<ReadonlyMap<string, string>, "get">;
type LayoutKeyboard = {
  getLayoutMap(): Promise<LayoutMap>;
  addEventListener?: EventTarget["addEventListener"];
};

const keyboard = typeof navigator === "undefined"
  ? undefined
  : (navigator as Navigator & { keyboard?: LayoutKeyboard }).keyboard;
let layout: LayoutMap | undefined;
let refreshing = false;

function refreshLayout() {
  if (!keyboard || refreshing) return;
  refreshing = true;
  void keyboard.getLayoutMap().then(
    (next) => { layout = next; },
    () => { layout = undefined; },
  ).finally(() => { refreshing = false; });
}

if (keyboard && typeof window !== "undefined") {
  refreshLayout();
  // Electron's Keyboard can expose getLayoutMap without being an EventTarget.
  keyboard.addEventListener?.("layoutchange", refreshLayout);
  window.addEventListener("focus", refreshLayout);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Alt" || (event.key === "Meta" && event.altKey)) refreshLayout();
  }, true);
}

/** Option can emit a symbol or dead key on macOS. Resolve it through the
 * active layout's unmodified mapping, never a QWERTY position. */
export function matchesShortcutLetter(
  event: Pick<KeyboardEvent, "key" | "code" | "altKey">,
  letter: string,
): boolean {
  const key = event.key.toLowerCase();
  if (/^[a-z]$/.test(key)) return key === letter;
  return event.altKey && layout?.get(event.code)?.toLowerCase() === letter;
}
