import { RotateCcw, Trash2, Undo2 } from "lucide-react";
import { sayInCorner, type CornerNote } from "./next/around/corner";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { triggerGitRefresh } from "@/renderer/shell/use-git-refresh-key";
import { turnUndoReset } from "@/renderer/platform/turns";
import { invalidateTurnRows } from "@/renderer/state/read-caches";
import { useSessionsStore } from "./sessions-store";
import { trackCloudChatMutation } from "./cloud-chat-mutation";

export function offerEditUndo(chatId: string, folder: string | null | undefined, resetId: string,
  replacementId: string, later: number, hydrate: () => Promise<void>, sequence?: string) {
  const action = trackCloudChatMutation(chatId, folder);
  const id = `edit-undo-${resetId}`;
  const subject = `${later} later message${later === 1 ? "" : "s"}`;
  let visible = true;
  const dismiss = () => {
    if (!visible) return;
    visible = false;
    unsubscribe();
    action.dispose();
    toast.dismiss(id);
  };
  const current = () => {
    const slot = useSessionsStore.getState().sessions[chatId];
    if (!slot || !action.isCurrent() || folder && slot.cwd && slot.cwd !== folder) return false;
    const at = slot.messages.findIndex(message => message.id === replacementId);
    return at >= 0 && slot.messages.slice(at + 1).every(message =>
      message.kind === "text" && message.queued ||
      message.kind === "error_notice" && message.turnFailure?.turnId === replacementId);
  };
  const unsubscribe = useSessionsStore.subscribe((state, previous) => {
    if (state.sessions[chatId] !== previous.sessions[chatId] && !current()) dismiss();
  });
  if (!current()) return dismiss();
  const undo = async () => {
    if (!visible || !current()) return dismiss();
    visible = false;
    unsubscribe();
    try {
      const result = await turnUndoReset({ resetId, ...(sequence && { sequence }) });
      if (!action.isCurrent()) return;
      if (folder && result.restored.some(file => file.result !== "skipped" && file.result !== "conflict")) {
        triggerGitRefresh(folder);
      }
      if (!result.transcriptRestored) {
        sayInCorner(NOT_UNDONE, () => toast.error("Couldn’t undo the reset"));
        return;
      }
      invalidateTurnRows();
      await hydrate();
      if (!action.isCurrent()) return;
      const kept = result.restored.filter(file => file.result === "conflict" || file.result === "skipped").length;
      const back = `${subject} ${later === 1 ? "is" : "are"} back`;
      sayInCorner({ sign: Undo2, title: back, more: kept ? filesLeft(kept) : undefined }, () => toast.success(back, kept ? {
        description: `${kept} file${kept === 1 ? "" : "s"} left as-is (edited after the reset).`,
      } : undefined));
    } catch {
      if (action.isCurrent()) sayInCorner(NOT_UNDONE, () => toast.error("Couldn’t undo the reset"));
    } finally { action.dispose(); }
  };
  sayInCorner({ id, sign: Trash2, title: `${subject} removed`, stays: true, onClose: dismiss, also: { label: "Undo", onClick: () => void undo() } }, () => toast.success(`${subject} removed`, {
    id, duration: Infinity, onDismiss: dismiss, action: { label: "Undo", onClick: () => void undo() },
  }));
}
/** A file that somebody changed since is never overwritten. */
export const filesLeft = (count: number) => `${count} ${count === 1 ? "file" : "files"} left as ${count === 1 ? "it is" : "they are"}`;
export const NOT_UNDONE: CornerNote = { red: true, title: "Reset not undone" };

export function warnResetFiles(result: Pick<import("@/renderer/platform/turns").TurnResetResult, "applied" | "conflicts" | "skipped">,
  action?: { label: string; onClick: () => void }) {
  const restored = result.applied.length, conflicts = result.conflicts.length, skipped = result.skipped.length;
  if (!conflicts && !skipped) return;
  const parts: string[] = [];
  if (restored) parts.push(`${restored} restored`);
  if (conflicts) parts.push(`${conflicts} conflicted`);
  if (skipped) parts.push(`${skipped} skipped`);
  // Why: somebody changed them at the same time, or nothing was kept of them.
  sayInCorner({ sign: RotateCcw, title: "Chat reset", more: filesLeft(conflicts + skipped), also: action }, () => toast.warning(`Reset — ${parts.join(" · ")}`, {
    description:
      conflicts > 0
        ? "Conflicted files were left as-is (a concurrent edit overlapped); the conversation was still rolled back."
        : "Those files had no snapshot to restore from — only the conversation was rolled back.",
    action,
    duration: 8000,
  }));
}
