// ============================================
// MODULE: useDesignSystem
// PURPOSE: Reads a Design directory's design-system folder for the Design
//          system view: tokens.json and README.md together, then a component's
//          README.md and preview.html when the view opens it. Reads are keyed
//          by checkout and directory; a reload keeps the last confirmed read
//          of the same key on screen.
// USED IN: DesignSystemView
// ============================================

import { useCallback, useEffect, useRef, useState } from "react";

import { readWorkspaceFile, writeWorkspaceFile, type ReadFileResult } from "../../platform/files";
import { applyDesignSystemTokenEdit, type DesignSystemTokenEdit } from "./design-system-edit";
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

const isMissing = (result: ReadFileResult | null) => !result || (result.kind === "error" && MISSING.test(result.error ?? ""));
const textOf = (result: ReadFileResult | null) => result?.kind === "text" && typeof result.content === "string" ? result.content : null;

export async function readDesignSystem(folder: string, directory: string): Promise<DesignSystemRead> {
  const paths = designSystemPaths(directory);
  const [tokens, readme] = await Promise.all([
    readWorkspaceFile(folder, paths.tokens),
    readWorkspaceFile(folder, paths.readme).catch(() => null),
  ]);
  const readmeText = textOf(readme);
  if (isMissing(tokens)) return readmeText === null ? { status: "missing" } : { status: "invalid", readme: readmeText };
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
      // A failed revalidation keeps the confirmed system on screen.
      const kept = read.status === "error" ? confirmedReads.get(key) : undefined;
      if (!kept) confirm(key, read);
      setState({ key, read: kept ?? read, refreshing: false });
    };
    readDesignSystem(folder, directory).then(settle, (error: unknown) =>
      settle({ status: "error", message: error instanceof Error ? error.message : String(error) }));
  }, [enabled, key, folder, directory, revision, reloads]);

  const reload = useCallback(() => setReloads((count) => count + 1), []);
  const adopt = useCallback((source: string) => {
    if (!key) return;
    setState((current) => {
      if (current.key !== key || current.read.status !== "ready") return current;
      const tokens = parseDesignSystemTokens(source);
      if (!tokens) return current;
      const read: DesignSystemRead = { ...current.read, tokens, source };
      confirm(key, read);
      return { ...current, read };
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
  result && result.kind !== "text" && !isMissing(result) ? result.error ?? "This file could not be read." : null;

/** One component's README and preview, read while its card is open. */
export function useDesignSystemComponent(
  folder: string | null,
  directory: string | null,
  name: string | null,
  revision: unknown,
): DesignSystemComponentFiles | null {
  const key = folder && directory && name ? `${folder}\u0000${directory}\u0000${name}` : null;
  const [state, setState] = useState<{ key: string; files: DesignSystemComponentFiles } | null>(null);
  useEffect(() => {
    if (!key || !folder || !directory || !name) return;
    let current = true;
    const paths = designSystemPaths(directory);
    void Promise.all([
      readWorkspaceFile(folder, paths.componentReadme(name)).catch(() => null),
      readWorkspaceFile(folder, paths.componentPreview(name)).catch(() => null),
      readWorkspaceFile(folder, paths.previewCss).catch(() => null),
    ]).then(([readme, preview, css]) => {
      if (current) setState({ key, files: { readme: textOf(readme), preview: textOf(preview), css: textOf(css), error: readError(readme) ?? readError(preview) } });
    });
    return () => { current = false; };
  }, [key, folder, directory, name, revision]);
  return state && state.key === key ? state.files : null;
}

export interface DesignSystemEdits {
  /** Writes one edit to tokens.json; resolves to the error shown, or null. */
  apply: (edit: DesignSystemTokenEdit) => Promise<string | null>;
  error: string | null;
  dismiss: () => void;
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
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const source = system.read.status === "ready" ? system.read.source : null;
  const base = useRef(source);
  base.current = source;
  const { adopt, reload } = system;

  const apply = useCallback((edit: DesignSystemTokenEdit) => {
    const run = queue.current.then(async (): Promise<string | null> => {
      const current = base.current;
      if (!folder || !directory || current === null) return "The design system isn't loaded.";
      const next = applyDesignSystemTokenEdit(current, edit);
      if (!next.ok) {
        setError(next.message);
        return next.message;
      }
      try {
        const result = await writeWorkspaceFile(folder, designSystemPaths(directory).tokens, next.source, { expectedContent: current });
        if (!result || result.kind === "error") {
          const changed = !result || /changed|expected|modified/i.test(result.error ?? "");
          const message = changed
            ? "tokens.json changed since it was read. Showing the latest; make the change again."
            : result.error ?? "tokens.json could not be saved.";
          setError(message);
          if (changed) reload();
          return message;
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(message);
        return message;
      }
      base.current = next.source;
      adopt(next.source);
      setError(null);
      return null;
    });
    queue.current = run.catch(() => null);
    return run;
  }, [adopt, directory, folder, reload]);

  return { apply, error, dismiss: useCallback(() => setError(null), []) };
}
