import type { FileContents, FileDiffMetadata } from "@pierre/diffs";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import { CHANGES_LOADING_CACHE_KEY } from "./changes-diff-data";
import type { ChangedFile } from "./changes-parse";
import {
  markConflictScrollRangeMeasured,
  markConflictScrollRangeRendered,
  settleConflictScrollRangeProtection,
  type ConflictScrollRangeProtection,
} from "./changes-diff-scroll-range";

export type ChangesDiffPostRenderPhase = "mount" | "update" | "unmount";
export type ChangesDiffRepresentation = "file" | "diff";

type ConflictStyleEntry = {
  file: FileContents;
  card: { css: string };
};

export function createChangesDiffPostRenderHandler({
  cwd,
  byPath,
  measureConflictViewport,
  onConflictItemRendered,
  getConflictStyle,
  finishRender,
  labelGutter,
  setLoadingState,
  syncRowsStyle,
}: {
  cwd: string;
  byPath: ReadonlyMap<string, ChangedFile>;
  measureConflictViewport: (root: ParentNode) => void;
  onConflictItemRendered: (
    path: string,
    representation: ChangesDiffRepresentation,
    completed: boolean,
  ) => void;
  getConflictStyle: (path: string) => ConflictStyleEntry | undefined;
  finishRender: (node: HTMLElement) => void;
  labelGutter: (node: HTMLElement) => void;
  setLoadingState: (node: HTMLElement, loading: boolean) => void;
  syncRowsStyle: (node: HTMLElement, css: string | null) => void;
}): (
  node: HTMLElement,
  instance: unknown,
  phase: ChangesDiffPostRenderPhase,
) => void {
  return (node, instance, phase) => {
    finishRender(node);
    labelGutter(node);
    const target = changesDiffPostRenderTarget(instance);
    const file = target?.file;
    const path = target?.path;
    const isLoading =
      file?.cacheKey?.startsWith(`${CHANGES_LOADING_CACHE_KEY}:`) === true;
    setLoadingState(node, isLoading);
    const changedFile = path ? byPath.get(path) : undefined;
    const localConflictItem =
      !isCloudWorkspace(cwd) && changedFile?.status === "conflicted";
    if (path && localConflictItem)
      node.dataset.changesConflictPath = path;
    else delete node.dataset.changesConflictPath;
    if (isLoading && changedFile?.status === "conflicted")
      measureConflictViewport(node);
    const entry = path ? getConflictStyle(path) : undefined;
    syncRowsStyle(
      node,
      entry && file && (entry.file === file || entry.file.contents === file.contents)
        ? entry.card.css
        : null,
    );
    const representation = target?.representation;
    const completed =
      representation === "diff" ||
      (representation === "file" && !isLoading && file?.cacheKey != null);
    if (path && localConflictItem && !isLoading && phase !== "unmount")
      onConflictItemRendered(path, representation ?? "file", completed);
  };
}

export function handleChangesDiffConflictItemRendered(
  path: string,
  {
    active,
    isLocal,
    scroller,
    isCollapsed,
    key,
    getProtection,
    setProtection,
    isCurrent,
    paddingTop,
    paddingBottom,
    onRangeSettled,
  }: {
    active: boolean;
    isLocal: boolean;
    scroller: Pick<HTMLElement, "scrollHeight" | "clientHeight" | "firstElementChild"> | null;
    isCollapsed: (path: string) => boolean;
    key: string;
    getProtection: () => ConflictScrollRangeProtection | null;
    setProtection: (protection: ConflictScrollRangeProtection | null) => void;
    isCurrent: () => boolean;
    paddingTop: number;
    paddingBottom: number;
    onRangeSettled: (reservation: number, previousReservation: number) => void;
  },
): void {
  const current = getProtection();
  if (
    !active ||
    !isLocal ||
    !scroller ||
    isCollapsed(path) ||
    !current ||
    current.key !== key
  )
    return;
  const rendered = markConflictScrollRangeRendered(current, key, path);
  if (!rendered || rendered === current) return;
  setProtection(rendered);
  if (!isCurrent()) return;
  const measurement = {
    key,
    path,
    scrollHeight: scroller.scrollHeight,
    scaffoldHeight:
      scroller.firstElementChild?.getBoundingClientRect().height ?? 0,
    clientHeight: scroller.clientHeight,
    paddingTop,
    paddingBottom,
  };
  const measured = markConflictScrollRangeMeasured(rendered, key, path);
  const settled = settleConflictScrollRangeProtection(measured, measurement);
  setProtection(settled.protection);
  onRangeSettled(settled.reservation, rendered.reservation);
}

export function changesDiffPostRenderTarget(
  instance: unknown,
): {
  path: string;
  file?: FileContents;
  representation: ChangesDiffRepresentation;
} | null {
  if (!instance || typeof instance !== "object") return null;
  const rendered = instance as {
    type?: string;
    file?: FileContents;
    fileDiff?: FileDiffMetadata;
  };
  if (rendered.type === "file" && rendered.file)
    return {
      path: rendered.file.name,
      file: rendered.file,
      representation: "file",
    };
  if (
    (rendered.type === "diff" || rendered.type === "file-diff") &&
    rendered.fileDiff
  )
    return { path: rendered.fileDiff.name, representation: "diff" };
  return null;
}
