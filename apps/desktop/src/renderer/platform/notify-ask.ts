import { isElectron, nativeInvoke } from "./runtime";

/** A person sent a message, in Local, Cloud or on another computer: main lets macOS ask about notifications, at most once in each run. */
export function askForNotifications(): void {
  if (isElectron()) void nativeInvoke("notify_user_ask").catch(() => {});
}
