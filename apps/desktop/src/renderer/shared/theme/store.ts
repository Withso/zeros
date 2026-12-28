import "./code-font";
import {
  colorThemePreferenceSchema,
  PERSONAL_PREFERENCE_STORAGE,
} from "@zeros/protocol/personal-preferences";
import {
  flushPreferenceWrites,
  onPersonalPreferencesAccepted,
  readPreferenceCache,
  writePreferenceCache,
  subscribePreferenceCache,
} from "../../platform/personal-preferences";
import type { ThemeColorInput, ThemeProblem } from "./theme-generator";
import { DEFAULT_THEME, isDefaultPalette, parseTheme } from "./theme-schema";
// ──────────────────────────────────────────────────────────
// Appearance store — useSyncExternalStore + localStorage
// ──────────────────────────────────────────────────────────
//
// 2026-05-26: trimmed to a single `mode` field. The hue +
// intensity sliders were removed; tokens are now concrete HSL
// values in zeros-tokens.css. Storage key bumped v1 → v2 so any
// stale slider state from the v1 key is ignored.
//
// 2026-07-12: codeTheme resolution reworked. Storage holds only
// EXPLICIT per-variant picks (StoredAppearancePrefs.codeThemes);
// the public prefs expose the id RESOLVED for the current
// variant, re-derived on every mode change / OS appearance flip.
// The old model computed the variant default once at module load
// and then persisted it as if the user had picked it, which froze
// every light-theme user onto dark syntax colors (invisible code
// on the white editor/terminal/diff surfaces).
//
// Why useSyncExternalStore and not Context/Zustand:
//   - Theme reads happen on every render of every theme-aware
//     component. useSyncExternalStore is the React-blessed way to
//     read external state without re-render storms.
//   - Theme application has to happen BEFORE first paint to avoid
//     a flash of wrong colors. We apply on module load (synchronous
//     localStorage read) and again whenever prefs change.
//   - Cross-tab / cross-window sync via the StorageEvent listener
//     keeps multiple Zeros windows aligned without IPC plumbing.
// ──────────────────────────────────────────────────────────

import { applyTheme } from "./derive";
import {
  DEFAULT_STORED_PREFS,
  STORAGE_KEY,
  isChatWidth,
  resolveThemeId,
  resolveVariant,
  themeVariantForId,
  type AppearancePrefs,
  type StoredAppearancePrefs,
  type ThemeId,
  type ThemeVariant,
} from "./prefs";
import {
  migrateLegacyCodeTheme,
  resolveCodeThemeForVariant,
} from "./code-themes";

// One-time cleanup of the v1 key (slider-era schema). Runs on module
// load; harmless on subsequent loads after the key is gone.
try {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem("zeros.appearance.v1");
  }
} catch {
  /* private mode / quota — ignore */
}

/** Validate/migrate a raw storage payload into the current stored shape.
 *  Shared by the load path and the cross-window StorageEvent path, so a
 *  stale-version window can't inject a retired mode or a legacy codeTheme
 *  shape that the load path would have migrated. */
function normalizeStored(parsed: unknown): StoredAppearancePrefs {
  if (!parsed || typeof parsed !== "object") return DEFAULT_STORED_PREFS;
  const raw = parsed as {
    mode?: unknown;
    codeTheme?: unknown;
    codeThemes?: unknown;
    chatWidth?: unknown;
  };
  // "high-contrast" was removed in 2026-05-15 — any saved value of
  // that mode migrates to "system" silently. The retired variant
  // modes (orka-night / neutral / zeros-blue / zeros-shade, removed
  // 2026-07-07 when Zeros Shade became the single :root theme) and the
  // `orka-black` warm dark palette (2026-08 → retired 2026-09-14) all fall
  // through to the default ("dark") the same way.
  const rawMode = raw.mode as string | undefined;
  const mode: StoredAppearancePrefs["mode"] =
    rawMode === "high-contrast"
      ? "system"
      : rawMode === "system" || rawMode === "light" || rawMode === "dark"
        ? rawMode
        : DEFAULT_STORED_PREFS.mode;
  // Per-variant picks. Slot values are validated lazily by
  // resolveCodeThemeForVariant (unknown/wrong-polarity id → variant default),
  // so accept any string here and let the registry clamp it. A legacy
  // single-slot string (pre-2026-07-12 schema) migrates by its appearance;
  // "default" — the value the old store froze for users who never picked —
  // migrates to "no pick" so the default finally follows the variant.
  const slots = raw.codeThemes as { dark?: unknown; light?: unknown } | null;
  const codeThemes: StoredAppearancePrefs["codeThemes"] =
    slots && typeof slots === "object"
      ? {
          ...(typeof slots.dark === "string" ? { dark: slots.dark } : {}),
          ...(typeof slots.light === "string" ? { light: slots.light } : {}),
        }
      : typeof raw.codeTheme === "string"
        ? migrateLegacyCodeTheme(raw.codeTheme)
        : {};
  // Absent before the setting existed, so a missing or unknown width is Normal.
  const chatWidth = isChatWidth(raw.chatWidth)
    ? raw.chatWidth
    : DEFAULT_STORED_PREFS.chatWidth;
  return { mode, codeThemes, chatWidth };
}

/** The userData-persisted theme mode, exposed by the Electron preload
 *  (window.ts `appearance_set_mode` → main → additionalArguments →
 *  preload). This is the DURABLE copy: localStorage lives under the
 *  OS-purgeable Caches dir (main.ts relocates sessionData), so a cache
 *  purge would otherwise silently reset a light-theme user to dark.
 *  Explicit picks (codeThemes) aren't mirrored — after a purge they fall
 *  back to the variant defaults, which are theme-correct. */
function durableModeFallback(): StoredAppearancePrefs["mode"] | null {
  if (typeof window === "undefined") return null;
  const m = (window as { __ZEROS_APPEARANCE_MODE__?: unknown })
    .__ZEROS_APPEARANCE_MODE__;
  return m === "system" || m === "light" || m === "dark" ? m : null;
}

function readStoredPrefs(): StoredAppearancePrefs {
  try {
    const raw = readPreferenceCache(STORAGE_KEY);
    if (!raw) {
      const mode = durableModeFallback();
      return mode ? { ...DEFAULT_STORED_PREFS, mode } : DEFAULT_STORED_PREFS;
    }
    return normalizeStored(JSON.parse(raw));
  } catch {
    return DEFAULT_STORED_PREFS;
  }
}

function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Stored (explicit picks) vs public (resolved) state. `prefs.codeTheme` is
 *  always the concrete registry id whose appearance matches `variant`; both
 *  are recomputed together by refresh() so snapshots stay consistent. */
let stored: StoredAppearancePrefs = readStoredPrefs();
let prefersDark = systemPrefersDark();
let themeId: ThemeId = resolveThemeId(stored.mode, prefersDark);
let variant: ThemeVariant = themeVariantForId(themeId);
let prefs: AppearancePrefs = derivePrefs(stored, variant);
const subscribers = new Set<() => void>();

/** The colour theme picked in Settings → Appearance is a This Mac preference
 *  kept in zeros.db (`color_theme`); this key is its synchronous cache. */
export const COLOR_THEME_PREFERENCE_KEY = PERSONAL_PREFERENCE_STORAGE.color_theme;

/** A paint-only cache of the saved theme, written from the store's value: the
 *  same theme with the token values last generated for each variant, so the
 *  window's prepaint (index.html) paints them before any script has loaded.
 *  It is read as the theme only until the store first answers (the first
 *  launch after an update, which imports it once, or a window with no local
 *  engine). */
export const COLOR_THEME_STORAGE_KEY = "zeros.appearance.theme.v1";

interface SavedColorTheme {
  theme: ThemeColorInput;
  /** The last look that wasn't a built-in one, for the page's Custom tile. */
  custom?: ThemeColorInput;
  vars: Partial<Record<ThemeVariant, Record<string, string>>>;
}

function colorInput(raw: unknown): ThemeColorInput {
  const { base, accent, contrast } = parseTheme(raw).theme;
  return { base, accent, contrast };
}

const TOKEN_NAME = /^--[a-z0-9-]+$/;
const TOKEN_COLOR = /^hsl\([\d.\s%/]+\)$/;

function readPaintCache(): SavedColorTheme | null {
  try {
    const raw = localStorage.getItem(COLOR_THEME_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { theme?: unknown; custom?: unknown; vars?: unknown };
    const theme = colorInput(parsed?.theme);
    const custom = parsed?.custom ? colorInput(parsed.custom) : undefined;
    // The cache is painted onto <html> before anything regenerates it, so
    // only token names with plain colour values get through.
    const vars: SavedColorTheme["vars"] = {};
    const rawVars = parsed?.vars && typeof parsed.vars === "object" ? (parsed.vars as Record<string, unknown>) : {};
    for (const v of ["dark", "light"] as const) {
      const map = rawVars[v];
      if (!map || typeof map !== "object") continue;
      const entries = Object.entries(map as Record<string, unknown>);
      if (entries.every(([name, value]) => TOKEN_NAME.test(name) && typeof value === "string" && TOKEN_COLOR.test(value))) {
        vars[v] = Object.fromEntries(entries) as Record<string, string>;
      }
    }
    // Intensity 0 paints the shipped palette, so nothing cached applies.
    return { theme, ...(custom ? { custom } : {}), vars: isDefaultPalette(theme) ? {} : vars };
  } catch {
    return null;
  }
}

const sameInput = (a: ThemeColorInput | undefined, b: ThemeColorInput | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** True once the store has answered in this window; from then on a missing
 *  preference means the shipped palette, whatever the paint cache holds. */
let storeAnswered = false;

/** The saved theme: the store's, with the paint cache's values when they were
 *  generated from it. An unreadable value, or one from a newer build, reads as
 *  none. */
function readSavedColorTheme(): SavedColorTheme | null {
  const cache = readPaintCache();
  let raw: string | null = null;
  try {
    raw = readPreferenceCache(COLOR_THEME_PREFERENCE_KEY);
  } catch {
    raw = null;
  }
  let stored: { theme: unknown; custom?: unknown } | null = null;
  if (raw !== null) {
    try {
      const parsed = colorThemePreferenceSchema.safeParse(JSON.parse(raw));
      if (parsed.success) stored = parsed.data;
    } catch {
      stored = null;
    }
  }
  if (!stored) return storeAnswered ? null : cache;
  const theme = colorInput(stored.theme);
  const custom = stored.custom ? colorInput(stored.custom) : undefined;
  const vars = cache && sameInput(cache.theme, theme) && !isDefaultPalette(theme) ? cache.vars : {};
  return { theme, ...(custom ? { custom } : {}), vars };
}

/** Save the theme in the store (through its cache); its values stay in the
 *  paint cache. A slider drag saves on every step, so the store write is held
 *  until the steps stop (or flushColorThemeSave); the outbox keeps it meanwhile. */
function writeColorThemePreference(next: SavedColorTheme | null): void {
  try {
    writePreferenceCache(
      COLOR_THEME_PREFERENCE_KEY,
      next ? JSON.stringify({ v: 1, theme: next.theme, ...(next.custom ? { custom: next.custom } : {}) }) : null,
      { coalesce: true },
    );
  } catch {
    /* quota / private mode: the theme still applies for this session */
  }
}

function writeSavedColorTheme(next: SavedColorTheme | null): void {
  try {
    if (next) localStorage.setItem(COLOR_THEME_STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(COLOR_THEME_STORAGE_KEY);
  } catch {
    /* quota / private mode: the theme still applies for this session */
  }
}

let saved: SavedColorTheme | null = readSavedColorTheme();

/** The colour theme on screen (theme-generator.ts), painted over the shipped
 *  palette: the saved one, or a session-only one from an agent or the dev
 *  hook (setColorTheme). Null is the shipped palette. */
let colorTheme: ThemeColorInput | null = saved?.theme ?? null;
let colorThemeIsSaved = true;
let generator: typeof import("./theme-generator") | null = null;
let overrides: Record<string, string> = {};
let problems: ThemeProblem[] = [];
let adjusted: string[] = [];
let colorThemeRequest = 0;
/** Bumped whenever painted token values may have changed (theme, mode or a
 *  generated theme), so JS readers of token values (xterm, canvas) re-read. */
let appThemeRevision = 0;
let paintedKey = "";

function derivePrefs(
  s: StoredAppearancePrefs,
  v: ThemeVariant,
): AppearancePrefs {
  return {
    mode: s.mode,
    chatWidth: s.chatWidth,
    codeTheme: resolveCodeThemeForVariant(s.codeThemes[v], v).id,
  };
}

function persist(next: StoredAppearancePrefs): void {
  try {
    writePreferenceCache(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* quota / private mode — fall through, next read returns defaults */
  }
}

function emit(): void {
  for (const fn of subscribers) fn();
}

/** Re-resolve variant + public prefs from `stored`, apply to the document,
 *  and notify. The prefs object is rebuilt every time, so useSyncExternalStore
 *  consumers see a fresh snapshot even when only the RESOLVED side changed
 *  (e.g. an OS appearance flip in "system" mode — mode string identical, but
 *  variant and therefore codeTheme differ). */
function refresh(): void {
  prefersDark = systemPrefersDark();
  themeId = resolveThemeId(stored.mode, prefersDark);
  variant = themeVariantForId(themeId);
  prefs = derivePrefs(stored, variant);
  paint();
  emit();
}

function paint(): void {
  const generated = colorTheme && generator ? generator.generateTheme(colorTheme, variant) : null;
  const cached = colorThemeIsSaved ? saved?.vars[variant] : undefined;
  overrides = generated?.vars ?? cached ?? {};
  problems = generated?.problems ?? [];
  adjusted = generated?.adjusted ?? [];
  // The native window background is saved for the next launch's first frame,
  // which paints the saved theme, so a session-only theme must not be saved.
  applyTheme(prefs, { systemPrefersDark: prefersDark, overrides, persistBackground: !colorTheme || colorThemeIsSaved });
  if (generated && colorThemeIsSaved && saved && JSON.stringify(cached) !== JSON.stringify(generated.vars)) {
    saved = { ...saved, vars: { ...saved.vars, [variant]: generated.vars } };
    writeSavedColorTheme(saved);
  }
  const key = `${themeId}|${JSON.stringify(overrides)}`;
  if (key !== paintedKey) {
    paintedKey = key;
    appThemeRevision += 1;
  }
  const state = colorThemeState;
  const theme = colorTheme ?? DEFAULT_COLOR_THEME;
  if (
    state.theme !== theme ||
    state.custom !== (saved?.custom ?? null) ||
    state.saved !== colorThemeIsSaved ||
    state.adjusted.join() !== adjusted.join() ||
    JSON.stringify(state.problems) !== JSON.stringify(problems)
  ) {
    colorThemeState = { theme, custom: saved?.custom ?? null, saved: colorThemeIsSaved, adjusted, problems };
  }
}

const DEFAULT_COLOR_THEME: ThemeColorInput = Object.freeze({
  base: DEFAULT_THEME.base,
  accent: DEFAULT_THEME.accent,
  contrast: DEFAULT_THEME.contrast,
});

export interface ColorThemeState {
  /** The look on screen; the shipped palette's inputs when none is set. */
  theme: ThemeColorInput;
  custom: ThemeColorInput | null;
  /** False while a session-only theme (setColorTheme) is showing. */
  saved: boolean;
  adjusted: string[];
  problems: ThemeProblem[];
}

let colorThemeState: ColorThemeState = {
  theme: DEFAULT_COLOR_THEME,
  custom: null,
  saved: true,
  adjusted: [],
  problems: [],
};

/** Stable between paints, for useSyncExternalStore. */
export function getColorThemeState(): ColorThemeState {
  return colorThemeState;
}

/** Changes on every repaint that can change token values; key JS token
 *  reads (resolveTokenValue) on this, never on the mode alone. */
export function getAppThemeRevision(): number {
  return appThemeRevision;
}

/** Apply a generated colour theme for this session only, or null to go back
 *  to the saved one (the shipped palette when none is saved). Resolves once
 *  the generator has loaded and the theme is painted, with what the generator
 *  could not solve, the tokens it had to move ("accent"
 *  when a chosen accent was changed) and notes on input it replaced or clamped.
 *  A call made while an earlier one waits for the generator wins. Input comes
 *  from agents and the dev hook, so it goes through parseTheme: missing or
 *  out-of-range fields take defaults and a bad value is never stored, since a
 *  stored theme is regenerated on every later mode switch. */
export async function setColorTheme(
  input: unknown,
): Promise<{ problems: ThemeProblem[]; adjusted: string[]; notes: string[] }> {
  const request = ++colorThemeRequest;
  let next: ThemeColorInput | null = null;
  let notes: string[] = [];
  if (input != null) {
    const parsed = parseTheme(input);
    const { base, accent, contrast } = parsed.theme;
    next = { base, accent, contrast };
    notes = parsed.notes;
  }
  if ((next || saved) && !generator) generator = await import("./theme-generator");
  if (request === colorThemeRequest) {
    colorTheme = next ?? saved?.theme ?? null;
    colorThemeIsSaved = next === null;
    refresh();
  }
  return { problems, adjusted, notes };
}

/** Save a colour theme on this Mac and show it, or null for the shipped
 *  palette. A theme at Intensity 0 is still saved, so its hue stays put.
 *  `custom` is remembered for the page's Custom tile (undefined keeps the
 *  last one). Input goes through parseTheme like setColorTheme's. The look
 *  changes once the generator has loaded; the latest call wins. */
export async function saveColorTheme(input: unknown, options: { custom?: unknown } = {}): Promise<void> {
  const request = ++colorThemeRequest;
  const next = input == null ? null : colorInput(input);
  const custom = options.custom === undefined ? saved?.custom : colorInput(options.custom);
  if (next && !generator) generator = await import("./theme-generator");
  if (request !== colorThemeRequest) return;
  // Going back to the shipped palette keeps the Custom tile's look.
  saved = next || custom ? { theme: next ?? DEFAULT_COLOR_THEME, ...(custom ? { custom } : {}), vars: {} } : null;
  writeColorThemePreference(saved);
  // A theme is written by paint() below together with its generated values,
  // so a slider drag costs one write per step.
  if (!next) writeSavedColorTheme(saved);
  colorTheme = next;
  colorThemeIsSaved = true;
  refresh();
}

/** Save the colour theme in the store now rather than when edits pause: a drag ended. */
export function flushColorThemeSave(): void {
  flushPreferenceWrites();
}

export function getPrefs(): AppearancePrefs {
  return prefs;
}

/** The resolved app variant ("dark" | "light") — what data-theme carries.
 *  Cached alongside prefs so it's a stable useSyncExternalStore snapshot. */
export function getVariant(): ThemeVariant {
  return variant;
}

/** The concrete visual theme canvas/xterm renderers key their token
 *  re-reads on. Equal to the variant now that Dark and Light are the only
 *  palettes. */
export function getThemeId(): ThemeId {
  return themeId;
}

export function setPrefs(patch: Partial<AppearancePrefs>): void {
  if (patch.mode !== undefined) {
    stored = { ...stored, mode: patch.mode };
  }
  if (patch.chatWidth !== undefined) {
    stored = { ...stored, chatWidth: patch.chatWidth };
  }
  if (patch.codeTheme !== undefined) {
    // An explicit pick lands in the slot of the variant the user is looking
    // at (resolved AFTER any mode change in the same patch). Only this write
    // path persists a codeTheme — defaults are derived, never stored.
    const v = resolveVariant(stored.mode, systemPrefersDark());
    stored = {
      ...stored,
      codeThemes: { ...stored.codeThemes, [v]: patch.codeTheme },
    };
  }
  persist(stored);
  refresh();
}

export function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

// Apply on module load — runs before React mounts so first paint has
// the user's last-saved prefs (no flash of default theme).
if (typeof document !== "undefined") {
  paint();
  // The cached values painted above may predate a generator change, so the
  // saved theme is regenerated once the generator loads.
  if (colorTheme) {
    void import("./theme-generator").then((g) => {
      generator ??= g;
      refresh();
    });
  }
}

// Console-accessible API for ad-hoc theme testing without shipping a
// settings UI. Same hook works in dev and prod.
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).zerosAppearance = {
    getPrefs,
    setPrefs,
    subscribe,
    setColorTheme,
    saveColorTheme,
  };
}

// Cross-tab + system-mode reactivity.
if (typeof window !== "undefined") {
  // Reflect system theme changes when mode === "system". refresh() rebuilds
  // the prefs object (variant + resolved codeTheme change), so JS consumers
  // re-render too — not just the CSS. Previously this emitted a reference-
  // equal prefs object and every useSyncExternalStore consumer bailed,
  // leaving terminals/diffs on the old variant's resolved colors.
  if (window.matchMedia) {
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemChange = () => {
      if (stored.mode === "system") refresh();
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onSystemChange);
    } else if (typeof mql.addListener === "function") {
      mql.addListener(onSystemChange);
    }
    // Chromium delivers no change event while the window is hidden or
    // occluded, so an OS flip made then is missed; re-check on show and focus.
    const onPageShown = () => {
      if (stored.mode === "system" && systemPrefersDark() !== prefersDark) refresh();
    };
    window.addEventListener("focus", onPageShown);
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onPageShown);
    }
  }

  // Cross-window sync — when another Zeros window writes prefs, mirror
  // them here so both windows stay aligned without IPC plumbing. The
  // payload goes through the same normalizeStored as the load path.
  window.addEventListener("storage", (e) => {
    if (e.key === COLOR_THEME_PREFERENCE_KEY || e.key === COLOR_THEME_STORAGE_KEY) {
      followSavedColorTheme();
      return;
    }
    if (e.key !== STORAGE_KEY || !e.newValue) return;
    try {
      stored = normalizeStored(JSON.parse(e.newValue));
      refresh();
    } catch {
      /* malformed payload — ignore */
    }
  });
}

/** Show the saved theme as the store (or another window) now has it, and
 *  bring the paint cache in line. A session-only theme stays on screen. */
function followSavedColorTheme(): void {
  const next = readSavedColorTheme();
  const changed =
    !sameInput(next?.theme, saved?.theme) ||
    !sameInput(next?.custom, saved?.custom) ||
    JSON.stringify(next?.vars ?? {}) !== JSON.stringify(saved?.vars ?? {});
  if (!changed) return;
  saved = next;
  if (!sameInput(readPaintCache()?.theme, saved?.theme) || !sameInput(readPaintCache()?.custom, saved?.custom))
    writePaintCache();
  if (!colorThemeIsSaved) {
    refresh();
    return;
  }
  colorTheme = saved?.theme ?? null;
  if (colorTheme && !generator) {
    void import("./theme-generator").then((g) => {
      generator ??= g;
      refresh();
    });
  }
  refresh();
}

/** The paint cache for the saved theme, with its values for both variants, so
 *  the next launch's prepaint never starts from the shipped palette. paint()
 *  only fills the variant on screen, and nothing while a session-only theme shows. */
function writePaintCache(): void {
  const theme = saved?.theme;
  if (!saved || !theme || isDefaultPalette(theme)) {
    writeSavedColorTheme(saved);
    return;
  }
  if (!generator) {
    writeSavedColorTheme(saved);
    void import("./theme-generator").then((g) => {
      generator ??= g;
      if (saved && sameInput(saved.theme, theme)) writePaintCache();
    });
    return;
  }
  const vars = { ...saved.vars };
  for (const v of ["dark", "light"] as const) vars[v] ??= generator.generateTheme(theme, v).vars;
  saved = { ...saved, vars };
  writeSavedColorTheme(saved);
}

onPersonalPreferencesAccepted(() => {
  storeAnswered = true;
  followSavedColorTheme();
});

subscribePreferenceCache(STORAGE_KEY, () => {
  stored = readStoredPrefs();
  refresh();
});
