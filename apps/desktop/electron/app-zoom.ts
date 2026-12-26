// The app window's zoom (View › Zoom and Settings › Appearance). Chromium
// forgets a webContents zoom on restart, so it is kept in userData and applied
// as the window's starting zoomFactor.
import fs from "node:fs";
import path from "node:path";
import type { WebContents } from "electron";
import { IPC_EVENT_CHANNEL } from "./ipc/events";

export const APP_ZOOM_MIN = 0.8;
export const APP_ZOOM_MAX = 1.5;
export const APP_ZOOM_STEP = 0.1;
const ZOOM_FILE = "zoom.json";

/** A zoom factor within 80–150%, on a 10% step; null when not a number. */
export function clampAppZoom(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(Math.min(APP_ZOOM_MAX, Math.max(APP_ZOOM_MIN, value)) * 10) / 10;
}

/** The next zoom from View › Zoom In (1), Zoom Out (-1) or Actual Size (0). */
export function stepAppZoom(current: number, direction: -1 | 0 | 1): number {
  if (direction === 0) return 1;
  return clampAppZoom(current + direction * APP_ZOOM_STEP) ?? 1;
}

export function readPersistedAppZoom(userData: string): number | null {
  try {
    return clampAppZoom((JSON.parse(fs.readFileSync(path.join(userData, ZOOM_FILE), "utf8")) as { factor?: unknown }).factor);
  } catch {
    return null;
  }
}

export function persistAppZoom(userData: string, factor: number): void {
  try {
    fs.writeFileSync(path.join(userData, ZOOM_FILE), JSON.stringify({ factor }), "utf8");
  } catch {
    /* best-effort: the live window already shows the zoom */
  }
}

/** Apply and keep a zoom for the window. */
export function setAppZoom(
  contents: Pick<WebContents, "getZoomFactor" | "setZoomFactor" | "send">,
  userData: string,
  factor: number,
): void {
  const previous = contents.getZoomFactor();
  contents.setZoomFactor(factor);
  if (previous !== factor) {
    contents.send(IPC_EVENT_CHANNEL, { name: "app-zoom-changed", payload: factor });
  }
  persistAppZoom(userData, factor);
}
