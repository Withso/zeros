let fields = 0;
export const designTextKeysHeld = (): boolean => fields > 0;

let earlier: Promise<unknown> = Promise.resolve();
/** The Escape that a field gets late isn't one for the field after it. */
let leaving = false;
const MOVES = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

/** Runs while a text field is on its way. Letters typed by then belong in that
 * field; on the canvas they would be commands, and Backspace or Delete would
 * delete the layer. Without a field in the end they are dropped. Escape ends
 * the typing as it does in the field, and the keys after it aren't for this
 * one. The answer comes once the field has the letters. */
export function holdDesignTextKeys(canvas: HTMLElement | null, opening: () => Promise<boolean>): Promise<void> {
  let letters = "", ended = false;
  const hold = (event: KeyboardEvent) => {
    if (ended || leaving || event.isComposing || event.altKey) return;
    if (!canvas || (event.target !== document.body && !canvas.contains(event.target as Node))) return;
    // A field of its own, such as a frame's name.
    if ((event.target as Element).closest("input, textarea")) return;
    if (event.metaKey || event.ctrlKey) {
      if (event.key.toLowerCase() !== "z") return;
      // In a field it takes back what was typed there.
      if (!event.shiftKey) letters = "";
    } else if (event.key === "Escape") ended = true;
    else if (event.key === "Backspace") letters = letters.slice(0, -1);
    else if (event.key === "Enter") letters += event.repeat ? "" : "\n";
    else if (event.key.length === 1) letters += event.key;
    else if (event.key !== "Delete" && !MOVES.has(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  window.addEventListener("keydown", hold, true);
  fields++;
  const run = async () => {
    if (!await opening()) return;
    // At once when the field gets the focus: the next key would come first.
    const field = () => document.activeElement?.closest("[data-design-inline-text-editor]");
    if (!field()) await new Promise<void>((resolve) => {
      const look = () => { if (field()) stop(); };
      const stop = () => { window.removeEventListener("focusin", look, true); clearTimeout(late); resolve(); };
      const late = setTimeout(stop, 500);
      window.addEventListener("focusin", look, true);
    });
    if (!field()) return;
    for (const [index, line] of letters.split("\n").entries()) {
      if (index) document.execCommand("insertLineBreak");
      if (line) document.execCommand("insertText", false, line);
    }
    leaving = ended;
    if (ended) field()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    leaving = false;
  };
  // One field after the other, when Enter follows Escape at once.
  const done = earlier.then(run).finally(() => {
    window.removeEventListener("keydown", hold, true);
    fields--;
  });
  earlier = done.catch(() => {});
  return done;
}
