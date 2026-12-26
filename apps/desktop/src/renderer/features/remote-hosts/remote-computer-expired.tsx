import { useSyncExternalStore } from "react";
import { ServerOff } from "lucide-react";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import { isRemoteDestinationValue, remoteTargetForValue } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { useRemoteChatsKnown } from "../../state/remote-workspace-catalog";
import { useIsNewRemoteChat } from "../../state/remote-new-chats";
import { TRANSCRIPT_STATUS_ROW_CLS } from "../agent/composer-shell";
import { CHAT_OFFLINE, CONNECTING, offlineLine } from "./remote-chat-words";
import { EmptyState } from "../../shared/ui/layout/empty-state";

function expiredComputer(folder: string | null | undefined): string | null {
  try {
    const target = folder ? remoteTargetForValue(folder) : null;
    const host = target && activeRemoteHostBridge()?.host(target.hostId);
    return host?.expired ? host.name : null;
  } catch {
    return null;
  }
}

/** The name of the folder's computer while nothing of it may be shown. */
export function useRemoteComputerExpired(folder: string | null | undefined): string | null {
  const read = () => expiredComputer(folder);
  return useSyncExternalStore(onRemoteRouterChange, read, read);
}

/** The folder is on another computer, which isn't connected. */
export function useRemoteComputerOffline(folder: string | null | undefined): boolean {
  return useSyncExternalStore(onRemoteRouterChange,
    () => !!folder && isRemoteDestinationValue(folder) && !activeRemoteHostBridge()?.connected(folder), () => false);
}

/** That computer isn't connected because Zeros has paused everybody's connections. */
export function useRemoteComputerPaused(folder: string | null | undefined): boolean {
  return useSyncExternalStore(onRemoteRouterChange, () => {
    try {
      const target = folder ? remoteTargetForValue(folder) : null;
      return !!target && !!activeRemoteHostBridge()?.host(target.hostId)?.paused;
    } catch {
      return false;
    }
  }, () => false);
}

/** How long after its start the app says that it is connecting. Then it says Offline, and goes on trying. */
const START_MS = 20_000;
let starting = true;
const waiting = new Set<() => void>();
const watchStart = (listener: () => void) => {
  const stop = onRemoteRouterChange(listener);
  if (starting) {
    if (!waiting.size) setTimeout(() => { starting = false; for (const listener of [...waiting]) listener(); }, START_MS);
    waiting.add(listener);
  }
  return () => { stop(); waiting.delete(listener); };
};

/** The app has just started, and its first try to reach the folder's computer has no answer yet. */
export function useRemoteComputerConnecting(folder: string | null | undefined): boolean {
  return useSyncExternalStore(watchStart, () => {
    if (!starting || !folder) return false;
    try {
      const target = remoteTargetForValue(folder), bridge = activeRemoteHostBridge(), host = target && bridge?.host(target.hostId);
      return !!target && (!host ? !bridge : !host.connected && !host.paused && (host.reconnects === true || host.carrier === "local") && host.state === null);
    } catch {
      return false;
    }
  }, () => false);
}

/** What a pane says while the folder's computer isn't connected. */
export function useRemoteOfflineLine(folder: string | null | undefined): (line: string) => string {
  const connecting = useRemoteComputerConnecting(folder), paused = useRemoteComputerPaused(folder);
  return line => connecting ? CONNECTING : offlineLine(line, paused);
}

/** The name of a workspace that a start brought back, before its computer or this device's saved copy gives it. */
export function useRemoteUnnamedLabel(folder: string | null | undefined): string {
  const connecting = useRemoteComputerConnecting(folder), offline = useRemoteComputerOffline(folder);
  return connecting || !offline ? CONNECTING : "Offline";
}

/** Nothing of the folder's chats is on this device, and its computer isn't connected. */
export function useRemoteChatsOffline(folder: string | null | undefined): boolean {
  const offline = useRemoteComputerOffline(folder);
  return !useRemoteChatsKnown(folder) && offline;
}

/** In a chat of which nothing is on this device, while its computer isn't connected. One that is only here has nothing to wait for. */
export function RemoteChatOffline({ chat }: { chat: { id: string; folder: string } }) {
  const offline = useRemoteComputerOffline(chat.folder), isNew = useIsNewRemoteChat(chat.id), line = useRemoteOfflineLine(chat.folder);
  return offline && !isNew ? <p role="status" className={TRANSCRIPT_STATUS_ROW_CLS}>{line(CHAT_OFFLINE)}</p> : null;
}

/** In place of the workspace's chats and tools. */
export function RemoteComputerExpired({ name }: { name: string }) {
  return (
    <EmptyState icon={ServerOff} title={`Work on ${name} is hidden`} role="status" data-remote-computer-expired="">
      {REMOTE_AUTHORITY_REFUSALS["directory-expired"]} Your drafts are kept.
    </EmptyState>
  );
}
