import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import "@xterm/xterm/css/xterm.css";
import { ptyResize } from "../../platform/pty";
import { resolveCodeTheme } from "../../shared/theme/code-themes";
import { useAppearance } from "../../shared/theme/provider";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { cn } from "../../shared/ui/cn";
import { ensureThemeColors, getThemeColorsSync } from "../agent/renderers/syntax";
import { LinkDestination } from "../../shell/terminal/link-destination";
import { CUT } from "../../shell/terminal/log-terminal";
import { isUsableTerminalDimensions } from "../../shell/terminal/terminal-dimensions";
import { enableUnicode11Widths, loadTerminalFonts, remeasureTerminalGlyphs, terminalFontFamily, useTerminalFont } from "../../shell/terminal/terminal-glyphs";
import { activateTerminalLink, terminalLinksAt } from "../../shell/terminal/terminal-links";
import { createTerminalResizeScheduler } from "../../shell/terminal/terminal-resize-scheduler";
import { resolveTerminalTheme } from "../../shell/terminal/terminal-session-view";
import { WheelLineAccumulator } from "../../shell/terminal/wheel-scroll";
import { isActiveRun, type CommandRun, type CommandRunOutput } from "./command-runs";
import { RUN_FONT_SIZE } from "./run-size";

/** More than this between two frames isn't worth drawing: the view starts over with what is kept. */
const BEHIND = 256 * 1024;
/** A program that had the whole screen and is over: what was there before it comes back. */
const LEAVE = "\x1b[?1049l";
const SCROLL_KEYS: Record<string, (term: Terminal) => void> = {
  ArrowUp: term => term.scrollLines(-1), ArrowDown: term => term.scrollLines(1),
  PageUp: term => term.scrollPages(-1), PageDown: term => term.scrollPages(1),
  Home: term => term.scrollToTop(), End: term => term.scrollToBottom(),
};

/** How many of the screen's rows have something on them. */
function usedRows(term: Terminal): number {
  const { baseY, cursorX, cursorY, getLine } = term.buffer.active;
  if (baseY) return term.rows;
  let used = cursorY + (cursorX ? 1 : 0);
  for (let row = term.rows; row > used; row--) if (getLine.call(term.buffer.active, row - 1)?.translateToString(true)) used = row;
  return used;
}

const BoxLine = ({ children }: { children: string }) => <div className="text-fg3 px-4 py-2 text-xs">{children}</div>;
export const WaitingForOutput = () => <BoxLine>Waiting for output…</BoxLine>;

/** A command's output as the terminal shows it, as tall as what was printed. Only for a box that is on the screen. */
export function RunOutput({ run, output }: { run: CommandRun; output: CommandRunOutput }) {
  const host = useRef<HTMLDivElement>(null), terminal = useRef<Terminal | null>(null), scheduler = useRef<ReturnType<typeof createTerminalResizeScheduler> | null>(null);
  const [height, setHeight] = useState(output.height), [fullScreen, setFullScreen] = useState(false), [link, setLink] = useState<string | null>(null);
  const latest = useRef(run), finish = useRef(() => {});
  latest.current = run;
  const { cwd, size } = run;

  useLayoutEffect(() => {
    const at = host.current;
    if (!at) return;
    const term = new Terminal({
      fontFamily: terminalFontFamily(), fontSize: RUN_FONT_SIZE, cols: size.cols, rows: size.rows, scrollback: 5_000, disableStdin: true,
      cursorBlink: false, cursorInactiveStyle: "none", cursorStyle: "bar", cursorWidth: 1, allowProposedApi: true, theme: resolveTerminalTheme(),
      linkHandler: { activate: (event, text) => activateTerminalLink(cwd, event, text), hover: (_event, url) => setLink(normalizeExternalHttpUrl(url)), leave: () => setLink(null) },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    enableUnicode11Widths(term);
    term.open(at);
    terminal.current = term;
    const links = term.registerLinkProvider({ provideLinks: (line, callback) => callback(terminalLinksAt(term, line, cwd)) });
    term.attachCustomKeyEventHandler(event => {
      const scroll = event.type === "keydown" && !event.metaKey && !event.ctrlKey && !event.altKey ? SCROLL_KEYS[event.key] : undefined;
      if (scroll && term.buffer.active.baseY) { scroll(term); event.preventDefault(); }
      return false;
    });
    const wheel = new WheelLineAccumulator();
    const onWheel = (event: WheelEvent) => {
      const { viewportY, baseY } = term.buffer.active;
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
      // At either end the chat scrolls on.
      if (event.deltaY < 0 ? viewportY === 0 : viewportY >= baseY) return wheel.reset();
      const lines = wheel.lines(event, term.rows);
      if (lines) term.scrollLines(lines);
      event.preventDefault();
      event.stopPropagation();
    };
    at.addEventListener("wheel", onWheel, { capture: true, passive: false });

    const measure = () => {
      const cell = at.querySelector<HTMLElement>(".xterm-screen")?.offsetHeight;
      // It never gets shorter: a progress line that is drawn again would make the chat jump.
      output.rows = Math.max(output.rows, term.buffer.active.type === "normal" ? usedRows(term) : 0);
      if (cell) setHeight(output.height = Math.ceil(output.rows * cell / term.rows));
      setFullScreen(term.buffer.active.type === "alternate");
    };
    const settle = () => {
      if (!isActiveRun(latest.current) && term.buffer.active.type === "alternate") term.write(LEAVE, measure);
      else measure();
    };
    let pending: string | null = null, writing = false, frame = 0;
    const draw = () => {
      frame = 0;
      if (writing || pending === "") return;
      const { data, cut } = pending === null ? output.read() : { data: pending, cut: false };
      const again = pending === null;
      pending = "";
      writing = true;
      term.write(again ? `\x1bc${cut ? CUT : ""}${data}` : data, () => {
        writing = false;
        if (terminal.current !== term) return;
        settle();
        if (pending !== "") request();
      });
    };
    const request = () => { frame ||= requestAnimationFrame(draw); };
    const stop = output.watch(data => {
      pending = data === null || pending === null || pending.length + data.length > BEHIND ? null : pending + data;
      request();
    });
    finish.current = () => { if (!writing) settle(); };
    draw();

    const resize = createTerminalResizeScheduler(() => {
      const proposed = fit.proposeDimensions();
      if (!isUsableTerminalDimensions(proposed) || proposed.cols === term.cols) return;
      term.resize(proposed.cols, size.rows);
      measure();
      const { sessionId, phase, opened, away } = latest.current;
      if (sessionId && phase === "running" && !opened && !away) void ptyResize({ sessionId, cols: proposed.cols, rows: size.rows }).catch(() => {});
    });
    scheduler.current = resize;
    resize.flush();
    const observer = new ResizeObserver(() => resize.request());
    observer.observe(at);
    void loadTerminalFonts(document.fonts, RUN_FONT_SIZE).then(arrived => {
      if (terminal.current !== term) return;
      if (arrived) remeasureTerminalGlyphs(term);
      resize.flush();
      measure();
    });
    return () => {
      cancelAnimationFrame(frame);
      stop();
      observer.disconnect();
      resize.dispose();
      links.dispose();
      at.removeEventListener("wheel", onWheel, { capture: true });
      term.dispose();
      terminal.current = null;
    };
    // A run keeps its size and place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [output]);

  const active = isActiveRun(run), empty = !fullScreen && !height;
  useEffect(() => { if (!active) finish.current(); }, [active]);
  useTerminalFont(terminal, scheduler, true);
  const themeRevision = useAppThemeRevision(), { prefs } = useAppearance();
  useLayoutEffect(() => {
    const shiki = resolveCodeTheme(prefs.codeTheme).shiki;
    let shown = true;
    if (terminal.current) terminal.current.options.theme = resolveTerminalTheme("--bg1", getThemeColorsSync(shiki));
    void ensureThemeColors(shiki).then(colors => { if (shown && terminal.current) terminal.current.options.theme = resolveTerminalTheme("--bg1", colors); });
    return () => { shown = false; };
  }, [themeRevision, prefs.codeTheme]);

  return (
    <div data-command-output="" className={cn("relative", (active || !empty) && "border-border2 border-t")}>
      {fullScreen ? <BoxLine>Open the terminal to use this program</BoxLine> : empty && active && <WaitingForOutput />}
      <div className={cn("px-4 py-2", (fullScreen || empty) && "invisible h-0 py-0")}>
        <div className="overflow-hidden" style={{ height: fullScreen ? 0 : height }}>
          <div ref={host} />
        </div>
      </div>
      {link && <LinkDestination>{link}</LinkDestination>}
    </div>
  );
}
