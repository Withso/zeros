/** What a paired computer runs commands with, as its terminal and the app both say it. */
export const MACHINE_SYSTEMS = { darwin: "macOS (POSIX shell)", linux: "Linux (POSIX shell)", win32: "Windows (PowerShell)" } as const;

/** Bidirectional controls, which could reorder the line a text is shown in. */
const BIDI = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]);
/** Server-supplied text exactly as it is, with C0 and C1 controls (so every ANSI and OSC sequence), DEL, line and
 * paragraph separators and bidirectional controls made visible as \uXXXX, so nothing can repaint or reorder what a
 * person reads before they decide. `lines` keeps line breaks and tabs, where the surface lays them out itself. */
export function shownText(text: string, lines = false): string {
  return [...text].map(character => {
    const code = character.charCodeAt(0);
    if (lines && (code === 9 || code === 10)) return character;
    return code < 32 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || BIDI.has(code)
      ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }).join("");
}
