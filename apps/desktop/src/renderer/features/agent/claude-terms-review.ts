import { shellOpenUrl } from "../../platform/app";
import { resolveAgentBinary } from "../../platform/pty";
import { useTerminalStore } from "../../shell/terminal/terminal-store";
import { openWorkbenchTerminal } from "../../shell/workbench/open-terminal";

export const CLAUDE_TERMS_URL = "https://claude.ai";

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** Claude's own UI is where updated Consumer Terms are reviewed. Never sign
 *  out first: the saved sign-in stays valid once the terms are accepted. */
export async function openClaudeTermsReview(where: "web" | "terminal", folder?: string | null): Promise<void> {
  if (where === "web" || !folder) return shellOpenUrl(CLAUDE_TERMS_URL);
  const binary = await resolveAgentBinary("claude");
  const session = useTerminalStore.getState().createSession(folder, null, shellQuote(binary), undefined, true, "Claude");
  openWorkbenchTerminal(folder, { terminalId: session.id, title: session.title, placement: "panel" });
}
