// Each Claude chat keeps the output style it started with. Settings → Models
// changes the style for new chats only; an open chat whose Claude process
// restarts keeps its own. Kept per Mac, like the setting itself.

import { isClaudeOutputStyle, type ClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import { getSetting, setSetting } from "../../platform/settings";
import { getClaudeOutputStyle } from "./reliability-settings";

const CHAT_OUTPUT_STYLES_KEY = "chat-output-styles.v1";
/** Oldest chats drop off first; a dropped chat simply starts again on the setting. */
export const MAX_CHAT_OUTPUT_STYLES = 1000;

type Entry = [chatId: string, style: ClaudeOutputStyle];

function read(): Entry[] {
  const raw = getSetting<unknown>(CHAT_OUTPUT_STYLES_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is Entry =>
    Array.isArray(item) && typeof item[0] === "string" && isClaudeOutputStyle(item[1]));
}

/** The chat's own style, saved from the setting the first time it is asked for. */
export function outputStyleForChat(chatId: string): ClaudeOutputStyle {
  const entries = read();
  const saved = entries.find(([id]) => id === chatId);
  if (saved) return saved[1];
  const style = getClaudeOutputStyle();
  setSetting(CHAT_OUTPUT_STYLES_KEY, [...entries, [chatId, style]].slice(-MAX_CHAT_OUTPUT_STYLES));
  return style;
}
