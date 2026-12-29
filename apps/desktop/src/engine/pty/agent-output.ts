import { isRunSessionId } from "@zeros/protocol/run-actions";
import { WORKSPACE_READ_TOOL_LIMITS, type SetupReading, type TerminalSource } from "@zeros/protocol/workspace-read-tools";
import { TerminalMirror } from "./mirror";

const LOG_COLUMNS = 200;
const LOG_ROWS = 50;
// Enough rows at this width for the tool's largest line request.
const LOG_SCROLLBACK_BYTES = 5 * 1024 * 1024;

export interface LocalTerminalOutputSources {
  /** Registered terminals (shells and run scripts) this workspace owns. */
  terminals(): Array<{ sessionId: string; createdAt: number }>;
  /** When a live session last printed; null once its PTY is gone. */
  outputAt(sessionId: string): number | null;
  outputLines(sessionId: string, maxLines: number, maxBytes: number): Promise<{ lines: string[]; truncated: boolean } | null>;
  /** A run's buffered output, which outlives its PTY (a crashed dev server). */
  runLog(sessionId: string): { log: string; truncated: boolean; endedAt: number | null } | null;
  /** The workspace's latest setup output, if any ran. */
  setupLog(): { log: string; truncated: boolean; setup?: SetupReading } | null;
}

/** Terminal bytes (with escapes) as the text lines a terminal would show. */
export async function renderTerminalLog(log: string, maxLines: number, maxBytes: number): Promise<{ lines: string[]; truncated: boolean }> {
  const mirror = new TerminalMirror(LOG_COLUMNS, LOG_ROWS, LOG_SCROLLBACK_BYTES);
  try {
    mirror.write(log);
    return await mirror.lines(maxLines, maxBytes);
  } finally {
    mirror.dispose();
  }
}

/** GetTerminalOutput for a Local workspace: a shell or run script by id, or
 * the most recently active one; or the setup output. */
export async function readLocalTerminalOutput(
  sources: LocalTerminalOutputSources,
  input: { terminalId?: string; maxLines: number; source: TerminalSource; includeSetupState?: true },
  maxBytes: number = WORKSPACE_READ_TOOL_LIMITS.outputBytes,
): Promise<{ terminalId: string; lines: string[]; truncated: boolean; setup?: SetupReading } | undefined> {
  const fromLog = async (terminalId: string, entry: { log: string; truncated: boolean }) => {
    const rendered = await renderTerminalLog(entry.log, input.maxLines, maxBytes);
    return { terminalId, lines: rendered.lines, truncated: rendered.truncated || entry.truncated };
  };
  if (input.source === "setup") {
    const setup = sources.setupLog();
    const output = setup?.log ? await fromLog("setup", setup) : undefined;
    if (input.includeSetupState && (!setup || setup.setup))
      return { ...(output ?? { terminalId: "setup", lines: [], truncated: false }), setup: setup?.setup ?? { state: "not_run" } };
    return output;
  }
  const candidates = sources.terminals().flatMap((terminal) => {
    const run = isRunSessionId(terminal.sessionId);
    if (input.source !== "auto" && (input.source === "run_script") !== run) return [];
    if (input.terminalId !== undefined && terminal.sessionId !== input.terminalId) return [];
    const liveAt = sources.outputAt(terminal.sessionId);
    if (liveAt !== null) return [{ sessionId: terminal.sessionId, at: liveAt, run }];
    const log = run ? sources.runLog(terminal.sessionId) : null;
    return log?.log ? [{ sessionId: terminal.sessionId, at: log.endedAt ?? terminal.createdAt, run }] : [];
  });
  const chosen = candidates.sort((a, b) => b.at - a.at)[0];
  if (!chosen) return undefined;
  const live = await sources.outputLines(chosen.sessionId, input.maxLines, maxBytes);
  if (live) return { terminalId: chosen.sessionId, ...live };
  // The PTY exited while being read: a run keeps its buffered output.
  const log = chosen.run ? sources.runLog(chosen.sessionId) : null;
  return log?.log ? fromLog(chosen.sessionId, log) : undefined;
}
