import type { ToolCallContent } from "./agent-events";

/** Starts the tool call id of every Claude compaction row. Saved rows carry no
 * agent name, and a chat can change agent, so the row's label reads this. */
export const CLAUDE_COMPACTION_ID_PREFIX = "compact-";

/** Longer than Claude writes; keeps one saved chat row from growing without end. */
export const CLAUDE_COMPACTION_SUMMARY_LIMIT = 100_000;

/** The summary Claude goes on with, from the raw reply its PostCompact hook
 * reports: `<analysis>` is scratch work Claude drops, `<summary>` wraps the
 * rest, and Claude can leave the closing tag out. */
function summaryText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const reply = raw.replace(/^\s*<analysis>[\s\S]*?<\/analysis>/i, "").trim();
  const wrapped = /^<summary>([\s\S]*)$/i.exec(reply) ?? /\n<summary>[ \t]*\r?\n([\s\S]*)$/i.exec(reply);
  return wrapped ? wrapped[1]!.replace(/<\/summary>\s*$/i, "").trim() : reply;
}

/** What Claude kept, as the content of its compaction row. The cut-off note is
 * its own block, so an open code fence in the summary can't take it in. */
export function claudeCompactionContent(raw: unknown): ToolCallContent[] {
  const text = summaryText(raw);
  if (!text) return [];
  if (text.length <= CLAUDE_COMPACTION_SUMMARY_LIMIT) return [textContent(text)];
  const kept = text.slice(0, CLAUDE_COMPACTION_SUMMARY_LIMIT).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  return [textContent(kept), textContent("The rest of this summary is too long to show here.")];
}

const textContent = (text: string): ToolCallContent => ({ type: "content", content: { type: "text", text } });
