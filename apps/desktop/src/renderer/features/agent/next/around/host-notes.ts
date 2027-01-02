/** What the other computer writes below an answer that didn't end well (engine/host/agent-sessions.ts). It sends the words alone, so they are known by all of their letters. */
export const HOST_ENDS = {
  silent: "Nothing came from the agent for an hour, so this turn was stopped.",
  length: "The answer reached the model's length limit and was cut off.",
  limit: "The account's usage limit ended this turn.",
  full: "This chat no longer fits into the model's context.",
  flood: "The agent sent activity faster than the host could deliver it, so the turn was stopped.",
  secret: "The host stopped this turn: its output matched a credential the host holds.",
  failed: "The agent could not complete this request.",
} as const;
export type HostEnd = keyof typeof HOST_ENDS | "refusals" | "folder";
const ENDS = new Map<string, HostEnd>(Object.entries(HOST_ENDS).map(([end, text]) => [text, end as HostEnd]));

/** Codex stopped by itself and goes on with the next message. */
export function stopsForWord(code: string | undefined, text: string): "refusals" | "folder" | null {
  if (code === "review_refusals" || text === "Codex stopped because its safety check refused several actions in a row. Send a message to go on.") return "refusals";
  if (code === "command_folder_hidden" || text === "Stopped, because a command was to start in a folder this chat can't open. Send a message to go on.") return "folder";
  return null;
}
export const hostEnd = (text: string): HostEnd | null => ENDS.get(text.trim()) ?? stopsForWord(undefined, text.trim());
