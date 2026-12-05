import { useEffect, useSyncExternalStore } from "react";

// The staged update's standing prompt. <UpdateNotifications/> owns its state and actions; a shown sidebar hosts it as
// a row (sidebar-update-row.tsx). With no host (sign-in, Settings, a collapsed sidebar) it is the update toast.

export interface UpdatePrompt {
  version: string;
  /** Work a restart would interrupt. */
  activity?: string;
  restartLabel: string;
  onSeeChanges: () => void;
  onRestart: () => void;
  onRestartWhenIdle?: () => void;
  /** Hide for now; the owner re-surfaces it later. */
  onDismiss: () => void;
}

let prompt: UpdatePrompt | null = null;
let hosts = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const changed = () => { for (const listener of [...listeners]) listener(); };

export const currentUpdatePrompt = () => prompt;
export const updatePromptHosted = () => hosts > 0;

export function setUpdatePrompt(next: UpdatePrompt | null): void {
  if (prompt === next) return;
  prompt = next;
  changed();
}

/** Returns the release. */
export function holdUpdatePromptHost(): () => void {
  let held = true;
  hosts += 1;
  changed();
  return () => {
    if (!held) return;
    held = false;
    hosts -= 1;
    changed();
  };
}

export const useUpdatePrompt = () => useSyncExternalStore(subscribe, currentUpdatePrompt);
export const useUpdatePromptHosted = () => useSyncExternalStore(subscribe, updatePromptHosted);
export function useUpdatePromptHost(active: boolean): void {
  useEffect(() => (active ? holdUpdatePromptHost() : undefined), [active]);
}

export function resetUpdatePromptHostsForTests(): void {
  hosts = 0;
  changed();
}
