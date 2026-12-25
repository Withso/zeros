/** Runs while a text field is on its way. Letters typed by then belong in that
 * field; on the canvas they would be commands, and Backspace would delete the
 * layer. Without a field in the end they are dropped. */
export async function holdDesignTextKeys(canvas: HTMLElement | null, opening: () => Promise<void>): Promise<void> {
  let letters = "";
  const hold = (event: KeyboardEvent) => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey || (event.key.length > 1 && event.key !== "Backspace")) return;
    if (!canvas || (event.target !== document.body && !canvas.contains(event.target as Node))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    letters = event.key === "Backspace" ? letters.slice(0, -1) : letters + event.key;
  };
  window.addEventListener("keydown", hold, true);
  try {
    await opening();
    // The field stands and has the focus with the next picture.
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (letters && document.activeElement?.matches("[data-design-inline-text-editor]")) document.execCommand("insertText", false, letters);
  } finally {
    window.removeEventListener("keydown", hold, true);
  }
}
