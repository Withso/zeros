import { toast } from "@/renderer/shared/ui/primitives/elements";
import { forgetEditorDraft } from "@/renderer/shell/workbench/tabs/code-editor/draft-journal";
import { triggerGitRefresh } from "@/renderer/shell/use-git-refresh-key";
import { turnUndoReset, type ResetFileOutcome } from "@/renderer/platform/turns";
import { invalidateTurnRows } from "@/renderer/state/read-caches";
import { useSessionsStore } from "./sessions-store";
import { trackCloudChatMutation } from "./cloud-chat-mutation";

export function reconcileResetFiles(folder: string | null | undefined, outcomes: ResetFileOutcome[]) {
  if (!folder) return;
  const changed = outcomes.filter(file => file.result === "restored" || file.result === "deleted" || file.result === "merged");
  for (const file of changed) forgetEditorDraft(folder, file.path);
  if (changed.length) triggerGitRefresh(folder);
}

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
      reconcileResetFiles(folder, result.restored);
      if (!result.transcriptRestored) {
        toast.error("Couldn’t undo the reset");
        return;
      }
      invalidateTurnRows();
      await hydrate();
      if (!action.isCurrent()) return;
      const kept = result.restored.filter(file => file.result === "conflict" || file.result === "skipped").length;
      toast.success(`${subject} ${later === 1 ? "is" : "are"} back`, kept ? {
        description: `${kept} file${kept === 1 ? "" : "s"} left as-is (edited after the reset).`,
      } : undefined);
    } catch {
      if (action.isCurrent()) toast.error("Couldn’t undo the reset");
    } finally { action.dispose(); }
  };
  toast.success(`${subject} removed`, {
    id, duration: Infinity, onDismiss: dismiss, action: { label: "Undo", onClick: () => void undo() },
  });
}

export function warnResetFiles(result: Pick<import("@/renderer/platform/turns").TurnResetResult, "applied" | "conflicts" | "skipped">,
  action?: { label: string; onClick: () => void }) {
  const restored = result.applied.length, conflicts = result.conflicts.length, skipped = result.skipped.length;
  if (!conflicts && !skipped) return;
  const parts: string[] = [];
  if (restored) parts.push(`${restored} restored`);
  if (conflicts) parts.push(`${conflicts} conflicted`);
  if (skipped) parts.push(`${skipped} skipped`);
  toast.warning(`Reset — ${parts.join(" · ")}`, {
    description:
      conflicts > 0
        ? "Conflicted files were left as-is (a concurrent edit overlapped); the conversation was still rolled back."
        : "Those files had no snapshot to restore from — only the conversation was rolled back.",
    action,
    duration: 8000,
  });
}
