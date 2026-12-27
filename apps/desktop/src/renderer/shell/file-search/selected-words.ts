// What ⇧⌘F starts with: the words that are selected where the person works, or
// all of what is typed in a field that looks for names (data-search-words).

const MAX_LENGTH = 200;
/** A terminal draws its text and its selection itself. */
const terminals = new WeakMap<Element, () => string>();

export function offerTerminalSelection(terminal: Element, read: () => string): () => void {
  terminals.set(terminal, read);
  return () => { terminals.delete(terminal); };
}

/** The selected text when it is a few words on one line. */
export function selectedWords(): string | undefined {
  // A Browser page has the keyboard: what is selected here is from before.
  if (!document.hasFocus()) return undefined;
  const text = readSelection().replace(/[\u200b\ufeff]/g, "").trim();
  return text && text.length <= MAX_LENGTH && !/[\r\n]/.test(text) ? text : undefined;
}

function readSelection(): string {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  // The page of a Browser tab has the keyboard: what is selected around it is from before.
  if (focused instanceof HTMLIFrameElement) return "";
  const terminal = focused?.closest(".xterm");
  if (terminal) return terminals.get(terminal)?.() ?? "";
  if (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) {
    const { type, value, selectionStart, selectionEnd, dataset } = focused;
    if (dataset.searchWords !== undefined) return value;
    return type === "password" ? "" : value.slice(selectionStart ?? 0, selectionEnd ?? 0);
  }
  const text = document.getSelection()?.toString();
  if (text) return text;
  // One inside a drawn diff is known only to the diff.
  for (const { shadowRoot } of document.querySelectorAll("diffs-container")) {
    const inside = (shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null)?.getSelection?.()?.toString();
    if (inside) return inside;
  }
  return "";
}
