import { useSyncExternalStore } from "react";

export type EditorKeybindings = "default" | "vim";
export interface FileEditorPreferences {
  autoSave: boolean;
  diffView: boolean;
  lineNumbers: boolean;
  wordWrap: boolean;
  gitBlame: boolean;
  /** The source editor's keys; Diff view always uses the default ones. */
  keybindings: EditorKeybindings;
}
type Toggle = {
  [K in keyof FileEditorPreferences]: FileEditorPreferences[K] extends boolean ? K : never;
}[keyof FileEditorPreferences];
const KEY = "zeros:file-editor:v1";
const DEFAULTS: FileEditorPreferences = {
  autoSave: true,
  diffView: false,
  lineNumbers: true,
  wordWrap: true,
  gitBlame: false,
  keybindings: "default",
};
const FIELDS = Object.keys(DEFAULTS) as (keyof FileEditorPreferences)[];
const TOGGLES = FIELDS.filter(
  (field): field is Toggle => typeof DEFAULTS[field] === "boolean",
);
const listeners = new Set<() => void>();
function read(): FileEditorPreferences {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (value && typeof value === "object") {
      const stored = value as Partial<Record<keyof FileEditorPreferences, unknown>>;
      // A value stored before an option existed keeps that option's default.
      const next = { ...DEFAULTS };
      for (const field of TOGGLES) {
        const value = stored[field];
        if (typeof value === "boolean") next[field] = value;
      }
      if (stored.keybindings === "vim") next.keybindings = "vim";
      return next;
    }
  } catch {
    /* private mode or malformed preferences */
  }
  return DEFAULTS;
}
let snapshot = read();
export const getFileEditorPreferences = (): FileEditorPreferences => snapshot;
export function subscribeFileEditorPreferences(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useFileEditorPreferences(): FileEditorPreferences {
  return useSyncExternalStore(
    subscribeFileEditorPreferences,
    getFileEditorPreferences,
    getFileEditorPreferences,
  );
}
export function setFileEditorPreferences(
  update: Partial<FileEditorPreferences>,
): void {
  const next = { ...snapshot, ...update };
  if (FIELDS.every((field) => next[field] === snapshot[field])) return;
  snapshot = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(snapshot));
  } catch {
    /* private mode */
  }
  for (const listener of listeners) listener();
}
