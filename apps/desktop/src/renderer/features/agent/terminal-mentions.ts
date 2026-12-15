// @terminal: a workspace's open terminals and Run tabs in the @ picker, and
// under the active one its last few commands. Picking one attaches its output
// as a text pill; the output is read from the terminal itself (see
// shell/terminal/terminal-chat-output.ts), so Local and cloud work the same.

import type { MentionItem } from "./mentions";
import { useTerminalStore } from "../../shell/terminal/terminal-store";
import { hasTerminalOutput, recentTerminalCommands } from "../../shell/terminal/terminal-chat-output";

const MAX_ROWS = 6;
const KEYWORD = "terminal";

/** Terminal rows for the typed query: `@te`…`@terminal` lists them all,
 *  `@terminal <words>` and other queries match a terminal's or command's name. */
export function buildTerminalMentions(cwd: string | null | undefined, query: string): MentionItem[] {
  const q = query.trim().toLowerCase();
  if (!cwd || !q) return [];
  const state = useTerminalStore.getState();
  const terminals = state.sessions
    .filter((session) => session.folder === cwd && hasTerminalOutput(session.id))
    .sort((a, b) => b.createdAt - a.createdAt);
  if (!terminals.length) return [];
  const activeId = state.activeTerminalTabByFolder[cwd];
  const active = terminals.find((session) => session.id === activeId) ?? terminals[0];
  const rows: MentionItem[] = [];
  for (const session of [active, ...terminals.filter((candidate) => candidate !== active)]) {
    rows.push({
      id: `terminal:${session.id}`,
      kind: "terminal",
      query: session.id,
      label: session.title,
      hint: session === active ? "Recent output" : undefined,
      token: "",
      expansion: "",
    });
    if (session !== active) continue;
    for (const [index, command] of recentTerminalCommands(session.id).entries()) {
      rows.push({
        id: `terminal-command:${session.id}:${index}`,
        kind: "terminal-command",
        query: session.id,
        label: command.command,
        hint: session.title,
        token: "",
        expansion: command.text,
      });
    }
  }
  const words = KEYWORD.startsWith(q) ? (q.length >= 2 ? "" : null)
    : q.startsWith(KEYWORD) ? q.slice(KEYWORD.length).trim() : q.length >= 2 ? q : null;
  if (words === null) return [];
  return rows
    .filter((row) => !words || row.label.toLowerCase().includes(words))
    .slice(0, MAX_ROWS);
}
