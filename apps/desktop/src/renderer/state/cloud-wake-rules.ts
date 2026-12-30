import type { CloudWorkspaceDocument } from "../platform/cloud-workspace-contract";

/** What the person did: opened the workspace, clicked or typed where nothing needs its machine, used its message box
 * or a tab, or asked for the wake itself. */
export type CloudWakeBy = "open" | "look" | "use" | "button" | { draft: string };

type WakeDocument = Pick<CloudWorkspaceDocument, "status" | "wakesOnUseUntil">;

/** Why its last start failed. An ordinary stop keeps an older reason on the server, so connection trouble from while it
 * ran is no failed start. */
export const startError = (doc: CloudWorkspaceDocument) =>
  doc.status === "stopped" && doc.error?.code === "live_connection_unavailable" ? null : doc.error;

export const cloudStartFailureReason = (doc: CloudWorkspaceDocument) =>
  startError(doc)?.message.replace(/ Wake it to try again\.$/, "");

/** A click aimed at the message box just before the button appeared above it. */
const LATE_USE_MS = 2_000;

/** Its message box and tabs still wake it by themselves. */
export function cloudWakesOnUse(doc: WakeDocument | undefined, now: number): boolean {
  return !!doc?.wakesOnUseUntil && now < Date.parse(doc.wakesOnUseUntil);
}

/** Whether this may start or join a start, judged at the moment of the click. A server without the sleep rules sends no
 * `wakesOnUseUntil`, and every opening and click wakes, as before them. */
export function cloudWakeAllowed(doc: CloudWorkspaceDocument | undefined, by: CloudWakeBy, at: number): boolean {
  if (typeof by === "object") return doc?.wakesOnUseUntil !== undefined && doc.status === "stopped" &&
    doc.capabilities.canStart && !startError(doc);
  if (doc?.wakesOnUseUntil === undefined || by === "button") return true;
  // A listed state can be out of date, so opening a running workspace leaves the connection to the passive attach.
  if (by === "open") return ["provisioning", "setting_up", "waking"].includes(doc.status);
  if (doc.status !== "stopped") return true;
  return by === "use" && cloudWakesOnUse(doc, at - LATE_USE_MS);
}
