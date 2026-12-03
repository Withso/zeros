import { create } from "zustand";

export const TERMINAL_PANEL_DEFAULT_PCT = 50;
export const TERMINAL_PANEL_MIN_PCT = 5;
export const TERMINAL_PANEL_MAX_PCT = 95;

// ── Seam geometry ─────────────────────────────────────────
// These live in this leaf module (not in the resizer component) because
// BOTH the drag clamp and the panel's CSS `flex-basis: clamp(...)` are
// built from them. Two spellings of the same floor is how a drag ends up
// clamping against one bound while CSS renders another — the snap-back
// the proportional-columns work removed. See the lockstep test in
// apps/desktop/src/renderer/shell/__tests__/workspace-pane-sizing.test.ts.

/** The panel's own pixel floor while expanded. */
export const TERMINAL_PANEL_MIN_PX = 140;
/** Workbench's pixel floor — the panel may never grow past it. */
export const WORKBENCH_CONTENT_MIN_PX = 180;
/** The 1px seam between workbench and the panel. */
export const TERMINAL_SEAM_PX = 1;
/** Panel height beyond which workbench would breach its floor. */
export const TERMINAL_PANEL_MAX_OFFSET_PX =
  WORKBENCH_CONTENT_MIN_PX + TERMINAL_SEAM_PX;

/** The panel's committed height, as a percentage of workbench. The seam uses a
 *  direct `flex-basis` override during live movement, then writes this once on
 *  release; changing an inherited custom property every frame would otherwise
 *  invalidate the complete xterm descendant tree. */
export const TERMINAL_PANEL_HEIGHT_VAR = "--zeros-terminal-panel-height";

const LEGACY_DEFAULT_KEY = "zeros:terminal-panel:layout-v2";
const STORAGE_KEY = "zeros:terminal-panel:layout-by-scope-v1";
const MAX_LAYOUTS = 200;

export interface TerminalPanelLayout {
  expanded: boolean;
  heightPct: number;
}

export const DEFAULT_TERMINAL_PANEL_LAYOUT: Readonly<TerminalPanelLayout> =
  Object.freeze({
    expanded: true,
    heightPct: TERMINAL_PANEL_DEFAULT_PCT,
  });

export function clampTerminalPanelHeightPct(value: number): number {
  if (!Number.isFinite(value)) return TERMINAL_PANEL_DEFAULT_PCT;
  return Math.max(
    TERMINAL_PANEL_MIN_PCT,
    Math.min(TERMINAL_PANEL_MAX_PCT, value),
  );
}

/** Validate a persisted layout without trusting arbitrary localStorage data. */
export function normalizeTerminalPanelLayout(
  value: unknown,
): TerminalPanelLayout {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { ...DEFAULT_TERMINAL_PANEL_LAYOUT };
  const record = value as Record<string, unknown>;
  return {
    expanded: typeof record.expanded === "boolean" ? record.expanded : true,
    heightPct: clampTerminalPanelHeightPct(
      typeof record.heightPct === "number"
        ? record.heightPct
        : TERMINAL_PANEL_DEFAULT_PCT,
    ),
  };
}

/** The persisted layout, validated. Exported because the pre-render boot
 *  path publishes the height as an inherited CSS variable before React's
 *  first render — see apps/desktop/src/renderer/shell/boot-layout-vars.ts. */
export function readPersistedTerminalPanelLayout(): TerminalPanelLayout {
  try {
    const raw = window.localStorage.getItem(LEGACY_DEFAULT_KEY);
    if (raw) return normalizeTerminalPanelLayout(JSON.parse(raw));
  } catch {
    // Browser storage is optional during boot and server rendering.
  }
  return DEFAULT_TERMINAL_PANEL_LAYOUT;
}

function loadLayouts(): ReadonlyMap<string, TerminalPanelLayout> {
  const layouts = new Map<string, TerminalPanelLayout>();
  try {
    const entries: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(entries)) {
      for (const entry of entries.slice(-MAX_LAYOUTS)) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && entry[0])
          layouts.set(entry[0], normalizeTerminalPanelLayout(entry[1]));
      }
    }
  } catch {
    // Leave the shared default in effect if saved overrides cannot be read.
  }
  return layouts;
}

interface TerminalPanelLayoutState {
  defaultLayout: TerminalPanelLayout;
  layouts: ReadonlyMap<string, TerminalPanelLayout>;
  setExpanded(expanded: boolean, scope: string): void;
  setHeightPct(heightPct: number, scope: string): void;
  /** Double-click behavior: expanded, exactly centered. */
  reset(scope: string): void;
  clearFolders(removed: (scope: string) => boolean): void;
}

export function selectTerminalPanelLayout(
  state: TerminalPanelLayoutState,
  scope: string,
): TerminalPanelLayout {
  return state.layouts.get(scope) ?? state.defaultLayout;
}

function persistLayouts(layouts: ReadonlyMap<string, TerminalPanelLayout>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...layouts]));
  } catch {
    // Keep the in-memory layout if browser storage is unavailable.
  }
}

export const useTerminalPanelLayoutStore = create<TerminalPanelLayoutState>(
  (set) => {
    const update = (scope: string, change: Partial<TerminalPanelLayout>) => {
      set((state) => {
        const previous = selectTerminalPanelLayout(state, scope);
        const layout = { ...previous, ...change };
        if (layout.expanded === previous.expanded && layout.heightPct === previous.heightPct)
          return state;
        const layouts = new Map(state.layouts);
        layouts.delete(scope);
        layouts.set(scope, layout);
        if (layouts.size > MAX_LAYOUTS) layouts.delete(layouts.keys().next().value!);
        persistLayouts(layouts);
        return { layouts };
      });
    };
    return {
      defaultLayout: readPersistedTerminalPanelLayout(),
      layouts: loadLayouts(),
      setExpanded: (expanded, scope) => update(scope, { expanded }),
      setHeightPct: (heightPct, scope) => update(scope, { heightPct: clampTerminalPanelHeightPct(heightPct) }),
      reset: (scope) => update(scope, DEFAULT_TERMINAL_PANEL_LAYOUT),
      clearFolders(removed) {
        set((state) => {
          const layouts = new Map([...state.layouts].filter(([scope]) => !removed(scope)));
          if (layouts.size === state.layouts.size) return state;
          persistLayouts(layouts);
          return { layouts };
        });
      },
    };
  },
);
