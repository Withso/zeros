import { useEffect, useState, useSyncExternalStore } from "react";

import { drive, type DriveChatChange, type DriveOperations } from "../../platform/drive";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { useWorkspaceDispatch } from "../../state/store";
import { useCachedRead } from "../../state/use-cached-read";
import { useProjectForFolder } from "../../state/use-projects";
import { useInternalFeatureActive } from "../settings/internal-features";
import { chatChangeText, driveFileName } from "./drive-model";
import { openDriveFile } from "./drive-open";

type DriveChatTurnChange = DriveOperations["chatChanges"][1]["changes"][number];

/** One read answers for every turn of a chat. */
const chatChanges = new KeyedAsyncCache<DriveChatTurnChange[]>(32);
/** What a person took back or redid here, kept while its answer scrolls away. */
const taken = new Map<string, { changes: DriveChatChange[]; undone: boolean }>();
const takenListeners = new Set<() => void>();
const subscribeTaken = (listener: () => void) => {
  takenListeners.add(listener);
  return () => takenListeners.delete(listener);
};

let lines = 0;
let stop: (() => void) | undefined;
function refreshChats() {
  for (const chatId of chatChanges.keys()) if (chatChanges.getSnapshot(chatId).data) chatChanges.invalidate(chatId);
}
/** The lines of a chat share one subscription. While none was shown, changes went unheard. */
function listen(): () => void {
  if (lines++ === 0) {
    refreshChats();
    stop = drive.subscribe(refreshChats);
  }
  return () => {
    if (--lines === 0) stop?.();
  };
}

interface DriveChatLineProps {
  chatId: string;
  turnId: string;
  folder: string | null | undefined;
  className?: string;
}

/** What this answer changed in the Drive, in the row under it. The changes land
 * a moment after the answer ends; the row is already there, so nothing moves. */
export function DriveChatLine({ active, ...props }: DriveChatLineProps & { active: boolean }) {
  return useInternalFeatureActive("drive") && active ? <ChatLine {...props} /> : null;
}

function ChatLine({ chatId, turnId, folder, className }: DriveChatLineProps) {
  const read = useCachedRead(chatChanges, chatId, async () => {
    const answer = await drive.chatChanges({ chatId });
    if (!answer.available && answer.reason === "io") throw new Error(answer.reason);
    return answer.available ? answer.changes : [];
  }, { maxAgeMs: Infinity });
  useEffect(listen, []);
  const project = useProjectForFolder(folder);
  const dispatch = useWorkspaceDispatch();
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify([chatId, turnId]);
  const { changes, undone } = useSyncExternalStore(subscribeTaken, () => taken.get(key), () => undefined)
    ?? { changes: read.data?.filter((change) => change.turnId === turnId) ?? [], undone: false };
  if (!changes.length) return null;

  const open = () => {
    if (!project) return;
    const [only] = changes;
    const file = changes.length === 1 && only?.kind !== "deleted" ? only : undefined;
    openDriveFile(project.id, file ? { fileId: file.fileId, versionId: file.after, path: file.path } : null);
    dispatch({ type: "OPEN_REPO_PAGE", projectId: project.id, view: "drive" });
  };
  // Each file is taken back on its own: one that moved on stays as it is.
  const undo = async () => {
    setBusy(true);
    const reversed: DriveChatChange[] = [];
    const kept: string[] = [];
    for (const { fileId, before, after, path } of changes) {
      const answer = await drive.undoChange({ fileId, before, after });
      if (answer.available) reversed.push(answer.change);
      else kept.push(driveFileName(path));
    }
    setBusy(false);
    if (reversed.length) {
      taken.set(key, { changes: reversed, undone: !undone });
      for (const listener of takenListeners) listener();
    }
    if (kept.length)
      toast.warning(kept.length === 1 ? `${kept[0]} stayed as it is` : `${kept.length} files stayed as they are`, {
        description: "They changed since, in the same place.",
      });
  };
  return (
    <span data-drive-chat-line="" className={cn("flex min-w-0 items-center", className)}>
      <Button
        variant="ghost"
        size="inline"
        className="text-fg3 min-w-0 font-normal"
        onClick={open}
      >
        <span className="truncate">{chatChangeText(changes, undone)}</span>
      </Button>
      <Button variant="ghost" size="inline" className="text-fg2 shrink-0 font-normal" disabled={busy} onClick={() => void undo()}>
        {undone ? "Redo" : "Undo"}
      </Button>
    </span>
  );
}
