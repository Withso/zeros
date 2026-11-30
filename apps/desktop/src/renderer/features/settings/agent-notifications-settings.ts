import { useEffect, useSyncExternalStore } from "react";
import type { MacNotificationPermission } from "../../../../shared/notify-user";
import { nativeInvoke } from "../../platform/runtime";

interface Snapshot {
  enabled: boolean | null;
  permission: MacNotificationPermission;
  saving: boolean;
  error: { message: string; retry(): Promise<void> } | null;
}

let snapshot: Snapshot = { enabled: null, permission: "unknown", saving: false, error: null };
let reading: Promise<void> | null = null;
let revision = 0;
const listeners = new Set<() => void>();

export function getAgentNotificationSettings(): Snapshot { return snapshot; }

function publish(patch: Partial<Snapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

export function refreshAgentNotificationSettings(): Promise<void> {
  if (reading) return reading;
  if (snapshot.saving) return Promise.resolve();
  const atRevision = revision;
  reading = Promise.allSettled([
    nativeInvoke<boolean>("notify_user_enabled"),
    nativeInvoke<MacNotificationPermission>("notify_user_permission"),
  ]).then(([enabled, permission]) => {
    if (revision !== atRevision) return;
    publish({
      ...(enabled.status === "fulfilled" ? { enabled: enabled.value } : {}),
      ...(permission.status === "fulfilled" ? { permission: permission.value } : {}),
      error: enabled.status === "fulfilled" && permission.status === "fulfilled" ? null : {
        message: enabled.status === "rejected"
          ? "Couldn't load the agent notifications setting."
          : "Couldn't check macOS notification permission.",
        retry: refreshAgentNotificationSettings,
      },
    });
  }).finally(() => { reading = null; });
  return reading;
}

export async function setAgentNotifications(enabled: boolean): Promise<void> {
  if (snapshot.saving) return;
  ++revision;
  publish({ saving: true, error: null });
  try {
    publish({ enabled: await nativeInvoke<boolean>("notify_user_enabled", { enabled }) });
  } catch {
    publish({ error: { message: "Couldn't update the agent notifications setting.", retry: () => setAgentNotifications(enabled) } });
  } finally {
    publish({ saving: false });
  }
}

export async function openMacNotificationSettings(): Promise<void> {
  try {
    await nativeInvoke("notify_user_open_settings");
    publish({ error: null });
  } catch {
    publish({ error: { message: "Couldn't open macOS System Settings.", retry: openMacNotificationSettings } });
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAgentNotificationSettings(ready: boolean): Snapshot {
  useEffect(() => {
    if (!ready) return;
    const refresh = () => { if (!snapshot.error) void refreshAgentNotificationSettings(); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [ready]);
  return useSyncExternalStore(subscribe, getAgentNotificationSettings, getAgentNotificationSettings);
}
