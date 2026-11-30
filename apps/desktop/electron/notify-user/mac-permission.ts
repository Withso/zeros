import { app } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { MacNotificationPermission } from "../../shared/notify-user";

type ReadPermission = (request: boolean, complete: (status: number) => void) => void;
let nativeRead: ReadPermission | undefined;
let requesting: Promise<MacNotificationPermission> | null = null;

export async function macNotificationPermission(request = false): Promise<MacNotificationPermission> {
  if (process.platform !== "darwin") return Promise.resolve("unknown");
  if (!nativeRead) {
    const file = app.isPackaged
      ? join(process.resourcesPath, "notification-permission.node")
      : join(app.getAppPath(), "binaries", "notification-permission.node");
    if (!existsSync(file) && !app.isPackaged) return Promise.resolve("unknown");
    const addon: { exports: { read?: ReadPermission } } = { exports: {} };
    process.dlopen(addon as NodeModule, file);
    nativeRead = addon.exports.read;
  }
  if (request && requesting) return requesting;
  const read = nativeRead;
  const result = new Promise<MacNotificationPermission>(resolve => {
    if (!read) return resolve("unknown");
    read(request, status => resolve(status === 0 ? "not-determined"
      : status === 1 ? "denied" : status >= 2 ? "authorized" : "unknown"));
  });
  if (request) requesting = result.finally(() => { requesting = null; });
  return requesting && request ? requesting : result;
}
