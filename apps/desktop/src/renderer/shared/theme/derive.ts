// ──────────────────────────────────────────────────────────
// applyTheme — set the appearance attribute on <html>
// ──────────────────────────────────────────────────────────
//
// `data-theme` is the resolved appearance contract (dark/light) that
// Tailwind's `dark:` variant and every polarity-sensitive consumer
// key on.
//
// Transition suppression on concrete-theme change is preserved —
// switching palettes still flashes ugly if every transition
// runs its own duration. We add `.zeros-no-transitions` for
// one frame on switch.
// ──────────────────────────────────────────────────────────

import { isElectron, nativeInvoke } from "../../platform/runtime";
import {
  resolveThemeId,
  themeVariantForId,
  type AppearancePrefs,
  type ThemeId,
} from "./prefs";
import { resolveTokenValue } from "./resolve-tokens";

export interface ApplyThemeContext {
  systemPrefersDark: boolean;
  /** Generated token values (`--name` → CSS colour) painted over the shipped
   *  palette for the current variant. */
  overrides?: Record<string, string>;
  /** Whether the main process may save this paint's background for the next
   *  launch's first frame. Defaults to only the shipped palette. */
  persistBackground?: boolean;
}

/** Overrides are inline custom properties on <html>: they beat both the
 *  :root and [data-theme="light"] blocks, and the Design scenes already
 *  repaint on the element's style mutations. */
let appliedOverrides: string[] = prepaintedOverrides();
function prepaintedOverrides(): string[] {
  // index.html paints the saved theme's cached values before the bundle loads;
  // listing them here lets the first applyTheme remove any it doesn't repeat.
  if (typeof window === "undefined") return [];
  const names = (window as { __ZEROS_PREPAINT_VARS__?: unknown }).__ZEROS_PREPAINT_VARS__;
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
}
let appliedOverridesKey = "{}";
function applyOverrides(root: HTMLElement, overrides: Record<string, string>): void {
  for (const name of appliedOverrides) {
    if (!(name in overrides)) root.style.removeProperty(name);
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
  }
  appliedOverrides = Object.keys(overrides);
  appliedOverridesKey = JSON.stringify(overrides);
}

/** When the concrete theme changes we suppress transitions for one frame so
 *  the swap lands instantly instead of every component chasing it. */
let lastThemeId: ThemeId | null = null;

export function applyTheme(
  prefs: AppearancePrefs,
  ctx: ApplyThemeContext,
  root: HTMLElement = document.documentElement,
): void {
  const themeId = resolveThemeId(prefs.mode, ctx.systemPrefersDark);
  const variant = themeVariantForId(themeId);

  const overrides = ctx.overrides ?? {};
  const themeChanged =
    (lastThemeId !== null && lastThemeId !== themeId) ||
    JSON.stringify(overrides) !== appliedOverridesKey;
  if (themeChanged) {
    root.classList.add("zeros-no-transitions");
  }

  root.setAttribute("data-theme", variant);
  // styles/semantic-tokens.css sizes the chat's column from this.
  root.setAttribute("data-chat-width", prefs.chatWidth);
  applyOverrides(root, overrides);

  if (themeChanged && typeof window !== "undefined") {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        root.classList.remove("zeros-no-transitions");
      });
    });
  }
  lastThemeId = themeId;

  // The native background follows every paint so resize edges match. The main
  // process also saves it for the next launch's first frame, which paints the
  // saved theme, so a session-only theme is not saved.
  syncNativeWindowBackground(ctx.persistBackground ?? Object.keys(overrides).length === 0);
  syncNativeThemeMode(prefs.mode);
}

/** Report the theme MODE to the main process (`appearance_set_mode`):
 *  it persists the mode to userData (the durable copy localStorage —
 *  relocated under ~/Library/Caches — can't provide) and makes
 *  native chrome follow the app polarity. The MODE, not the resolved variant, is sent so System
 *  keeps native chrome AND the renderer's matchMedia on the live OS
 *  signal. Deduped — applyTheme also runs on OS flips and
 *  cross-window syncs where the mode hasn't changed. */
let lastReportedMode: string | null = null;
function syncNativeThemeMode(mode: AppearancePrefs["mode"]): void {
  if (!isElectron() || mode === lastReportedMode) return;
  lastReportedMode = mode;
  void nativeInvoke("appearance_set_mode", { mode }).catch(() => {
    /* bridge missing / command not registered — cosmetic, ignore */
  });
}

/** Keep the Electron BrowserWindow's pre-paint backgroundColor in sync
 *  with the theme's --bg1 — otherwise a light-theme user gets a dark
 *  flash at launch/resize (the main process persists the reported hex
 *  and uses it when creating the next window). Best-effort: no-ops in
 *  the browser dev harness, before the tokens stylesheet loads, or if
 *  the IPC bridge is missing. */
function syncNativeWindowBackground(persist: boolean): void {
  if (!isElectron()) return;
  const bg1 = resolveTokenValue("--bg1");
  if (!bg1) return;
  // Normalize whatever the token holds (our hsl() literals) to #rrggbb —
  // the one format both Electron's parser and the persisted-file
  // validator accept. Canvas fillStyle is the standard normalizer.
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = bg1;
  const hex = ctx.fillStyle;
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
  void nativeInvoke("window_set_background", persist ? { color: hex } : { color: hex, persist: false }).catch(() => {
    /* bridge missing / command not registered — cosmetic, ignore */
  });
}
