import { getAppSetting, setAppSetting } from "../ipc/commands/app";

const SETTING = "agent-notifications";
const disabledListeners = new Set<() => void>();

export function agentNotificationsEnabled(): boolean {
  return getAppSetting(SETTING) !== "false";
}

export function setAgentNotificationsEnabled(enabled: boolean): void {
  if (enabled === agentNotificationsEnabled()) return;
  setAppSetting(SETTING, enabled ? "" : "false");
  if (!enabled) for (const listener of disabledListeners) listener();
}

export function onAgentNotificationsDisabled(listener: () => void): () => void {
  disabledListeners.add(listener);
  return () => { disabledListeners.delete(listener); };
}
