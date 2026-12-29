import type { CloudWorkspaceDocument } from "../platform/cloud-workspace-contract";

/** What the person did: opened the workspace, clicked or typed where nothing needs its machine, used its message box
 * or a tab, or asked for the wake itself. */
export type CloudWakeBy = "open" | "look" | "use" | "button";

type WakeDocument = Pick<CloudWorkspaceDocument, "status" | "wakesOnUseUntil">;

/** A click aimed at the message box just before the button appeared above it. */
const LATE_USE_MS = 2_000;

/** Its message box and tabs still wake it by themselves. */
export function cloudWakesOnUse(doc: WakeDocument | undefined, now: number): boolean {
  return !!doc?.wakesOnUseUntil && now < Date.parse(doc.wakesOnUseUntil);
}

/** Whether this may start or join a start, judged at the moment of the click. A server without the sleep rules sends no
 * `wakesOnUseUntil`, and every opening and click wakes, as before them. */
export function cloudWakeAllowed(doc: WakeDocument | undefined, by: CloudWakeBy, at: number): boolean {
  if (doc?.wakesOnUseUntil === undefined || by === "button") return true;
  // A listed state can be out of date, so opening a running workspace leaves the connection to the passive attach.
  if (by === "open") return ["provisioning", "setting_up", "waking"].includes(doc.status);
  if (doc.status !== "stopped") return true;
  return by === "use" && cloudWakesOnUse(doc, at - LATE_USE_MS);
}
