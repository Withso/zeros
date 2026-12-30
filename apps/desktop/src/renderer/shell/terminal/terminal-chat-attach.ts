import type { Terminal } from "@xterm/xterm";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { useWorkspaceStore } from "@/renderer/state/store";
import { deliverTextAttachmentToChat } from "../../features/agent/composer-text-attachment-delivery";
import { isAwayFromChat } from "../../features/remote-hosts/adds-to-chat";
import { useTerminalStore } from "./terminal-store";
import { TERMINAL_OUTPUT_SOURCE, terminalOutputText, terminalRunName, terminalSelectionText } from "./terminal-chat-output";

/** A run on another computer has no session here, and one that came back with the app is called "Run" there. */
export function terminalTitle(sessionId: string): string {
  return terminalRunName(sessionId) || useTerminalStore.getState().sessions.find((session) => session.id === sessionId)?.title || "Terminal";
}

/** A pill's file: the terminal's name, safe as a file name. */
export function terminalAttachmentName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `${slug || "terminal"}-output.txt`;
}

/** Add terminal text to the active chat's message box as a text pill. */
function addToActiveChat(title: string, label: string, text: string): boolean {
  const chatId = useWorkspaceStore.getState().activeChatId;
  if (!chatId) {
    toast.error("No active chat to add this to.", { description: "Open or create a chat first." });
    return false;
  }
  if (isAwayFromChat(chatId)) return false;
  deliverTextAttachmentToChat(chatId, {
    sourceKey: `${TERMINAL_OUTPUT_SOURCE}${crypto.randomUUID()}`,
    name: terminalAttachmentName(title),
    text,
    label,
  });
  return true;
}

/** ⌘L or Add to chat on a terminal or Run selection. */
export function addTerminalSelectionToChat(sessionId: string, term: Terminal): boolean {
  const selected = term.getSelection();
  if (!selected.trim()) return false;
  const start = term.getSelectionPosition()?.start.y ?? 0;
  const { text, command } = terminalSelectionText(sessionId, term, selected, start);
  const title = terminalTitle(sessionId);
  return addToActiveChat(title, command ?? title, text);
}

/** A Run tab's latest output, with its command. */
export function addTerminalOutputToChat(sessionId: string): boolean {
  const text = terminalOutputText(sessionId);
  const title = terminalTitle(sessionId);
  if (!text) {
    toast.info("No output to attach yet.");
    return false;
  }
  return addToActiveChat(title, title, text);
}
