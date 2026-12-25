/** Runs while a text field is on its way. Letters typed by then belong in that
 * field; on the canvas they would be commands, and Backspace or Delete would
 * delete the layer. Without a field in the end they are dropped. */
export async function holdDesignTextKeys(canvas: HTMLElement | null, opening: () => Promise<boolean>): Promise<void> {
  let letters = "";
  const hold = (event: KeyboardEvent) => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey || (event.key.length > 1 && event.key !== "Backspace" && event.key !== "Delete")) return;
    if (!canvas || (event.target !== document.body && !canvas.contains(event.target as Node))) return;
    // A field of its own, such as a frame's name.
    if ((event.target as Element).closest("input, textarea")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Backspace") letters = letters.slice(0, -1);
    else if (event.key !== "Delete") letters += event.key;
  };
  window.addEventListener("keydown", hold, true);
  try {
    if (!await opening()) return;
    // The field stands and has the focus with one of the next pictures.
    const ready = () => document.activeElement?.matches("[data-design-inline-text-editor]");
    for (let pictures = 0; pictures < 30 && !ready(); pictures++) await new Promise((resolve) => requestAnimationFrame(resolve));
    if (letters && ready()) document.execCommand("insertText", false, letters);
  } finally {
    window.removeEventListener("keydown", hold, true);
  }
}
