import { useEffect, useSyncExternalStore } from "react";
import type { MacNotificationPermission } from "../../../../shared/notify-user";
import { nativeInvoke } from "../../platform/runtime";

type SettingsError = { message: string; retry(): Promise<void> };

interface Snapshot {
  enabled: boolean | null;
  permission: MacNotificationPermission;
  saving: boolean;
  error: SettingsError | null;
}

let snapshot: Snapshot = { enabled: null, permission: "unknown", saving: false, error: null };
let reading: Promise<void> | null = null;
let revision = 0;
let settingError: SettingsError | null = null;
let permissionError: SettingsError | null = null;
const listeners = new Set<() => void>();

export function getAgentNotificationSettings(): Snapshot { return snapshot; }

function publish(patch: Partial<Omit<Snapshot, "error">>): void {
  snapshot = { ...snapshot, ...patch, error: settingError ?? permissionError };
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
    const preferenceCurrent = revision === atRevision;
    if (preferenceCurrent) {
      settingError = enabled.status === "fulfilled" ? null : {
        message: "Couldn't load the agent notifications setting.",
        retry: refreshAgentNotificationSettings,
      };
    }
    permissionError = permission.status === "fulfilled" ? null : {
      message: "Couldn't check macOS notification permission.",
      retry: refreshAgentNotificationSettings,
    };
    publish({
      ...(preferenceCurrent && enabled.status === "fulfilled" ? { enabled: enabled.value } : {}),
      ...(permission.status === "fulfilled" ? { permission: permission.value } : {}),
    });
  }).finally(() => { reading = null; });
  return reading;
}

export async function setAgentNotifications(enabled: boolean): Promise<void> {
  if (snapshot.saving) return;
  ++revision;
  settingError = null;
  publish({ saving: true });
  try {
    publish({ enabled: await nativeInvoke<boolean>("notify_user_enabled", { enabled }) });
  } catch {
    settingError = { message: "Couldn't update the agent notifications setting.", retry: () => setAgentNotifications(enabled) };
  } finally {
    publish({ saving: false });
  }
}

export async function openMacNotificationSettings(): Promise<void> {
  try {
    await nativeInvoke("notify_user_open_settings");
    settingError = null;
  } catch {
    settingError = { message: "Couldn't open macOS System Settings.", retry: openMacNotificationSettings };
  }
  publish({});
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
