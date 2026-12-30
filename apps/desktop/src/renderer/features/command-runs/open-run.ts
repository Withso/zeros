import { focusTerminalSurface } from "../../shell/terminal/terminal-hotkeys";
import { useTerminalStore } from "../../shell/terminal/terminal-store";
import { openWorkbenchTerminal } from "../../shell/workbench/open-terminal";
import { requestWorkbenchReveal } from "../../shell/workbench/workbench-visibility-controller";
import { commandRuns } from "./runs";

/** Opens the run's own terminal in the terminal panel, with everything it printed. The box stays. */
export function openRunTerminal(key: string): void {
  const run = commandRuns.open(key);
  if (!run?.sessionId) return;
  const { sessionId: id, folder, cwd, closed } = run;
  const session = useTerminalStore.getState().adoptSession(folder, { id, cwd, adopting: { output: commandRuns.output(key)?.read().data ?? "", ...(closed && { gone: true }) } });
  openWorkbenchTerminal(folder, { terminalId: id, title: session.title, placement: "panel" });
  requestWorkbenchReveal();
  focusTerminalSurface(() => document.querySelector(`[data-terminal-session="${CSS.escape(id)}"]`)?.parentElement ?? null);
}
