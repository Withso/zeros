import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { Terminal } from "@xterm/xterm";
import { useLayoutEffect, type RefObject } from "react";
import { useCodeFontRevision } from "../../shared/theme/code-font";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { resolveTokenValue } from "../../shared/theme/resolve-tokens";
import "./terminal-symbols-font.css";

/** Bundled prompt-theme icons. Last, so every earlier font keeps its glyphs. */
export const TERMINAL_SYMBOLS_FONT_FAMILY = "Symbols Nerd Font Mono";

export function terminalFontFamily() {
  return `${resolveTokenValue("--code-stack") ?? "monospace"}, '${TERMINAL_SYMBOLS_FONT_FAMILY}'`;
}

export function useTerminalFont(
  terminal: RefObject<Terminal | null>,
  scheduler: RefObject<{ flush(): void } | null>,
  visible: boolean,
) {
  const revision = useCodeFontRevision();
  const theme = useAppThemeRevision();
  useLayoutEffect(() => {
    const term = terminal.current;
    if (!term || !visible) return;
    const family = terminalFontFamily();
    if (term.options.fontFamily === family) return;
    // Changing the option clears xterm's glyph cache and measures the new cells.
    term.options.fontFamily = family;
    term.refresh(0, term.rows - 1);
    scheduler.current?.flush();
  }, [revision, theme, visible, terminal, scheduler]);
}

/** A Powerline separator: inside the symbols face's unicode-range, which the
 *  default sample (a space) is not. */
const SYMBOLS_SAMPLE = "\uE0B0";

/** Emoji and other wide characters take two cells, matching the shell's
 *  wcwidth, so the text after them stays in place. */
export function enableUnicode11Widths(term: Terminal): void {
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
}

/** Loads both terminal web fonts. Resolves true only when the symbols face
 *  became ready after the call, so widths xterm already measured may be stale. */
export function loadTerminalFonts(fonts: FontFaceSet, sizePx: number): Promise<boolean> {
  const symbols = `${sizePx}px "${TERMINAL_SYMBOLS_FONT_FAMILY}"`;
  const symbolsReady = () => {
    try {
      return fonts.check(symbols, SYMBOLS_SAMPLE);
    } catch {
      return false;
    }
  };
  const readyBefore = symbolsReady();
  return Promise.all([
    fonts.load(`${sizePx}px "Geist Mono Variable"`).catch(() => []),
    fonts.load(symbols, SYMBOLS_SAMPLE).catch(() => []),
  ]).then(() => !readyBefore && symbolsReady());
}

/** xterm's DOM renderer caches each glyph's width per font family and clears
 *  the cache only when that option changes, so a fallback face that loads
 *  later would keep its placeholder width. An equivalent family clears it. */
export function remeasureTerminalGlyphs(term: Pick<Terminal, "options">): void {
  const family = term.options.fontFamily ?? terminalFontFamily();
  term.options.fontFamily = `${family} `;
  term.options.fontFamily = family;
}
