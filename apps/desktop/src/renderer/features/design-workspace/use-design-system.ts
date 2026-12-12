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

import { readWorkspaceFile, type ReadFileResult } from "../../platform/files";
import { designSystemPaths, parseDesignSystemTokens, type DesignSystemTokens } from "./design-system-files";

export type DesignSystemRead =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "invalid"; readme: string | null }
  | { status: "error"; message: string }
  | { status: "ready"; tokens: DesignSystemTokens; readme: string | null };

export interface DesignSystemState {
  read: DesignSystemRead;
  /** True while a reload runs behind a confirmed read. */
  refreshing: boolean;
  reload: () => void;
}

const MISSING = /no longer exists|ENOENT|not found/i;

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
  return parsed ? { status: "ready", tokens: parsed, readme: readmeText } : { status: "invalid", readme: readmeText };
}

export function useDesignSystem(folder: string | null, directory: string | null, enabled: boolean, revision: unknown): DesignSystemState {
  const key = folder && directory ? `${folder}\u0000${directory}` : null;
  const [state, setState] = useState<{ key: string | null; read: DesignSystemRead; refreshing: boolean }>({
    key: null,
    read: { status: "loading" },
    refreshing: false,
  });
  const [reloads, setReloads] = useState(0);
  const latest = useRef(0);

  useEffect(() => {
    if (!enabled || !key || !folder || !directory) return;
    const request = ++latest.current;
    setState((current) => current.key === key && current.read.status !== "loading"
      ? { ...current, refreshing: true }
      : { key, read: { status: "loading" }, refreshing: false });
    readDesignSystem(folder, directory).then(
      (read) => { if (latest.current === request) setState({ key, read, refreshing: false }); },
      (error: unknown) => {
        if (latest.current !== request) return;
        setState({ key, read: { status: "error", message: error instanceof Error ? error.message : String(error) }, refreshing: false });
      },
    );
  }, [enabled, key, folder, directory, revision, reloads]);

  const reload = useCallback(() => setReloads((count) => count + 1), []);
  return {
    read: state.key === key ? state.read : { status: "loading" },
    refreshing: state.key === key && state.refreshing,
    reload,
  };
}

export interface DesignSystemComponentFiles {
  readme: string | null;
  preview: string | null;
  /** The folder's shared preview.css. */
  css: string | null;
}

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
      if (current) setState({ key, files: { readme: textOf(readme), preview: textOf(preview), css: textOf(css) } });
    });
    return () => { current = false; };
  }, [key, folder, directory, name, revision]);
  return state && state.key === key ? state.files : null;
}
