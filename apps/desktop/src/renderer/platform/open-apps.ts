import { useEffect, useState } from "react";

import { getSetting, setSetting } from "./settings";
import { isNativeRuntime, nativeInvoke } from "./runtime";
import { canOpenPathLocally, openInTerminal, revealInFinder } from "./app";

import type { DetectedOpenApp, OpenAppChoice, OpenAppDetection } from "../../../shared/open-apps";
export type { DetectedOpenApp, OpenAppKind } from "../../../shared/open-apps";

export const FINDER_APP_ID = "finder";
export const TERMINAL_APP_ID = "terminal";

/** Finder and Terminal stay available before detection runs. */
const SYSTEM_APPS: DetectedOpenApp[] = [
  { id: FINDER_APP_ID, name: "Finder", kind: "system", iconDataUrl: null },
  { id: TERMINAL_APP_ID, name: "Terminal", kind: "system", iconDataUrl: null },
];

const DETECTED_KEY = "open-in-detected-apps";
// Older versions resolve the default against DETECTED_KEY alone. Keep
// additions separate so a downgrade safely falls back to Finder.
const ADDED_KEY = "open-in-added-apps";
const CHANGE_KEY = "open-in-change";
const DEFAULT_KEY = "open-in-default-app";
/** Bump when main's app registry grows, so a profile detected by an older
 *  build probes once more for the new apps. */
const DETECTED_REGISTRY_KEY = "open-in-detected-registry";
const REGISTRY_REVISION = 3;

type Listener = () => void;
const listeners = new Set<Listener>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* listeners shouldn't throw; keep going */
    }
  }
}

/** null ⇒ detection has never run on this profile (cold cache). */
export function getDetectedOpenApps(): DetectedOpenApp[] | null {
  const raw = getSetting<DetectedOpenApp[] | null>(DETECTED_KEY, null);
  if (!Array.isArray(raw)) return null;
  const added = getSetting<DetectedOpenApp[]>(ADDED_KEY, []);
  if (!Array.isArray(added) || !added.length) return raw;
  const end = raw.findIndex(app => app.id === TERMINAL_APP_ID);
  const index = end < 0 ? raw.length : end;
  return [...raw.slice(0, index), ...added, ...raw.slice(index)];
}

function cacheApps(apps: OpenAppDetection[]) {
  const cached = new Map(getDetectedOpenApps()?.map(app => [app.id, app]));
  const rows = apps.flatMap(app => {
    const previous = cached.get(app.id);
    if ("uncertain" in app) return previous ? [previous] : [];
    return !app.iconDataUrl && previous?.iconDataUrl ? { ...app, iconDataUrl: previous.iconDataUrl } : app;
  });
  const known = setSetting(DETECTED_KEY, rows.filter(app => !app.added));
  const added = setSetting(ADDED_KEY, rows.filter(app => app.added));
  return known && added;
}

function publishChange(apps: DetectedOpenApp[]) {
  setSetting(CHANGE_KEY, crypto.randomUUID());
  const stored = cacheApps(apps);
  notify();
  return stored;
}

export function forgetOpenApp(id: string) {
  publishChange((getDetectedOpenApps() ?? SYSTEM_APPS).filter(row => row.id !== id));
}

export async function chooseOpenApp() {
  const result = await nativeInvoke<OpenAppChoice | null>("choose_open_app");
  if (result && !result.unsaved) {
    const apps = (getDetectedOpenApps() ?? SYSTEM_APPS).filter(row => row.id !== result.evictedId);
    const index = apps.findIndex(row => row.id === result.app.id);
    if (index >= 0) apps[index] = result.app;
    else apps.splice(Math.max(0, apps.length - 1), 0, result.app);
    const stored = publishChange(apps);
    if (!stored || !setOpenInDefaultId(result.app.id)) return { ...result, unsaved: true };
  }
  return result;
}

export async function removeOpenApp(id: string) {
  const added = getDetectedOpenApps()?.filter(app => app.added) ?? [];
  const index = added.findIndex(app => app.id === id);
  const removed = added[index];
  const token = await nativeInvoke<string>("remove_open_app", { appId: id });
  const wasDefault = getOpenInDefaultId() === id;
  forgetOpenApp(id);
  if (wasDefault) setOpenInDefaultId(FINDER_APP_ID);
  return async () => {
    await nativeInvoke("undo_remove_open_app", { token });
    const apps = (getDetectedOpenApps() ?? SYSTEM_APPS).filter(app => app.id !== id);
    if (removed) {
      const first = apps.findIndex(app => app.added);
      apps.splice(first < 0 ? apps.length : first + index, 0, removed);
    }
    publishChange(apps);
    if (wasDefault && getOpenInDefaultId() === FINDER_APP_ID) setOpenInDefaultId(id);
    void refreshDetectedOpenApps();
  };
}

const FOCUS_INTERVAL_MS = 10 * 60_000;
let lastProbe = -Infinity;
let refreshInFlight: Promise<void> | null = null;
let refreshChange = "";

export function refreshDetectedOpenApps(): Promise<void> {
  if (!isNativeRuntime()) return Promise.resolve();
  const change = getSetting(CHANGE_KEY, "");
  if (refreshInFlight && change === refreshChange) return refreshInFlight;
  refreshChange = change;
  lastProbe = Date.now();
  const pending = (async () => {
    try {
      const apps = await nativeInvoke<OpenAppDetection[]>("detect_open_apps");
      if (Array.isArray(apps) && change === getSetting(CHANGE_KEY, "")) {
        cacheApps(apps);
        setSetting(DETECTED_REGISTRY_KEY, REGISTRY_REVISION);
        notify();
      }
    } catch {
      /* keep the previous cache */
    }
  })();
  refreshInFlight = pending;
  void pending.then(() => {
    if (refreshInFlight === pending) refreshInFlight = null;
  });
  return pending;
}

/** Probe when nothing is cached yet, or when the cache predates the current
 *  app registry. Detection otherwise runs when a workspace is created. */
export function ensureDetectedOpenApps(): Promise<void> {
  const current =
    getDetectedOpenApps() !== null &&
    getSetting<number>(DETECTED_REGISTRY_KEY, 1) === REGISTRY_REVISION;
  return current ? Promise.resolve() : refreshDetectedOpenApps();
}

function otherWindow(event: StorageEvent) {
  if (event.key?.startsWith("zeros-open-in-")) notify();
}

function refreshOnFocus() {
  if (document.visibilityState === "visible" && Date.now() - lastProbe >= FOCUS_INTERVAL_MS)
    void refreshDetectedOpenApps();
}

function subscribe(sync: Listener) {
  if (!listeners.size) {
    window.addEventListener("storage", otherWindow);
    window.addEventListener("focus", refreshOnFocus);
  }
  listeners.add(sync);
  return () => {
    listeners.delete(sync);
    if (!listeners.size) {
      window.removeEventListener("storage", otherWindow);
      window.removeEventListener("focus", refreshOnFocus);
    }
  };
}

export function useDetectedOpenApps(): DetectedOpenApp[] | null {
  const [apps, setApps] = useState<DetectedOpenApp[] | null>(() =>
    getDetectedOpenApps(),
  );
  useEffect(() => {
    const sync = () => setApps(getDetectedOpenApps());
    return subscribe(sync);
  }, []);
  return apps;
}

export function detectedIdeApps(
  detected: DetectedOpenApp[] | null,
): DetectedOpenApp[] {
  return (detected ?? []).filter((a) => a.kind !== "system");
}

export function findOpenApp(
  detected: DetectedOpenApp[] | null,
  id: string,
): DetectedOpenApp | null {
  const hit = (detected ?? []).find((a) => a.id === id);
  if (hit) return hit;
  return SYSTEM_APPS.find((a) => a.id === id) ?? null;
}

export function getOpenInDefaultId(): string {
  const id = getSetting<string>(DEFAULT_KEY, FINDER_APP_ID);
  return typeof id === "string" && id ? id : FINDER_APP_ID;
}

export function setOpenInDefaultId(id: string): boolean {
  const stored = setSetting(DEFAULT_KEY, id);
  notify();
  return stored;
}

export function useOpenInDefaultId(): string {
  const [id, setId] = useState<string>(() => getOpenInDefaultId());
  useEffect(() => {
    const sync = () => setId(getOpenInDefaultId());
    return subscribe(sync);
  }, []);
  return id;
}

/** Fall back at read time without overwriting the user's choice, so reinstalling the app restores it. */
export function resolveOpenInDefault(
  detected: DetectedOpenApp[] | null,
  defaultId: string,
): DetectedOpenApp {
  return (
    findOpenApp(detected, defaultId) ?? findOpenApp(detected, FINDER_APP_ID)!
  );
}

async function launch(appId: string, target: Record<string, unknown>) {
  // The same ID can have been picked again (even for another copy) while
  // the first launch was waiting for the Mac.
  const change = getSetting(CHANGE_KEY, "");
  try {
    await nativeInvoke<void>("open_in_app", { ...target, appId });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "appGone") {
      if (change === getSetting(CHANGE_KEY, "")) forgetOpenApp(appId);
    }
    throw error;
  }
}

export async function openPathWithApp(appId: string, path: string): Promise<void> {
  if (!canOpenPathLocally(path)) return;
  if (appId === FINDER_APP_ID) return revealInFinder(path, { open: true });
  if (appId === TERMINAL_APP_ID) return openInTerminal(path);
  if (!isNativeRuntime()) return;
  await launch(appId, { path });
}

export type OpenItemTarget = {
  path: string;
  root: { kind: "local"; folder: string } | { kind: "cloud"; workspaceId: string; relativePath: string };
};

export async function openItemWithApp(appId: string, target: OpenItemTarget): Promise<void> {
  const args = { ...target, item: true };
  if (appId === FINDER_APP_ID) return nativeInvoke<void>("reveal_in_finder", args);
  if (appId === TERMINAL_APP_ID) return nativeInvoke<void>("open_in_terminal", args);
  return launch(appId, args);
}
