import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { cn } from "../../shared/ui/cn";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { isUsableTerminalDimensions } from "./terminal-dimensions";
import { createTerminalResizeScheduler } from "./terminal-resize-scheduler";
import { terminalFontFamily, useTerminalFont, loadTerminalFonts, remeasureTerminalGlyphs } from "./terminal-glyphs";
import { TerminalAddToChat } from "./terminal-add-to-chat";
import { trackTerminalOutput } from "./terminal-chat-output";
import { useTerminalFind } from "./terminal-find";

/** Resolve a CSS token to a concrete color (xterm can't read CSS vars). Returns
 *  undefined when unavailable so xterm falls back to its built-in default. */
function resolveToken(token: string): string | undefined {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue(token).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Before a log whose first lines are gone. */
export const CUT = "…\r\n";

export interface LogTerminalHandle {
  /** The whole log as it is now. Only what an earlier one lacks is written; a different log starts afresh. */
  show(log: string): void;
  reset(): void;
}

/** The read-only terminal of a script's log: Setup, and a run on another computer. `sessionId`: the run whose output a chat can take. */
export const LogTerminal = forwardRef<LogTerminalHandle, { visible: boolean; shown: boolean; sessionId?: string }>(function LogTerminal({ visible, shown, sessionId }, ref) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const [term, setTerm] = useState<XTerm | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const find = useTerminalFind(xtermRef, visible, !shown);
  const resizeSchedulerRef = useRef<ReturnType<typeof createTerminalResizeScheduler> | null>(null);
  // The exact rendered prefix: a hidden rerun can replace the full log
  // without this view ever seeing the empty one in between.
  const rendered = useRef("");
  useImperativeHandle(ref, () => {
    const reset = () => {
      xtermRef.current?.reset();
      rendered.current = "";
    };
    return {
      reset,
      show(log) {
        if (!xtermRef.current) return;
        if (!log.startsWith(rendered.current)) {
          // A long log loses its oldest lines. What is on screen stays, so someone reading back keeps their place.
          const old = rendered.current.indexOf(log.slice(CUT.length, CUT.length + 200), CUT.length);
          if (log.startsWith(CUT) && old >= 0 && log.startsWith(rendered.current.slice(old), CUT.length)) {
            xtermRef.current.write(log.slice(CUT.length + rendered.current.length - old));
            rendered.current = log;
            return;
          }
          reset();
        }
        if (log.length === rendered.current.length) return;
        xtermRef.current.write(log.slice(rendered.current.length));
        rendered.current = log;
      },
    };
  }, []);

  // Mount the xterm once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new XTerm({
      fontFamily: terminalFontFamily(),
      fontSize: 12,
      // Same rationale as terminal-session-view: scrollback is resident
      // memory per mounted terminal; setup logs rarely need more than a
      // couple thousand lines of history.
      scrollback: 2_000,
      disableStdin: true, // read-only log
      cursorStyle: "underline",
      cursorBlink: false,
      // Here a script writes to a TTY and its lines end in CRLF, which this leaves as they are.
      // On another computer it writes to a pipe, and a bare LF would start each line under the end of the last.
      convertEol: true,
      theme: {
        background: resolveToken("--bg1"),
        foreground: resolveToken("--fg1"),
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    xtermRef.current = term;
    setTerm(term);
    const doFit = () => {
      if (!visibleRef.current) return;
      const proposed = fit.proposeDimensions();
      if (
        !isUsableTerminalDimensions(proposed) ||
        (proposed.cols === term.cols && proposed.rows === term.rows)
      ) {
        return;
      }
      try {
        fit.fit();
      } catch {
        /* not yet sized */
      }
    };
    doFit();
    // A fit reflows the whole scrollback, so it waits for the size to settle, as the shells do.
    const scheduler = createTerminalResizeScheduler(doFit);
    resizeSchedulerRef.current = scheduler;
    if (document.fonts) {
      void loadTerminalFonts(document.fonts, 12).then(arrived => {
        if (xtermRef.current !== term || !visibleRef.current) return;
        if (arrived) remeasureTerminalGlyphs(term);
        scheduler.flush();
      });
    }
    const ro = new ResizeObserver(() => {
      if (visibleRef.current) scheduler.request();
    });
    ro.observe(host);
    return () => {
      ro.disconnect();
      scheduler.dispose();
      if (resizeSchedulerRef.current === scheduler) {
        resizeSchedulerRef.current = null;
      }
      term.dispose();
      xtermRef.current = null;
      rendered.current = "";
    };
  }, []);

  useEffect(() => sessionId && term ? trackTerminalOutput(sessionId, term) : undefined, [sessionId, term]);
  useTerminalFont(xtermRef, resizeSchedulerRef, visible);

  // Marks the scheduler dirty when a collapsed panel is dragged open, so there
  // is one exact fit even if ResizeObserver coalesces the change away.
  useEffect(() => {
    if (visible) resizeSchedulerRef.current?.flush();
  }, [visible]);

  // xterm holds concrete colors, not CSS vars. A layout effect re-resolves them
  // before paint: the theme is already live, and a later frame would flash the old background.
  const themeRevision = useAppThemeRevision();
  useLayoutEffect(() => {
    const term = xtermRef.current;
    if (!term) return;
    term.options.theme = {
      background: resolveToken("--bg1"),
      foreground: resolveToken("--fg1"),
    };
    try {
      term.refresh(0, Math.max(0, term.rows - 1));
    } catch {
      /* not laid out yet — the mount effect paints the initial theme */
    }
  }, [themeRevision]);

  return (
    // FitAddon reads width/height from xterm's immediate parent but only
    // subtracts padding from xterm's own element. Under the app-wide
    // border-box sizing, host padding is included in those dimensions,
    // so it lives here and the measured child is the exact content area.
    <div className="size-full min-h-0 min-w-0 overflow-hidden px-2 py-1">
      <div className="relative size-full min-h-0 min-w-0">
        <div className={cn("size-full min-h-0 min-w-0", !shown && "opacity-0")}>
          <div ref={hostRef} className="size-full min-h-0 min-w-0 overflow-hidden" />
        </div>
        {find.bar}
        {sessionId && <TerminalAddToChat term={term} sessionId={sessionId} active={visible} finding={find.open} />}
      </div>
    </div>
  );
});
