// Where Auto-fix is on, as this Mac's engine says it, with the person's last press shown before it is saved.

import { useSyncExternalStore } from "react";
import { AUTO_FIX_WORDS, type AutoFixState } from "../../../../shared/auto-fix";
import { bridgeGhAutoFix, bridgeGhAutoFixAgain, bridgeGhSetAutoFix, type AutoFixChange } from "../../platform/bridge/workspace-bridge";
import type { RuntimeClient } from "../../platform/bridge/runtime-client";
import { isGitErrorShape } from "../../platform/git";
import { toast } from "../../shared/ui/primitives/elements";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { useCheckedOutBranch } from "../conversation/workspace-branch-label";

interface Calls {
  list(): Promise<AutoFixState[]>;
  set(change: AutoFixChange): Promise<AutoFixState[]>;
  again(chatId: string): Promise<void>;
}

let calls: Calls | null = null;
let look = () => {};
/** Null until an engine that knows Auto-fix has answered. */
let states: readonly AutoFixState[] | null = null;
/** Pressed and not saved yet. */
const pressed = new Map<string, AutoFixChange>();
let saves = 0;
const listeners = new Set<() => void>();
const publish = () => { for (const listener of [...listeners]) listener(); };
const keyOf = (workspaceId: string, prNumber: number) => `${workspaceId}#${prNumber}`;
const stateOf = (workspaceId: string, prNumber: number) => states?.find((state) => state.workspaceId === workspaceId && state.prNumber === prNumber);

/** Null where there is no switch: Cloud, other computers, and an engine that doesn't know Auto-fix. */
export function getAutoFix(workspaceId: string, prNumber: number | null): "on" | "off" | "paused" | null {
  if (!states || prNumber === null || isCloudWorkspace(workspaceId) || isRemoteDestinationValue(workspaceId)) return null;
  const press = pressed.get(keyOf(workspaceId, prNumber));
  if (press) return press.on ? "on" : "off";
  const state = stateOf(workspaceId, prNumber);
  return !state ? "off" : state.paused ? "paused" : "on";
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
/** Null also while no branch is checked out, as in a rebase. */
export function useAutoFix(workspaceId: string, folder: string | undefined, prNumber: number | null, active: boolean): ReturnType<typeof getAutoFix> {
  const read = () => getAutoFix(workspaceId, prNumber);
  const state = useSyncExternalStore(subscribe, read, read);
  const checkout = useCheckedOutBranch(folder, workspaceId, active && state !== null);
  return checkout?.data === null ? null : state;
}

/** The open chat, if it can take a message. */
export function chatForAutoFix(chats: readonly { id: string; kind?: string; archived?: boolean }[], activeChatId: string | null): string | null {
  const chat = activeChatId ? chats.find(({ id }) => id === activeChatId) : undefined;
  return chat && chat.kind !== "terminal" && !chat.archived ? chat.id : null;
}

/** One save at a time for each pull request; of presses made meanwhile, the last one counts. */
export async function setAutoFix(change: AutoFixChange): Promise<void> {
  const { workspaceId, prNumber } = change, key = keyOf(workspaceId, prNumber);
  const saving = pressed.has(key);
  pressed.set(key, { ...change, chatId: change.chatId ?? stateOf(workspaceId, prNumber)?.chatId ?? null });
  publish();
  if (saving) return;
  let press = pressed.get(key)!, saved: AutoFixChange | null = null;
  try {
    while (press !== saved) {
      if (!calls) throw new Error("No engine is connected.");
      states = await calls.set(press);
      saves += 1;
      saved = press;
      press = pressed.get(key)!;
    }
  } catch (error) {
    toast.error(press.on ? AUTO_FIX_WORDS.couldNotTurnOn : AUTO_FIX_WORDS.couldNotTurnOff,
      { description: isGitErrorShape(error) && error.code === "VALIDATION_FAILED" ? error.message : undefined });
    // The save may have gone through with only its answer lost.
    look();
  } finally {
    pressed.delete(key);
    publish();
  }
}

/** Retry and Resume of a note about a failed check. The engine decides whether it still counts, and writes it. */
export async function askAutoFix(chatId: string): Promise<void> {
  if (!calls) throw new Error("No engine is connected.");
  await calls.again(chatId);
}

export function startAutoFix(bridge: RuntimeClient, to: Calls = {
  list: () => bridgeGhAutoFix(bridge), set: (change) => bridgeGhSetAutoFix(bridge, change), again: (chatId) => bridgeGhAutoFixAgain(bridge, chatId),
}): () => void {
  if (bridge.executionIdentity.kind !== "local") return () => {};
  let stopped = false, running = false, wanted = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      while (wanted && !stopped && bridge.status === "connected") {
        wanted = false;
        const before = saves, next = await to.list();
        if (stopped) return;
        // Read before a save that is through by now.
        if (before !== saves) { wanted = true; continue; }
        states = next;
        publish();
      }
    } catch {
      // The connection just ended, or an engine from before Auto-fix: the next change or connection asks again.
    } finally {
      running = false;
    }
  };
  const want = () => { wanted = true; void run(); };
  calls = to;
  look = want;

  const offStatus = bridge.onStatusChange((status) => { if (status === "connected") want(); });
  const offChanged = bridge.on("DB_CHANGED", (message) => {
    const { kinds = [] } = message as { kinds?: string[] };
    if (kinds.includes("autoFix") || (states?.length !== 0 && (kinds.includes("chats") || kinds.includes("workspaces")))) want();
  });
  want();
  return () => {
    stopped = true;
    if (calls === to) { calls = null; look = () => {}; }
    offStatus();
    offChanged();
  };
}

export function resetAutoFixForTesting(): void {
  calls = null; states = null; saves = 0;
  pressed.clear();
}
