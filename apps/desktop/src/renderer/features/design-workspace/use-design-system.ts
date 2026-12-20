// ============================================
// MODULE: useDesignSystem
// PURPOSE: Reads a Design directory's design-system folder for the Design
//          system view: tokens.json and README.md together, then a component's
//          README.md and preview.html when the view opens it. Reads are keyed
//          by checkout and directory; a reload keeps the last confirmed read
//          of the same key on screen.
// USED IN: DesignSystemView
// ============================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { readWorkspaceFile, writeWorkspaceFile, type ReadFileResult } from "../../platform/files";
import { loadWorkspaceFiles, peekWorkspaceFiles } from "../../shell/workspace-files-cache";
import { applyDesignSystemTokenEdit, designSystemTokenEntry, type DesignSystemTokenEdit } from "./design-system-edit";
import { designSystemPaths, parseDesignSystemTokens, type DesignSystemTokens } from "./design-system-files";

export type DesignSystemRead =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "invalid"; readme: string | null }
  | { status: "error"; message: string }
  /** `source` is tokens.json as read: an edit writes over exactly this text. */
  | { status: "ready"; tokens: DesignSystemTokens; readme: string | null; source: string };

export interface DesignSystemState {
  read: DesignSystemRead;
  /** True while a reload runs behind a confirmed read. */
  refreshing: boolean;
  reload: () => void;
  /** Shows a tokens.json this view just wrote, without waiting for the read. */
  adopt: (source: string) => void;
}

const MISSING = /no longer exists|ENOENT|not found/i;
const CACHE_LIMIT = 8;

/** The last confirmed read per checkout and directory, so reopening the view
 * shows it at once while it revalidates. */
const confirmedReads = new Map<string, DesignSystemRead>();

function confirm(key: string, read: DesignSystemRead) {
  confirmedReads.delete(key);
  confirmedReads.set(key, read);
  if (confirmedReads.size > CACHE_LIMIT) confirmedReads.delete(confirmedReads.keys().next().value!);
}

/** No such file: a read that found nothing, not one that failed. */
export const designSystemFileMissing = (result: ReadFileResult | null) => !result || (result.kind === "error" && MISSING.test(result.error ?? ""));
const textOf = (result: ReadFileResult | null) => result?.kind === "text" && typeof result.content === "string" ? result.content : null;

export async function readDesignSystem(folder: string, directory: string): Promise<DesignSystemRead> {
  const paths = designSystemPaths(directory);
  const [tokens, readme] = await Promise.all([
    readWorkspaceFile(folder, paths.tokens),
    readWorkspaceFile(folder, paths.readme).catch(() => null),
  ]);
  const readmeText = textOf(readme);
  if (designSystemFileMissing(tokens)) return readmeText === null ? { status: "missing" } : { status: "invalid", readme: readmeText };
  const source = textOf(tokens);
  if (source === null) {
    if (tokens?.kind === "too-large") return { status: "error", message: "tokens.json is too large to show." };
    return { status: "error", message: tokens?.error ?? "tokens.json could not be read." };
  }
  const parsed = parseDesignSystemTokens(source);
  return parsed ? { status: "ready", tokens: parsed, readme: readmeText, source } : { status: "invalid", readme: readmeText };
}

export function useDesignSystem(folder: string | null, directory: string | null, enabled: boolean, revision: unknown): DesignSystemState {
  const key = folder && directory ? `${folder}\u0000${directory}` : null;
  const [state, setState] = useState<{ key: string | null; read: DesignSystemRead; refreshing: boolean }>(() => {
    const cached = key ? confirmedReads.get(key) : undefined;
    return cached ? { key, read: cached, refreshing: false } : { key: null, read: { status: "loading" }, refreshing: false };
  });
  const [reloads, setReloads] = useState(0);
  const latest = useRef(0);

  useEffect(() => {
    if (!enabled || !key || !folder || !directory) return;
    const request = ++latest.current;
    const cached = confirmedReads.get(key);
    setState((current) => current.key === key && current.read.status !== "loading"
      ? { ...current, refreshing: true }
      : cached ? { key, read: cached, refreshing: true } : { key, read: { status: "loading" }, refreshing: false });
    const settle = (read: DesignSystemRead) => {
      if (latest.current !== request) return;
      // A failed revalidation keeps the confirmed system on screen; a new
      // failure replaces an old one.
      const stored = confirmedReads.get(key);
      const kept = read.status === "error" && stored?.status !== "error" ? stored : undefined;
      if (!kept) confirm(key, read);
      setState({ key, read: kept ?? read, refreshing: false });
    };
    readDesignSystem(folder, directory).then(settle, (error: unknown) =>
      settle({ status: "error", message: error instanceof Error ? error.message : String(error) }));
  }, [enabled, key, folder, directory, revision, reloads]);

  const reload = useCallback(() => setReloads((count) => count + 1), []);
  const adopt = useCallback((source: string) => {
    if (!key) return;
    // A read that started before this write must not land after it.
    latest.current += 1;
    setState((current) => {
      if (current.key !== key || current.read.status !== "ready") return current;
      const tokens = parseDesignSystemTokens(source);
      if (!tokens) return current;
      const read: DesignSystemRead = { ...current.read, tokens, source };
      confirm(key, read);
      return { ...current, read, refreshing: false };
    });
  }, [key]);
  return {
    read: state.key === key ? state.read : { status: "loading" },
    refreshing: state.key === key && state.refreshing,
    reload,
    adopt,
  };
}

export interface DesignSystemComponentFiles {
  readme: string | null;
  preview: string | null;
  /** The folder's shared preview.css. */
  css: string | null;
  /** Why the README or preview could not be read, when it exists. */
  error: string | null;
}

const readError = (result: ReadFileResult | null) =>
  result && result.kind !== "text" && !designSystemFileMissing(result) ? result.error ?? "This file could not be read." : null;

/** Confirmed component reads by checkout, directory and name, so a card
 * that mounts again shows its last read at once while it revalidates. */
const componentReads = new Map<string, DesignSystemComponentFiles>();
const COMPONENT_CACHE_LIMIT = 80;
/** Reads in flight, shared by every card that asks for the same file at the
 * same revision (preview.css is one read for the whole list). */
const sharedReads = new Map<string, Promise<ReadFileResult | null>>();
const revisionIds = new WeakMap<object, number>();
let nextRevisionId = 0;

function revisionKey(revision: unknown): string {
  if (typeof revision !== "object" || revision === null) return String(revision);
  let id = revisionIds.get(revision);
  if (id === undefined) revisionIds.set(revision, (id = ++nextRevisionId));
  return `#${id}`;
}

function sharedRead(folder: string, path: string, revision: string): Promise<ReadFileResult | null> {
  const key = `${folder}\u0000${path}\u0000${revision}`;
  let read = sharedReads.get(key);
  if (!read) {
    read = readWorkspaceFile(folder, path).catch(() => null);
    sharedReads.set(key, read);
    // Keep it only while it runs: a later revision reads again.
    void read.finally(() => sharedReads.delete(key));
  }
  return read;
}

/** One component's README and preview. Reads start only while `enabled`
 * (the card is on screen and the view active); a confirmed read is kept. */
export function useDesignSystemComponent(
  folder: string | null,
  directory: string | null,
  name: string | null,
  revision: unknown,
  enabled = true,
): DesignSystemComponentFiles | null {
  const key = folder && directory && name ? `${folder}\u0000${directory}\u0000${name}` : null;
  const [state, setState] = useState<{ key: string; files: DesignSystemComponentFiles } | null>(() => {
    const cached = key ? componentReads.get(key) : undefined;
    return key && cached ? { key, files: cached } : null;
  });
  useEffect(() => {
    if (!enabled || !key || !folder || !directory || !name) return;
    let current = true;
    const paths = designSystemPaths(directory);
    const rev = revisionKey(revision);
    void Promise.all([
      sharedRead(folder, paths.componentReadme(name), rev),
      sharedRead(folder, paths.componentPreview(name), rev),
      sharedRead(folder, paths.previewCss, rev),
    ]).then(([readme, preview, css]) => {
      const files = { readme: textOf(readme), preview: textOf(preview), css: textOf(css), error: readError(readme) ?? readError(preview) };
      componentReads.delete(key);
      componentReads.set(key, files);
      if (componentReads.size > COMPONENT_CACHE_LIMIT) componentReads.delete(componentReads.keys().next().value!);
      if (current) setState({ key, files });
    });
    return () => { current = false; };
  }, [enabled, key, folder, directory, name, revision]);
  if (state && state.key === key) return state.files;
  return key ? componentReads.get(key) ?? null : null;
}

export interface DesignSystemDeleted {
  section: string;
  name: string;
  entry: Record<string, unknown>;
  index: number;
}

export interface DesignSystemEdits {
  /** Writes one edit to tokens.json; resolves to the error shown, or null. */
  apply: (edit: DesignSystemTokenEdit) => Promise<string | null>;
  error: string | null;
  dismiss: () => void;
  /** The last token deleted, until Undo or another edit. */
  deleted: DesignSystemDeleted | null;
  undo: () => void;
  dismissDeleted: () => void;
}

/** Edits from the view, one at a time, each over the text the last one
 * wrote. A file changed elsewhere since the read is never overwritten: the
 * write is refused and the view reads the file again. */
export function useDesignSystemEdits(
  folder: string | null,
  directory: string | null,
  system: DesignSystemState,
): DesignSystemEdits {
  const [error, setError] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<DesignSystemDeleted | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const source = system.read.status === "ready" ? system.read.source : null;
  const base = useRef(source);
  base.current = source;
  const { adopt, reload } = system;

  const apply = useCallback((edit: DesignSystemTokenEdit) => {
    const run = queue.current.then(async (): Promise<string | null> => {
      const current = base.current;
      const fail = (message: string) => {
        setError(message);
        return message;
      };
      if (!folder || !directory || current === null) return fail("The design system isn’t loaded yet.");
      const next = applyDesignSystemTokenEdit(current, edit);
      if (!next.ok) return fail(next.message);
      // Undo needs the entry exactly as this write removes it.
      const removed = edit.kind === "delete" ? designSystemTokenEntry(current, edit.section, edit.token) : null;
      try {
        const result = await writeWorkspaceFile(folder, designSystemPaths(directory).tokens, next.source, { expectedContent: current });
        if (!result) return fail("tokens.json could not be saved here.");
        if (result.kind !== "success") {
          const changed = /file changed|changed on disk|cannot be safely compared/i.test(result.error ?? "");
          if (changed) reload();
          return fail(changed
            ? "tokens.json changed since it was read. Showing the latest; make the change again."
            : result.error ?? "tokens.json could not be saved.");
        }
      } catch (cause) {
        return fail(cause instanceof Error ? cause.message : String(cause));
      }
      base.current = next.source;
      adopt(next.source);
      setError(null);
      setDeleted(removed && edit.kind === "delete" ? { section: edit.section, name: edit.token, ...removed } : null);
      return null;
    });
    queue.current = run.catch(() => null);
    return run;
  }, [adopt, directory, folder, reload]);

  const undo = useCallback(() => {
    if (!deleted) return;
    void apply({ kind: "restore", section: deleted.section, entry: deleted.entry, index: deleted.index });
  }, [apply, deleted]);

  return {
    apply,
    error,
    dismiss: useCallback(() => setError(null), []),
    deleted,
    undo,
    dismissDeleted: useCallback(() => setDeleted(null), []),
  };
}

const underRoot = (all: readonly string[], root: string) => all.filter((path) => path.startsWith(root));

/** Every file in the design-system folder, from the workspace's shared file
 * listing (tracked and untracked, not ignored). Null until a listing exists. */
export function useDesignSystemFolderListing(
  folder: string | null,
  directory: string | null,
  revision: unknown,
  enabled: boolean,
): readonly string[] | null {
  const root = directory ? `${designSystemPaths(directory).root}/` : null;
  const [state, setState] = useState<{ folder: string; files: readonly string[] } | null>(null);
  useEffect(() => {
    if (!enabled || !folder || !root) return;
    let current = true;
    // The shared cache dedupes the scan and keeps the last confirmed list.
    loadWorkspaceFiles(folder).then(
      (all) => { if (current) setState({ folder, files: all }); },
      () => { /* The last list, or the files tokens.json implies, stays. */ },
    );
    return () => { current = false; };
  }, [enabled, folder, root, revision]);
  const all = state && state.folder === folder ? state.files : folder ? peekWorkspaceFiles(folder) : null;
  return useMemo(() => (all && root ? underRoot(all, root) : null), [all, root]);
}
