// The composer editor's dragged height is one preference on this device,
// shared by every chat and the Create page. A dragged height holds the editor
// at that height (a short draft no longer snaps back); null keeps the default:
// the editor fits its text up to a 200px cap.

export const COMPOSER_EDITOR_DEFAULT_MAX_HEIGHT = 200;
/** Read by the editor's max-height class; set on the composer card. */
export const COMPOSER_EDITOR_MAX_HEIGHT_VAR = "--composer-editor-max-height";
/** Read by the editor's min-height class; set beside the cap. */
export const COMPOSER_EDITOR_MIN_HEIGHT_VAR = "--composer-editor-min-height";
const STORAGE_KEY = "zeros:composer-editor-max-height:v1";

/** Between the default cap and half the pane (never below the default). */
export function clampComposerEditorMaxHeight(raw: number, paneHeight: number): number {
  const ceiling = Math.max(COMPOSER_EDITOR_DEFAULT_MAX_HEIGHT, Math.floor(paneHeight / 2));
  if (!Number.isFinite(raw)) return COMPOSER_EDITOR_DEFAULT_MAX_HEIGHT;
  return Math.round(Math.min(Math.max(raw, COMPOSER_EDITOR_DEFAULT_MAX_HEIGHT), ceiling));
}

function load(): number | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    const value = raw == null ? NaN : Number(raw);
    return Number.isFinite(value) && value >= COMPOSER_EDITOR_DEFAULT_MAX_HEIGHT ? Math.round(value) : null;
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();
let stored: number | null = load();

export function getComposerEditorMaxHeight(): number | null {
  return stored;
}

/** Commit a drag (or null to reset) and update every mounted composer. */
export function setComposerEditorMaxHeight(value: number | null): void {
  const next = value != null && Number.isFinite(value) && value >= COMPOSER_EDITOR_DEFAULT_MAX_HEIGHT
    ? Math.round(value) : null;
  if (next === stored) return;
  stored = next;
  try {
    if (next == null) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, String(next));
  } catch {
    /* private mode / quota: keep the in-memory value */
  }
  for (const listener of listeners) listener();
}

export function subscribeComposerEditorMaxHeight(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
