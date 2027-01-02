import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { createPortal } from "react-dom";
import {
  CodeView,
  type CodeViewHandle,
  type CodeViewItem,
} from "@pierre/diffs/react";
import {
  DEFAULT_CODE_VIEW_LAYOUT,
  type CodeViewLineSelection,
  type FileContents,
  type FileDiffMetadata,
} from "@pierre/diffs";
import {
  parseMergeConflicts,
  type ConflictChoice,
  type MergeConflictParseResult,
} from "@zeros/protocol/merge-conflicts";
import {
  AlignJustify,
  Columns2,
  ChevronDown,
  Copy,
  Check,
  CircleAlert,
  ChevronsDownUp,
  ChevronsUpDown,
  MoreHorizontal,
  Eye,
  FileDiff,
  MessageSquarePlus,
  Pencil,
} from "lucide-react";
import {
  Badge,
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  Tooltip,
} from "@/renderer/shared/ui/primitives";
import type { FileChangeStatus } from "@/renderer/platform/git";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { useWorkbenchStatusSource } from "../tab-status";
import { FileTypeIcon } from "@/renderer/features/agent/composer-editor/file-type-icon";
import { useCodeFontRevision } from "@/renderer/shared/theme/code-font";
import { useCodeTheme } from "@/renderer/shared/theme/use-code-theme";
import { finishDiffRender } from "@/renderer/shared/theme/diff-theme";
import { savedScrollOffset, useScrollMemory } from "../../scroll-memory";
import {
  prefetchWorkspaceFileRead,
  type WorkspaceFileDiffQuery,
} from "../../workspace-file-data-cache";
import { inWorkspaceFolder } from "@/renderer/state/workspace-repositories";
import { useShortcutText } from "@/renderer/state/shortcuts";
import { useOpenFileInWorkbench, useOpenLinkedFileInWorkbench } from "../use-open-file";
import { MarkdownPreview } from "./markdown-preview";
import { ChangesFindBar } from "./changes-find-bar";
import { ChangesImageCompare } from "./changes-image-compare";
import { newSideIsWorktree, svgPicture, type ChangesImages } from "./changes-image-diff";
import {
  canPreviewChange,
  changePreviewShown,
  isNewChange,
  isSvgChange,
  setChangePreview,
} from "./changes-preview";
import type { ChangedFile } from "./changes-parse";
import { FilePathLabel } from "./review-shared-components";
import { CHANGE_EDIT_INTENT, canEditChangedFile } from "./changes-open-intent";
import { shouldSkipInitialLocalConflictNavigation } from "./changes-selection";
import { setDiffStyle, useDiffStyle } from "./diff-style-store";
import { setHideComments, setHideWhitespace, useHideWhitespace } from "./changes-view-preferences";
import { useChangesComments } from "./use-changes-comments";
import {
  hashString,
  isFileViewed,
  setFileViewed,
  useViewedVersion,
} from "./use-viewed-files";
import {
  changesFileOnScreen,
  useViewedHotkey,
} from "./use-viewed-hotkey";
import {
  changesDiffDataKey,
  changesDiffDataWeight,
  CHANGES_LOADING_CACHE_KEY,
  conflictViewportReservationLines,
  renderedDiffLineHeight,
  changesDiffLoadingState,
  changesLoadingCacheKey,
  showsChangesImages,
  cachedInitialChangesDiff as initial,
  loadingDiffContents,
  loadChangesDiffData,
  peekChangesDiffData,
  retainChangesDiffData,
  placeholderFileContents,
  TOO_BIG,
  type ChangesDiffData,
} from "./changes-diff-data";
import {
  beginConflictScrollRangeProtection,
  changesDiffScrollKey,
  getRememberedConflictScrollOffset,
  getRememberedConflictScrollRange,
  rememberConflictScrollRange,
  releaseConflictScrollRangeProtection,
  requiredTrailingScrollRange,
  shouldApplyConflictScrollMeasurement,
  shouldProtectVisibleConflictRead,
  type ConflictScrollRangeProtection,
} from "./changes-diff-scroll-range";
import { resolvedConflictCodeViewItem } from "./changes-conflict-item";
import {
  createChangesDiffPostRenderHandler,
  handleChangesDiffConflictItemRendered,
  type ChangesDiffRepresentation,
} from "./changes-diff-post-render";
import {
  diffViewVersion,
  diffViewVersionWithPlaceholderContents,
} from "./diff-view-version";
import { cn } from "@/renderer/shared/ui/cn";
import {
  changesDiffOptions,
  setChangesDiffLoadingState,
} from "./changes-diff-options";
import { useCodeReview } from "@/renderer/features/code-review/use-code-review";
import { drawnDiff, useDiffSelection } from "@/renderer/features/code-review/use-diff-selection";
import { useInlineReview } from "@/renderer/features/code-review/use-inline-review";
import {
  reviewAnnotationVersion,
  type ReviewAnnotationPayload,
} from "@/renderer/features/code-review/review-annotations";
import { retainReviewCodeViewItem } from "@/renderer/features/code-review/review-code-view-items";
import { ReviewFeedback } from "@/renderer/features/code-review/review-feedback";
import {
  labelReviewGutter,
  REVIEW_GUTTER_CSS,
} from "@/renderer/features/code-review/review-pierre-options";
import type { CodeReviewExternalSource } from "@/renderer/features/code-review/review-thread-model";
import { reviewContentRevision, reviewThreadPlacement } from "@/renderer/features/code-review/review-anchors";
import { ConflictNavigator } from "@/renderer/features/code-review/conflict-navigator";
import { reviewStepTargets } from "@/renderer/features/code-review/review-comment-stepper";
import {
  ReviewCommentSteps,
  useReviewCommentSteps,
} from "@/renderer/features/code-review/review-comment-steps";
import {
  cloudTargetForValue,
  cloudWorkspaceKey,
  isCloudWorkspace,
} from "@/renderer/platform/bridge/cloud-workspace-key";
import {
  consumeReviewCommentReveal,
  requestReviewCommentReveal,
  useReviewCommentReveal,
} from "@/renderer/features/code-review/review-comment-reveal";
import {
  ConflictAnnotationView,
  conflictAnnotations,
  conflictRowsStyle,
  syncConflictRowsStyle,
  type ConflictAnnotation,
} from "@/renderer/features/code-review/merge-conflict-pierre";
import {
  actionableConflicts,
  stepConflict,
} from "@/renderer/features/code-review/merge-conflict-rows";
import { acceptCardConflict } from "./changes-conflict-accept";
import { changesReviewOptions } from "./changes-review-options";

interface Props {
  active: boolean;
  files: ChangedFile[];
  selected: string | null;
  onFindFile?: (path: string) => void;
  selectionRequest: number;
  /** A file another surface asked Changes to open; it outranks restored scroll. */
  requestedFile?: string;
  workspaceId: string;
  cwd: string;
  ownerKey: string;
  refreshKey: number;
  queryForFile: (file: ChangedFile) => WorkspaceFileDiffQuery;
  toolbarContainer: HTMLElement | null;
  reviewExternal?: CodeReviewExternalSource;
  /** Only a caller displaying a confirmed published PR-head diff supplies this. */
  reviewPrRevision?: string;
  /** Reads everything Changes shows again. */
  onRefresh?: () => void;
}

/** Review threads, plus a conflicted card's accept rows and notice, or a
 *  card's rendered page, pictures or one sentence. */
type ChangesAnnotationPayload = ReviewAnnotationPayload & {
  conflict?: ConflictAnnotation;
  markdown?: { path: string; text: string };
  images?: { path: string; images: ChangesImages };
  sentence?: string;
};

/** A Markdown or SVG card in Preview is an empty file whose one file-level
 *  annotation is the rendered page or picture: Pierre measures it like a review thread,
 *  so the stream's geometry stays its own. One item per page text. */
const markdownPreviewItems = new Map<
  string,
  {
    text: string;
    file: FileContents;
    annotations: NonNullable<Extract<CodeViewItem<ChangesAnnotationPayload>, { type: "file" }>["annotations"]>;
    versions: [open: number, collapsed: number];
  }
>();
const markdownPreviewKey = (ownerKey: string, path: string) => JSON.stringify([ownerKey, path]);
function markdownPreviewItem(
  ownerKey: string,
  path: string,
  text: string,
  collapsed: boolean,
): Extract<CodeViewItem<ChangesAnnotationPayload>, { type: "file" }> {
  const key = markdownPreviewKey(ownerKey, path);
  let entry = markdownPreviewItems.get(key);
  if (entry?.text !== text) {
    const version = `markdown-preview:${text}`;
    entry = {
      text,
      file: placeholderFileContents(path, "", `markdown-preview:${hashString(text)}`),
      annotations: [{
        lineNumber: 0,
        metadata: {
          id: "markdown-preview",
          threads: [],
          ...(isSvgChange(path) ? { images: { path, images: { after: svgPicture(text) } } } : { markdown: { path, text } }),
        },
      }],
      versions: [diffViewVersion(version, "open"), diffViewVersion(version, "collapsed")],
    };
    markdownPreviewItems.delete(key);
    markdownPreviewItems.set(key, entry);
    while (markdownPreviewItems.size > 64) markdownPreviewItems.delete(markdownPreviewItems.keys().next().value!);
  }
  return {
    id: path,
    type: "file",
    file: entry.file,
    annotations: entry.annotations,
    collapsed,
    version: entry.versions[collapsed ? 1 : 0],
  };
}

/** A changed image, or a file that's too big, is like a Markdown page: an empty file whose one
 *  file-level annotation is its pictures or its sentence. `identity` tells one from the next. */
function annotationOnlyItem(
  ownerKey: string,
  path: string,
  kind: "image-preview" | "too-big",
  identity: string,
  payload: Pick<ChangesAnnotationPayload, "images" | "sentence">,
  collapsed: boolean,
): Extract<CodeViewItem<ChangesAnnotationPayload>, { type: "file" }> {
  const key = markdownPreviewKey(ownerKey, path);
  const text = `\0${kind}:${identity}`;
  let entry = markdownPreviewItems.get(key);
  if (entry?.text !== text) {
    const version = `${kind}:${identity}`;
    entry = {
      text,
      file: placeholderFileContents(path, "", `${kind}:${hashString(identity)}`),
      annotations: [{ lineNumber: 0, metadata: { id: kind, threads: [], ...payload } }],
      versions: [diffViewVersion(version, "open"), diffViewVersion(version, "collapsed")],
    };
    markdownPreviewItems.delete(key);
    markdownPreviewItems.set(key, entry);
    while (markdownPreviewItems.size > 64) markdownPreviewItems.delete(markdownPreviewItems.keys().next().value!);
  }
  return {
    id: path,
    type: "file",
    file: entry.file,
    annotations: entry.annotations,
    collapsed,
    version: entry.versions[collapsed ? 1 : 0],
  };
}

/** Hides the empty preview file's line chrome; the page spans the card. */
const MARKDOWN_PREVIEW_CSS = "[data-gutter]{display:none}[data-line-annotation]{grid-column:1/-1}";

/** One parse, row style and annotation list per conflicted snapshot. */
interface ConflictCard {
  parsed: MergeConflictParseResult;
  css: string;
  annotations: NonNullable<
    Extract<CodeViewItem<ChangesAnnotationPayload>, { type: "file" }>["annotations"]
  >;
}
type ConflictLineAnchor = {
  key: string;
  fileKey: string;
  side: "old" | "new";
  line: string;
  offset: number;
  stickyOffset: number;
  intentRevision: number;
  restoreSubmittedRepresentation?: ChangesDiffRepresentation;
  restoreConfirmed?: boolean;
};
const conflictCards = new WeakMap<FileContents, ConflictCard>();
const emptyConflictViewportReservations = new Map<string, number>();

/** A card without a diff: a conflict's own lines, one still being read, or a
 *  picture, a preview or a message. */
function shownContents(file: FileContents): "lines" | "loading" | "other" {
  if (conflictCards.has(file)) return "lines";
  return file.cacheKey?.startsWith(`${CHANGES_LOADING_CACHE_KEY}:`) ? "loading" : "other";
}

function copyFailed(error: unknown): void {
  toast.error("Couldn't copy the diff", {
    description: error instanceof Error ? error.message : String(error),
  });
}

function composedElements(root: ParentNode, selector: string): HTMLElement[] {
  const roots: ParentNode[] = [root];
  const seenRoots = new Set<ParentNode>([root]);
  const matches: HTMLElement[] = [];
  for (let index = 0; index < roots.length; index++) {
    const current = roots[index]!;
    if (current instanceof HTMLElement && current.matches(selector))
      matches.push(current);
    if (current instanceof HTMLElement && current.shadowRoot && !seenRoots.has(current.shadowRoot)) {
      seenRoots.add(current.shadowRoot);
      roots.push(current.shadowRoot);
    }
    for (const element of Array.from(
      current.querySelectorAll<HTMLElement>("*"),
    )) {
      if (element.matches(selector)) matches.push(element);
      if (element.shadowRoot && !seenRoots.has(element.shadowRoot)) {
        seenRoots.add(element.shadowRoot);
        roots.push(element.shadowRoot);
      }
    }
  }
  return matches;
}

function toggleChangedFileViewed(workspaceId: string, file: ChangedFile): void {
  setFileViewed(
    workspaceId,
    file.path,
    !isFileViewed(workspaceId, file.path),
    file.hash ?? hashString(file.patch),
  );
}

function headerTopsByPath(scroller: HTMLElement): Map<string, number> {
  const tops = new Map<string, number>();
  for (const header of composedElements(scroller, '[data-testid="changes-diff-header"]')) {
    const path = header.dataset.filePath;
    if (path) tops.set(path, header.getBoundingClientRect().top);
  }
  return tops;
}

function conflictItemForPath(
  scroller: HTMLElement,
  path: string,
): HTMLElement | null {
  return (
    composedElements(scroller, "[data-changes-conflict-path]").find(
      (node) => node.dataset.changesConflictPath === path,
    ) ?? null
  );
}

function conflictLineSide(row: HTMLElement): "old" | "new" {
  return row.dataset.lineType === "change-deletion" ||
    row.hasAttribute("data-alt-line")
    ? "old"
    : "new";
}

function conflictLineNumber(row: HTMLElement): string | null {
  return row.dataset.altLine ?? row.dataset.line ?? null;
}

function captureVisibleConflictLineAnchor(
  scroller: HTMLElement,
  path: string,
  key: string,
  intentRevision: number,
): ConflictLineAnchor | null {
  const item = conflictItemForPath(scroller, path);
  if (!item) return null;
  const viewport = scroller.getBoundingClientRect();
  const stickyBottom = composedElements(item, '[data-testid="changes-diff-header"]')
    .filter((header) => {
      const rect = header.getBoundingClientRect();
      return (
        rect.top <= viewport.top + 1 &&
        rect.bottom > viewport.top
      );
    })
    .reduce(
      (bottom, header) =>
        Math.max(bottom, header.getBoundingClientRect().bottom),
      viewport.top,
    );
  const rows = composedElements(item, "[data-line]")
    .map((row) => ({ row, rect: row.getBoundingClientRect() }))
    .filter(({ rect }) =>
      rect.top < viewport.bottom && rect.bottom > stickyBottom,
    )
    .sort((first, second) => first.rect.top - second.rect.top);
  const firstFullyVisible = rows.find(({ rect }) => rect.top >= stickyBottom);
  const visible = firstFullyVisible ?? rows[0];
  if (!visible) return null;
  const line = conflictLineNumber(visible.row);
  if (!line) return null;
  return {
    key,
    fileKey: path,
    side: conflictLineSide(visible.row),
    line,
    offset: visible.rect.top - viewport.top,
    stickyOffset: stickyBottom - viewport.top,
    intentRevision,
  };
}

function conflictLineAnchorRow(
  scroller: HTMLElement,
  anchor: ConflictLineAnchor,
): HTMLElement | null {
  const item = conflictItemForPath(scroller, anchor.fileKey);
  if (!item) return null;
  return (
    composedElements(item, "[data-line]").find(
      (row) =>
        conflictLineNumber(row) === anchor.line &&
        conflictLineSide(row) === anchor.side,
    ) ?? null
  );
}

function isConflictItemVisible(scroller: HTMLElement, path: string): boolean {
  const viewport = scroller.getBoundingClientRect();
  const node = conflictItemForPath(scroller, path);
  if (!node) return false;
  const rect = node.getBoundingClientRect();
  return rect.bottom > viewport.top && rect.top < viewport.bottom;
}

function conflictCard(file: FileContents, readOnly: boolean): ConflictCard {
  const known = conflictCards.get(file);
  if (known) return known;
  const parsed = parseMergeConflicts(file.contents);
  const card = {
    parsed,
    // A card is resolved, not commented on: no comment + on its numbers.
    css: `${conflictRowsStyle(parsed)}[data-utility-button]{display:none}`,
    annotations: conflictAnnotations<ChangesAnnotationPayload>(parsed, {
      canAccept: !readOnly,
      readOnlyNotice: "Open the live editable file to resolve these conflicts.",
      payload: (conflict, id) => ({ id, threads: [], conflict }),
    }),
  };
  conflictCards.set(file, card);
  return card;
}

/** Cloud keys compare case-insensitively; Local ids and roots are exact. */
function revealOwner(value: string): string {
  try {
    const cloud = cloudTargetForValue(value);
    return cloud ? cloudWorkspaceKey(cloud) : value;
  } catch {
    return value;
  }
}

/** State whose updates give the same object when React runs them again, as it
 *  does in every render that leaves an earlier, less urgent update waiting. A
 *  new Map each time is new data to every card, and drawing the cards asks for
 *  the next render, up to React's update limit. */
function useReplayableState<T>(initial: () => T) {
  const [value, setValue] = useState(initial);
  const update = useCallback((next: (old: T) => T) => {
    let last: { old: T; next: T } | undefined;
    setValue((old) => {
      if (last?.old !== old) last = { old, next: next(old) };
      return last.next;
    });
  }, []);
  return [value, update] as const;
}

function previewVersion(file: ChangedFile): string {
  return `${file.hash ?? hashString(file.patch)}:${file.status}`;
}

type InlineReviewOptions = ReturnType<typeof useInlineReview>["options"];

/** Pierre rebuilds every rendered item when its options change. A retained
 * viewer is inert while hidden, so its line-selection controls cannot be used
 * there; keep the options it last showed, and hand Pierre a new object only
 * when a visible viewer's options actually differ. */
function useRetainedReviewOptions(options: InlineReviewOptions, active: boolean): InlineReviewOptions {
  const retained = useRef(options);
  const current = retained.current;
  if (active && current !== options && (Object.keys(options) as (keyof InlineReviewOptions)[])
    .some((key) => current[key] !== options[key])) retained.current = options;
  return retained.current;
}

/** One Pierre virtualizer owns all visible files and lines. Switching to one
 * file changes its items, not the comparison or the per-file folding state. */
export function ChangesDiffViewer({
  active,
  files,
  selected,
  onFindFile,
  selectionRequest,
  requestedFile,
  workspaceId,
  cwd,
  ownerKey,
  refreshKey,
  queryForFile,
  toolbarContainer,
  reviewExternal,
  reviewPrRevision,
  onRefresh,
}: Props) {
  const view = useRef<CodeViewHandle<ChangesAnnotationPayload, undefined>>(null);
  // Kept in a ref so a tab-list change doesn't rebuild every card header.
  const openInWorkbench = useOpenFileInWorkbench();
  const openFile = useRef(openInWorkbench);
  openFile.current = openInWorkbench;
  const editFile = useCallback(
    (path: string) => openFile.current(inWorkspaceFolder(cwd, path).path, CHANGE_EDIT_INTENT),
    [cwd],
  );
  const warmFile = useCallback(
    (path: string) => prefetchWorkspaceFileRead(cwd, path),
    [cwd],
  );
  const openLinkedFile = useOpenLinkedFileInWorkbench();
  const openPreviewLink = useCallback(
    (target: string) => openLinkedFile(cwd, target),
    [openLinkedFile, cwd],
  );
  const [previewChoice, setPreviewChoice] = useState(0);
  const previewShown = useCallback(
    (file: ChangedFile) => changePreviewShown(ownerKey, file),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the session choice store is external; its version re-derives this
    [ownerKey, previewChoice],
  );
  const togglePreview = useCallback(
    (file: ChangedFile) => {
      setChangePreview(ownerKey, file.path, !changePreviewShown(ownerKey, file));
      setPreviewChoice((version) => version + 1);
    },
    [ownerKey],
  );
  const [previewTexts, setPreviewTexts] = useReplayableState(
    () => new Map<string, { version: string; refreshKey: number; text: string | null }>(),
  );
  const publishPreviewText = useCallback(
    (file: ChangedFile, read: { text: string | null } | "failed") =>
      setPreviewTexts((old) => {
        const version = previewVersion(file);
        const stored = old.get(file.path);
        // Like its diff, an unchanged file stays when a new read of it fails.
        const text = read !== "failed" ? read.text : stored?.version === version ? stored.text : null;
        if (stored?.version === version && stored.refreshKey === refreshKey && stored.text === text) return old;
        const next = new Map(old);
        next.delete(file.path);
        next.set(file.path, { version, refreshKey, text });
        while (next.size > 64) next.delete(next.keys().next().value!);
        return next;
      }),
    [refreshKey, setPreviewTexts],
  );
  /** The new version's text: a new file's from its list patch, else what
   *  the card's full read returned. Undefined until it is known; null when
   *  there is none to show. A shown page or picture stays while its file is
   *  read again, or every refresh would move the cards below it. */
  const previewState = useCallback(
    (file: ChangedFile): { text: string | null | undefined; current: boolean } => {
      const immediate = initial(file).copyText;
      if (immediate !== undefined && file.patch) return { text: immediate, current: true };
      const stored = previewTexts.get(file.path);
      const current = stored?.version === previewVersion(file) && stored.refreshKey === refreshKey;
      return { text: current ? stored.text : stored?.text ?? undefined, current };
    },
    [previewTexts, refreshKey],
  );
  const shown = files;
  const shownPaths = useMemo(() => shown.map((file) => file.path), [shown]);
  const review = useCodeReview({
    cwd,
    workspaceId,
    active,
    refreshKey,
    external: reviewExternal,
  });
  const { hideComments, threads } = useChangesComments(review, active);
  const inlineReview = useInlineReview(hideComments ? { ...review, threads } : review, active, shownPaths);
  const { annotationsForDiff, snapshotFor } = inlineReview;
  const retainedReviewItems = useMemo(
    () => new Map<string, CodeViewItem<ChangesAnnotationPayload>>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Pierre's prepared items must not cross a retained comparison owner
    [ownerKey],
  );
  // The navigator's block per conflicted card; a card has no caret.
  const [conflictAt, setConflictAt] = useReplayableState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [accepting, setAccepting] = useState<string | null>(null);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  // "all" keeps the key every saved position was recorded under.
  const scrollKey = changesDiffScrollKey(ownerKey);
  const savedPosition = savedScrollOffset(scrollKey);
  const [scrollRangeState, setScrollRangeState] = useState(() => ({
    key: scrollKey,
    pixels: getRememberedConflictScrollRange(scrollKey),
  }));
  const [conflictViewportLines, setConflictViewportLines] = useState(1);
  const [coldConflictReservations, setColdConflictReservations] = useReplayableState(() => ({
    ownerKey,
    lines: new Map<string, number>(),
  }));
  const activeConflictReservations =
    coldConflictReservations.ownerKey === ownerKey
      ? coldConflictReservations.lines
      : emptyConflictViewportReservations;
  const [folds, setFolds] = useReplayableState(() => ({
    all: false,
    exceptions: new Set<string>(),
  }));
  const collapsed = useCallback(
    (path: string) => folds.all !== folds.exceptions.has(path),
    [folds],
  );
  const [data, setData] = useReplayableState(
    () => new Map<
      string,
      { signature: string; key: string; value: ChangesDiffData; weight: number }
    >(),
  );
  const theme = useCodeTheme();
  const fontRevision = useCodeFontRevision();
  const diffStyle = useDiffStyle();
  const hideWhitespace = useHideWhitespace();
  const viewedVersion = useViewedVersion();
  const trailingScrollRange = !isCloudWorkspace(cwd)
    ? scrollRangeState.key === scrollKey
      ? scrollRangeState.pixels
      : getRememberedConflictScrollRange(scrollKey)
    : 0;
  const trailingScrollRangeRef = useRef(trailingScrollRange);
  trailingScrollRangeRef.current = trailingScrollRange;
  const activeRef = useRef(active);
  activeRef.current = active;
  const trailingProtectionRef =
    useRef<ConflictScrollRangeProtection | null>(null);
  const protectedScrollOffsetRef = useRef<number | null>(
    getRememberedConflictScrollOffset(scrollKey),
  );
  const pendingConflictReadsRef = useRef(
    new Map<string, { key: string; intent: number }>(),
  );
  const pendingConflictAnchorsRef = useRef(
    new Map<string, ConflictLineAnchor>(),
  );
  const currentScrollKeyRef = useRef(scrollKey);
  currentScrollKeyRef.current = scrollKey;
  const currentScrollerRef = useRef(scroller);
  currentScrollerRef.current = scroller;
  const userIntentRevisionRef = useRef(0);
  const restoringPosition = useRef(savedPosition !== undefined);
  const setTrailingScrollRange = useCallback(
    (pixels: number, offset?: number) => {
      rememberConflictScrollRange(scrollKey, pixels, offset);
      setScrollRangeState((previous) =>
        previous.key === scrollKey && previous.pixels === pixels
          ? previous
          : { key: scrollKey, pixels },
      );
    },
    [scrollKey],
  );
  const releaseTrailingScrollRange = useCallback(
    (invalidatePending = false) => {
      const released = releaseConflictScrollRangeProtection();
      trailingProtectionRef.current = released.protection;
      protectedScrollOffsetRef.current = null;
      trailingScrollRangeRef.current = released.reservation;
      pendingConflictReadsRef.current.clear();
      pendingConflictAnchorsRef.current.clear();
      if (invalidatePending) {
        userIntentRevisionRef.current++;
      }
      setTrailingScrollRange(released.reservation);
    },
    [setTrailingScrollRange],
  );
  const recordUserScrollIntent = useCallback(() => {
    userIntentRevisionRef.current++;
    pendingConflictAnchorsRef.current.clear();
  }, []);
  const onConflictReadStart = useCallback(
    (path: string) => {
      if (
        currentScrollKeyRef.current !== scrollKey ||
        currentScrollerRef.current !== scroller ||
        !active ||
        isCloudWorkspace(cwd) ||
        !scroller ||
        collapsed(path)
      )
        return;
      pendingConflictAnchorsRef.current.delete(path);
      pendingConflictReadsRef.current.set(path, {
        key: scrollKey,
        intent: userIntentRevisionRef.current,
      });
    },
    [active, collapsed, cwd, scroller, scrollKey],
  );
  const onConflictReadFailed = useCallback(
    (path: string) => {
      const pending = pendingConflictReadsRef.current.get(path);
      if (pending?.key === scrollKey) {
        pendingConflictReadsRef.current.delete(path);
        pendingConflictAnchorsRef.current.delete(path);
      }
    },
    [scrollKey],
  );
  const onConflictReadResolved = useCallback(
    (path: string) => {
      if (
        currentScrollKeyRef.current !== scrollKey ||
        currentScrollerRef.current !== scroller
      )
        return;
      const pending = pendingConflictReadsRef.current.get(path);
      if (pending?.key !== scrollKey) return;
      pendingConflictReadsRef.current.delete(path);
      if (!scroller || collapsed(path)) {
        pendingConflictAnchorsRef.current.delete(path);
        return;
      }
      const scrollTop = scroller.scrollTop;
      if (
        !shouldProtectVisibleConflictRead({
          isLocal: !isCloudWorkspace(cwd),
          active,
          visible: isConflictItemVisible(scroller, path),
          scrollTop,
          startedIntent: pending.intent,
          currentIntent: userIntentRevisionRef.current,
        })
      ) {
        pendingConflictAnchorsRef.current.delete(path);
        return;
      }
      const anchor = captureVisibleConflictLineAnchor(
        scroller,
        path,
        scrollKey,
        pending.intent,
      );
      if (anchor) {
        pendingConflictAnchorsRef.current.set(path, anchor);
      } else pendingConflictAnchorsRef.current.delete(path);
      const protection = beginConflictScrollRangeProtection(
        trailingProtectionRef.current,
        {
          key: scrollKey,
          path,
          scrollTop,
          clientHeight: scroller.clientHeight,
        },
      );
      if (!protection) return;
      trailingProtectionRef.current = protection;
      protectedScrollOffsetRef.current = protection.offset;
      trailingScrollRangeRef.current = protection.reservation;
      // Install the range before publishing the confirmed item.
      flushSync(() =>
        setTrailingScrollRange(protection.reservation, protection.offset),
      );
    },
    [active, collapsed, cwd, scroller, scrollKey, setTrailingScrollRange],
  );
  const commentAtHit = useRef<{ selection: CodeViewLineSelection; revision: string } | null>(null);
  const lastNavigation = useRef<{ selected: string; request: number; fromFind?: boolean } | null>(
    null,
  );
  useScrollMemory(scroller, scrollKey);
  const toggle = useCallback(
    (path: string) =>
      setFolds((old) => {
        const exceptions = new Set(old.exceptions);
        if (exceptions.has(path)) exceptions.delete(path);
        else exceptions.add(path);
        return { all: old.all, exceptions };
      }),
    [setFolds],
  );
  const byPath = useMemo(
    () => new Map(files.map((file) => [file.path, file])),
    [files],
  );
  useViewedHotkey(active, () => {
    const viewport = scroller?.getBoundingClientRect();
    const path =
      (scroller && viewport
        ? changesFileOnScreen(shownPaths, headerTopsByPath(scroller), viewport)
        : null) ?? selected;
    const file = path ? byPath.get(path) : undefined;
    if (file) toggleChangedFileViewed(workspaceId, file);
  });
  const baseDiffOptions = useMemo(
    () =>
      changesDiffOptions<ChangesAnnotationPayload>({
        diffStyle,
        codeThemeId: theme,
        fontRevision,
      }),
    [diffStyle, theme, fontRevision],
  );
  const sharedDiffOptions = useMemo(
    () => ({
      ...baseDiffOptions,
      layout: {
        ...DEFAULT_CODE_VIEW_LAYOUT,
        ...baseDiffOptions.layout,
        paddingTop: baseDiffOptions.layout?.paddingTop ?? 12,
        gap: baseDiffOptions.layout?.gap ?? 12,
        paddingBottom:
          (baseDiffOptions.layout?.paddingBottom ?? 64) + trailingScrollRange,
      },
    }),
    [baseDiffOptions, trailingScrollRange],
  );
  const onConflictItemRendered = useCallback(
    (
      path: string,
      representation: ChangesDiffRepresentation,
      completed: boolean,
    ) => {
      const anchor = pendingConflictAnchorsRef.current.get(path);
      if (
        anchor &&
        scroller &&
        view.current &&
        anchor.key === scrollKey &&
        anchor.intentRevision === userIntentRevisionRef.current &&
        shouldApplyConflictScrollMeasurement({
          active: activeRef.current,
          currentKey: currentScrollKeyRef.current,
          frameKey: scrollKey,
        }) &&
        currentScrollerRef.current === scroller &&
        !collapsed(path)
      ) {
        const lineNumber = Number(anchor.line);
        if (!Number.isInteger(lineNumber)) {
          pendingConflictAnchorsRef.current.delete(path);
        } else {
          let submittedAnchor = anchor;
          if (anchor.restoreSubmittedRepresentation !== representation) {
            view.current?.scrollTo({
              type: "line",
              id: anchor.fileKey,
              lineNumber,
              side: anchor.side === "old" ? "deletions" : "additions",
              align: "start",
              offset: anchor.offset - anchor.stickyOffset,
              behavior: "instant",
            });
            submittedAnchor = {
              ...anchor,
              restoreSubmittedRepresentation: representation,
            };
            pendingConflictAnchorsRef.current.set(path, submittedAnchor);
          }
          const row = completed
            ? conflictLineAnchorRow(scroller, submittedAnchor)
            : null;
          if (row) {
            queueMicrotask(() => {
              if (
                pendingConflictAnchorsRef.current.get(path) !== submittedAnchor ||
                currentScrollerRef.current !== scroller ||
                currentScrollKeyRef.current !== scrollKey ||
                submittedAnchor.intentRevision !== userIntentRevisionRef.current
              )
                return;
              const currentRow = conflictLineAnchorRow(scroller, submittedAnchor);
              if (!currentRow) return;
              const targetTop =
                scroller.getBoundingClientRect().top + submittedAnchor.offset;
              const delta = currentRow.getBoundingClientRect().top - targetTop;
              if (Math.abs(delta) > 1) {
                scroller.scrollTop += delta;
                pendingConflictAnchorsRef.current.set(path, {
                  ...submittedAnchor,
                  restoreConfirmed: false,
                });
              } else if (submittedAnchor.restoreConfirmed) {
                pendingConflictAnchorsRef.current.delete(path);
              } else {
                pendingConflictAnchorsRef.current.set(path, {
                  ...submittedAnchor,
                  restoreConfirmed: true,
                });
              }
            });
          }
        }
      }
      if (!completed) return;
      return handleChangesDiffConflictItemRendered(path, {
        // Read at render completion; a dependency would hand Pierre new
        // options (and a full rebuild) on every Workbench hide or show.
        active: activeRef.current,
        isLocal: !isCloudWorkspace(cwd),
        scroller,
        isCollapsed: collapsed,
        key: scrollKey,
        getProtection: () => trailingProtectionRef.current,
        setProtection: (protection) => {
          trailingProtectionRef.current = protection;
        },
        isCurrent: () =>
          shouldApplyConflictScrollMeasurement({
            active: activeRef.current,
            currentKey: currentScrollKeyRef.current,
            frameKey: scrollKey,
          }) && currentScrollerRef.current === scroller,
        paddingTop: baseDiffOptions.layout?.paddingTop ?? 12,
        paddingBottom: baseDiffOptions.layout?.paddingBottom ?? 64,
        onRangeSettled: (reservation, previousReservation) => {
          trailingScrollRangeRef.current = reservation;
          if (reservation !== previousReservation)
            flushSync(() => setTrailingScrollRange(reservation));
        },
      });
    },
    [
      baseDiffOptions,
      collapsed,
      cwd,
      scroller,
      scrollKey,
      setTrailingScrollRange,
    ],
  );
  const measureConflictViewport = useCallback(
    (root: ParentNode) => {
      if (!activeRef.current || !scroller || isCloudWorkspace(cwd)) return;
      const lineHeight =
        renderedDiffLineHeight(root) ||
        baseDiffOptions.itemMetrics?.lineHeight ||
        0;
      if (lineHeight <= 0 || scroller.clientHeight <= 0) return;
      const rows = conflictViewportReservationLines(
        scroller.clientHeight,
        lineHeight,
      );
      setConflictViewportLines((current) => (current === rows ? current : rows));
    },
    [cwd, scroller, baseDiffOptions],
  );
  // Pierre rows live in open shadow roots; CodeView's metric covers its async first render.
  useLayoutEffect(() => {
    if (
      !active ||
      !scroller ||
      isCloudWorkspace(cwd) ||
      !files.some((file) => file.status === "conflicted")
    )
      return;
    const measure = () => measureConflictViewport(scroller);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [active, cwd, files, measureConflictViewport, scroller]);
  useEffect(() => {
    setFolds((old) => {
      const exceptions = new Set(
        [...old.exceptions].filter((path) => byPath.has(path)),
      );
      return exceptions.size === old.exceptions.size
        ? old
        : { ...old, exceptions };
    });
  }, [byPath, setFolds]);
  const publish = useCallback(
    (file: ChangedFile, key: string, value: ChangesDiffData) => {
      setData((old) => {
        if (
          old.get(file.path)?.key === key &&
          old.get(file.path)?.value === value
        )
          return old;
        const next = new Map(old);
        next.delete(file.path);
        const weight = changesDiffDataWeight(value);
        next.set(file.path, {
          signature: file.hash ?? hashString(file.patch),
          key,
          value,
          weight,
        });
        // Full file contents are bounded independently of the virtual DOM. Keep
        // the newest entry even when one exceptional file exceeds the budget.
        let retainedWeight = [...next.values()].reduce(
          (total, entry) => total + entry.weight,
          0,
        );
        while (
          next.size > 1 &&
          (next.size > 96 || retainedWeight > 32 * 1024 * 1024)
        ) {
          const oldest = next.keys().next().value!;
          retainedWeight -= next.get(oldest)!.weight;
          next.delete(oldest);
        }
        return next;
      });
    },
    [setData],
  );
  const items = useMemo<CodeViewItem<ChangesAnnotationPayload>[]>(
    () =>
      shown.map((file) => {
        const pageText = previewShown(file) ? previewState(file).text : null;
        if (typeof pageText === "string")
          return retainReviewCodeViewItem(
            retainedReviewItems,
            markdownPreviewItem(ownerKey, file.path, pageText, collapsed(file.path)),
          );
        const entry = data.get(file.path);
        const current =
          entry?.signature === (file.hash ?? hashString(file.patch))
            ? entry
            : undefined;
        const seed = initial(file);
        // A remounted summary row must reuse its resolved diff immediately;
        // rendering a loading placeholder changes the virtual scroll geometry.
        const key = !file.patch
          ? changesDiffDataKey(queryForFile(file), file, refreshKey, "patch")
          : undefined;
        const cached = key ? peekChangesDiffData(key) : undefined;
        const value = cached ?? current?.value;
        if (value?.images)
          return retainReviewCodeViewItem(
            retainedReviewItems,
            annotationOnlyItem(ownerKey, file.path, "image-preview", key ?? current?.key ?? file.path, { images: { path: file.path, images: value.images } }, collapsed(file.path)),
          );
        if (value?.message === TOO_BIG)
          return retainReviewCodeViewItem(
            retainedReviewItems,
            annotationOnlyItem(ownerKey, file.path, "too-big", file.path, { sentence: TOO_BIG }, collapsed(file.path)),
          );
        if (value?.conflictFile) {
          const sourceFile = value.conflictFile;
          const card = conflictCard(sourceFile, !!value.conflictReadOnly);
          return retainReviewCodeViewItem(retainedReviewItems, {
            ...resolvedConflictCodeViewItem<ChangesAnnotationPayload>({
              id: file.path,
              file: sourceFile,
              annotations: card.annotations,
              active,
              collapsed: collapsed(file.path),
              accepting: accepting === file.path,
            }),
          });
        }
        const fileDiff = value?.fileDiff ?? seed.fileDiff;
        const message = value?.message ?? seed.message;
        const loading = changesDiffLoadingState(value, seed);
        const resolvedCacheKey = value && !loading
          ? `changes-diff-data:${key ?? current?.key ?? file.path}`
          : undefined;
        const revision = reviewContentRevision(
          file.patch ||
            value?.patch ||
            JSON.stringify([fileDiff?.additionLines, fileDiff?.deletionLines, loading]),
        );
        const annotations = fileDiff
          ? annotationsForDiff(file.path, {
              kind: "diff",
              path: file.path,
              revision,
              fileDiff,
              confirmedRevision: reviewPrRevision,
            })
          : undefined;
        const isCloud = loading ? isCloudWorkspace(cwd) : false;
        const viewportConflictPlaceholder =
          loading && file.status === "conflicted" && !isCloud;
        const loadingContents = loading
          ? loadingDiffContents(
              file,
              isCloud
                ? Math.max(1, file.additions, file.deletions)
                : Math.max(
                    conflictViewportLines,
                    activeConflictReservations.get(file.path) ?? 1,
                  ),
            )
          : "";
        // Only review annotations render differently while inactive. Keying
        // every diff to `active` rebuilt and re-measured each visible file
        // whenever a retained Workbench was hidden or shown (a workspace switch).
        const versionIdentity = `${revision}:${annotations?.length ? active : ""}:${collapsed(file.path)}:${annotations ? reviewAnnotationVersion(annotations) : ""}`;
        const common = {
          id: file.path,
          collapsed: collapsed(file.path),
          version: viewportConflictPlaceholder
            ? diffViewVersionWithPlaceholderContents(
                versionIdentity,
                loadingContents,
              )
            : diffViewVersion(
                versionIdentity,
                fileDiff ? undefined : message ?? "No textual changes",
              ),
        };
        // Pierre asserts a collapsed re-render commits the exact object it
        // prepared layout for, so placeholder cards must keep one identity.
        return retainReviewCodeViewItem(
          retainedReviewItems,
          fileDiff
            ? { ...common, type: "diff", fileDiff, annotations }
            : {
                ...common,
                type: "file",
                file: loading
                  ? placeholderFileContents(
                      file.path,
                      loadingContents,
                      changesLoadingCacheKey(file.path, loadingContents),
                    )
                  : placeholderFileContents(
                      file.path,
                      message ?? "No textual changes",
                      resolvedCacheKey,
                    ),
              },
        );
      }),
    [
      shown,
      ownerKey,
      data,
      collapsed,
      previewShown,
      previewState,
      queryForFile,
      refreshKey,
      annotationsForDiff,
      reviewPrRevision,
      retainedReviewItems,
      active,
      accepting,
      conflictViewportLines,
      activeConflictReservations,
      cwd,
    ],
  );
  useLayoutEffect(() => {
    const found = commentAtHit.current;
    if (found && snapshotFor(found.selection.id)?.revision !== found.revision)
      commentAtHit.current = null;
  }, [items, snapshotFor]);
  const reconcileTrailingScrollRange = useCallback(() => {
    if (!active || !scroller || isCloudWorkspace(cwd)) return;
    const protection = trailingProtectionRef.current;
    if (protection?.key !== undefined && protection.key !== scrollKey) {
      trailingProtectionRef.current = null;
      protectedScrollOffsetRef.current = getRememberedConflictScrollOffset(
        scrollKey,
      );
      pendingConflictReadsRef.current.clear();
      const remembered = getRememberedConflictScrollRange(scrollKey);
      trailingScrollRangeRef.current = remembered;
      setTrailingScrollRange(remembered);
      return;
    }
    if (protection) {
      if (
        scroller.scrollTop <= 0 ||
        [...protection.awaiting].some((path) => collapsed(path))
      )
        releaseTrailingScrollRange();
      return;
    }
    if (scroller.scrollTop <= 0) {
      if (trailingScrollRangeRef.current > 0)
        releaseTrailingScrollRange();
      return;
    }
    const currentReservation = trailingScrollRangeRef.current;
    const nextReservation = requiredTrailingScrollRange({
      scrollTop:
        protectedScrollOffsetRef.current === null
          ? scroller.scrollTop
          : Math.min(scroller.scrollTop, protectedScrollOffsetRef.current),
      scrollHeight: scroller.scrollHeight,
      scaffoldHeight:
        scroller.firstElementChild?.getBoundingClientRect().height ?? 0,
      clientHeight: scroller.clientHeight,
      paddingTop: baseDiffOptions.layout?.paddingTop ?? 12,
      paddingBottom: baseDiffOptions.layout?.paddingBottom ?? 64,
      currentReservation,
    });
    if (nextReservation === currentReservation) return;
    trailingScrollRangeRef.current = nextReservation;
    setTrailingScrollRange(nextReservation);
  }, [
    active,
    baseDiffOptions,
    collapsed,
    cwd,
    releaseTrailingScrollRange,
    scroller,
    scrollKey,
    setTrailingScrollRange,
  ]);
  useLayoutEffect(() => {
    if (!active) {
      trailingProtectionRef.current = null;
      protectedScrollOffsetRef.current = getRememberedConflictScrollOffset(
        scrollKey,
      );
      pendingConflictReadsRef.current.clear();
      pendingConflictAnchorsRef.current.clear();
      return;
    }
  }, [active, scrollKey]);
  useLayoutEffect(() => {
    if (!active || !scroller || isCloudWorkspace(cwd)) return;
    const onWheel = () => recordUserScrollIntent();
    const onTouchMove = () => recordUserScrollIntent();
    const onPointerDown = (event: PointerEvent) => {
      const scrollbarWidth = scroller.offsetWidth - scroller.clientWidth;
      const right = scroller.getBoundingClientRect().right;
      if (
        event.pointerType === "mouse" &&
        scrollbarWidth > 0 &&
        event.clientX >= right - scrollbarWidth
      )
        recordUserScrollIntent();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        ![
          "ArrowDown",
          "ArrowLeft",
          "ArrowRight",
          "ArrowUp",
          "End",
          "Home",
          "PageDown",
          "PageUp",
          " ",
          "Spacebar",
        ].includes(event.key)
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          "button, input, select, textarea, [contenteditable='true'], [role='textbox']",
        )
      )
        return;
      recordUserScrollIntent();
    };
    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    scroller.addEventListener("keydown", onKeyDown);
    return () => {
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("pointerdown", onPointerDown);
      scroller.removeEventListener("keydown", onKeyDown);
    };
  }, [active, cwd, recordUserScrollIntent, scroller]);
  useLayoutEffect(() => {
    if (!active || !scroller || isCloudWorkspace(cwd)) return;
    scroller.addEventListener("scroll", reconcileTrailingScrollRange, {
      passive: true,
    });
    const scaffold = scroller.firstElementChild;
    const observer =
      typeof ResizeObserver === "undefined" || !scaffold
        ? null
        : new ResizeObserver(reconcileTrailingScrollRange);
    if (observer && scaffold) observer.observe(scaffold);
    reconcileTrailingScrollRange();
    return () => {
      scroller.removeEventListener("scroll", reconcileTrailingScrollRange);
      observer?.disconnect();
    };
  }, [active, cwd, scroller, reconcileTrailingScrollRange]);
  useLayoutEffect(() => {
    reconcileTrailingScrollRange();
  }, [collapsed, reconcileTrailingScrollRange]);
  const previousScrollKey = useRef(scrollKey);
  useLayoutEffect(() => {
    const changedKey = previousScrollKey.current !== scrollKey;
    previousScrollKey.current = scrollKey;
    if (!changedKey) return;
    trailingProtectionRef.current = null;
    protectedScrollOffsetRef.current = getRememberedConflictScrollOffset(
      scrollKey,
    );
    pendingConflictReadsRef.current.clear();
    pendingConflictAnchorsRef.current.clear();
    setScrollRangeState({
      key: scrollKey,
      pixels: getRememberedConflictScrollRange(scrollKey),
    });
  }, [scrollKey]);
  useLayoutEffect(() => {
    const visibleConflictPaths = new Set(
      !isCloudWorkspace(cwd)
        ? shown
            .filter((file) => file.status === "conflicted")
            .map((file) => file.path)
        : [],
    );
    const retainedConflictPaths = new Set(
      active && !isCloudWorkspace(cwd)
        ? items
            .filter(
              (item) =>
                item.type === "file" &&
                byPath.get(item.id)?.status === "conflicted" &&
                (item.file.cacheKey?.startsWith(`${CHANGES_LOADING_CACHE_KEY}:`) ||
                  activeConflictReservations.has(item.id)),
            )
            .map((item) => item.id)
        : [],
    );
    setColdConflictReservations((previous) => {
      let lines =
        previous.ownerKey === ownerKey
          ? previous.lines
          : new Map<string, number>();
      let changed = previous.ownerKey !== ownerKey;
      const clone = () => {
        if (lines === previous.lines) lines = new Map(lines);
      };
      for (const path of lines.keys()) {
        if (!visibleConflictPaths.has(path)) {
          clone();
          lines.delete(path);
          changed = true;
        }
      }
      for (const path of retainedConflictPaths) {
        const current = lines.get(path) ?? 0;
        const minimum = Math.max(current, conflictViewportLines);
        if (minimum !== current) {
          clone();
          lines.set(path, minimum);
          changed = true;
        }
      }
      return changed ? { ownerKey, lines } : previous;
    });
  }, [
    setColdConflictReservations,
    active,
    activeConflictReservations,
    byPath,
    conflictViewportLines,
    cwd,
    items,
    ownerKey,
    shown,
  ]);
  // Rendered conflicted cards by path, for the row styles and navigators.
  const conflictItems = useMemo(() => {
    const cards = new Map<string, { file: FileContents; card: ConflictCard }>();
    for (const item of items)
      if (item.type === "file") {
        const card = conflictCards.get(item.file);
        if (card) cards.set(item.id, { file: item.file, card });
      }
    return cards;
  }, [items]);
  const conflictStyles = useRef(conflictItems);
  conflictStyles.current = conflictItems;
  const stepCardConflict = useCallback(
    (path: string, direction: 1 | -1) => {
      const entry = conflictItems.get(path);
      const conflicts = actionableConflicts(entry?.card.parsed);
      const next = stepConflict(conflictAt.get(path), conflicts.length, direction);
      if (next < 0) return;
      setConflictAt((old) => new Map(old).set(path, next));
      releaseTrailingScrollRange(true);
      view.current?.scrollTo({
        type: "line",
        id: path,
        lineNumber: conflicts[next]!.startLine,
        align: "center",
      });
    },
    [conflictItems, conflictAt, releaseTrailingScrollRange, setConflictAt],
  );
  const acceptConflict = useCallback(
    (path: string, shown: string, index: number, choice: ConflictChoice) => {
      if (accepting) return;
      setAccepting(path);
      void acceptCardConflict(cwd, path, shown, index, choice).finally(() =>
        setAccepting((current) => (current === path ? null : current)),
      );
    },
    [accepting, cwd],
  );
  const renderAnnotation = useCallback(
    (
      annotation: Parameters<typeof inlineReview.renderAnnotation>[0] & {
        metadata: ChangesAnnotationPayload;
      },
      item: CodeViewItem<ChangesAnnotationPayload>,
    ) => {
      const markdown = annotation.metadata.markdown;
      if (markdown)
        return (
          <div data-testid="changes-markdown-preview" className="bg-bg1 px-5 py-4 font-sans">
            <MarkdownPreview
              markdown={markdown.text}
              path={markdown.path}
              onOpenFile={openPreviewLink}
              onWarmFile={warmFile}
            />
          </div>
        );
      const images = annotation.metadata.images;
      if (images) {
        const file = byPath.get(images.path);
        const current = file && file.status !== "deleted" && newSideIsWorktree(queryForFile(file));
        return (
          <ChangesImageCompare
            path={images.path}
            images={images.images}
            added={!!file && isNewChange(file)}
            onOpen={current ? () => openFile.current(images.path) : undefined}
          />
        );
      }
      if (annotation.metadata.sentence)
        return <p className="bg-bg1-raised text-fg2 m-0 px-3 py-4 font-sans text-xs">{annotation.metadata.sentence}</p>;
      const conflict = annotation.metadata.conflict;
      if (!conflict) return inlineReview.renderAnnotation(annotation);
      return (
        <ConflictAnnotationView
          annotation={conflict}
          disabled={!active || accepting !== null}
          onAccept={(index, choice) => {
            if (item.type === "file")
              acceptConflict(
                item.id,
                item.file.contents,
                index,
                choice,
              );
          }}
        />
      );
    },
    [inlineReview, active, accepting, acceptConflict, openPreviewLink, warmFile, byPath, queryForFile],
  );
  useEffect(() => {
    const paths = new Set(shown.map((file) => file.path));
    for (const path of retainedReviewItems.keys())
      if (!paths.has(path)) retainedReviewItems.delete(path);
  }, [shown, retainedReviewItems]);
  const loadDiffFiles = useCallback(
    async (fileDiff: FileDiffMetadata) => {
      const file = byPath.get(fileDiff.name);
      if (!file)
        throw new Error(`Unable to find ${fileDiff.name} in this comparison`);
      const query = queryForFile(file);
      const key = changesDiffDataKey(query, file, refreshKey);
      const value =
        peekChangesDiffData(key) ??
        (await loadChangesDiffData(key, query, file, cwd));
      if (!value.loadedFiles) {
        // A no-patch card keeps the hunks it drew; the failure is a notice.
        const drawn = file.patch
          ? undefined
          : peekChangesDiffData(changesDiffDataKey(query, file, refreshKey, "patch"));
        const notice = value.notice ?? value.message;
        if (file.patch) publish(file, key, value);
        else if (drawn) publish(file, key, notice ? { ...drawn, notice } : drawn);
        throw new Error(
          value.notice ??
            value.message ??
            `Full file context is unavailable for ${file.path}`,
        );
      }
      return value.loadedFiles;
    },
    [byPath, queryForFile, refreshKey, cwd, publish],
  );
  const loadSelected = useCallback(
    async (path: string) => {
      const file = byPath.get(path);
      if (!file || file.binary || showsChangesImages(file)) return null;
      const query = queryForFile(file);
      const key = changesDiffDataKey(query, file, refreshKey, "patch");
      const value = peekChangesDiffData(key) ?? (await loadChangesDiffData(key, query, file, cwd, "patch"));
      return value.fileDiff ?? value.conflictFile ?? null;
    },
    [byPath, queryForFile, refreshKey, cwd],
  );
  const expanded = useRef(new WeakMap<FileDiffMetadata, ReturnType<typeof drawnDiff>["unfolded"]>());
  const redrawFind = useRef<((contextChanged: boolean) => void) | null>(null);
  const selectionRedrawn = useDiffSelection({
    active,
    view,
    scroller,
    items,
    layout: diffStyle,
    shows: shownContents,
    load: loadSelected,
    onCopyFailed: copyFailed,
  });
  const reviewOptions = useRetainedReviewOptions(inlineReview.options, active);
  const options = useMemo(() => {
    const shared = sharedDiffOptions;
    const finishPostRender = createChangesDiffPostRenderHandler({
      cwd,
      byPath,
      measureConflictViewport,
      onConflictItemRendered,
      getConflictStyle: (path) => {
        const preview = markdownPreviewItems.get(markdownPreviewKey(ownerKey, path));
        return conflictStyles.current.get(path) ??
          (preview ? { file: preview.file, card: { css: MARKDOWN_PREVIEW_CSS } } : undefined);
      },
      finishRender: finishDiffRender,
      labelGutter: labelReviewGutter,
      setLoadingState: setChangesDiffLoadingState,
      syncRowsStyle: syncConflictRowsStyle,
    });
    const onPostRender: typeof finishPostRender = (...args) => {
      finishPostRender(...args);
      selectionRedrawn();
      const diff = (args[1] as { fileDiff?: FileDiffMetadata } | undefined)?.fileDiff;
      let changed = false;
      if (diff && !diff.isPartial && args[2] !== "unmount") {
        const { unfolded } = drawnDiff(args[1], diff);
        const previous = expanded.current.get(diff);
        if (unfolded === true || unfolded?.size || previous) {
          const key = (lines: typeof unfolded) => lines === true || JSON.stringify([...(lines ?? [])]);
          if (key(unfolded) !== key(previous)) {
            expanded.current.set(diff, unfolded && unfolded !== true ? structuredClone(unfolded) : unfolded);
            changed = true;
          }
        }
      }
      redrawFind.current?.(changed);
    };
    return {
      ...shared,
      ...changesReviewOptions(reviewOptions),
      unsafeCSS: `${shared.unsafeCSS ?? ""}\n${REVIEW_GUTTER_CSS}`,
      onPostRender,
      stickyHeaders: true,
      hunkSeparators: "line-info" as const,
      loadDiffFiles,
    };
  }, [
    byPath,
    cwd,
    ownerKey,
    reviewOptions,
    loadDiffFiles,
    measureConflictViewport,
    onConflictItemRendered,
    selectionRedrawn,
    sharedDiffOptions,
  ]);
  useLayoutEffect(() => {
    if (!active || !selected || !scroller || !byPath.has(selected)) return;
    const previous = lastNavigation.current;
    if (
      previous?.selected === selected &&
      previous.request === selectionRequest
    )
      return;
    commentAtHit.current = null;
    lastNavigation.current = { selected, request: selectionRequest };
    // Consume the sidebar fallback while Find recounts. Only a replacement hit should scroll.
    if (previous?.fromFind && previous.request === selectionRequest && redrawFind.current && !byPath.has(previous.selected))
      return;
    if (
      !previous &&
      shouldSkipInitialLocalConflictNavigation({
        selectedPath: selected,
        firstPath: byPath.keys().next().value,
        status: byPath.get(selected)?.status,
        requestedPath: requestedFile,
        selectionRequest,
        isLocal: !isCloudWorkspace(cwd),
      })
    )
      return;
    // Reactivating a retained surface is not navigation. On remount, let keyed
    // scroll memory restore the reader; consume only new file/open intents.
    if (!previous && restoringPosition.current && requestedFile !== selected)
      return;
    setFolds((old) => {
      const isCollapsed = old.all !== old.exceptions.has(selected);
      if (!isCollapsed) return old;
      const exceptions = new Set(old.exceptions);
      if (old.all) exceptions.add(selected);
      else exceptions.delete(selected);
      return { ...old, exceptions };
    });
    releaseTrailingScrollRange(true);
    view.current?.scrollTo({ type: "item", id: selected, align: "start" });
  }, [
    setFolds,
    active,
    selected,
    selectionRequest,
    requestedFile,
    scroller,
    byPath,
    cwd,
    releaseTrailingScrollRange,
  ]);
  // A comment pill or the Overview list asked for a line: once its file is
  // a renderable diff here (seeded from the patch or hydrated), unfold it and
  // bring the line (and its thread) up.
  const reveal = useReviewCommentReveal(active);
  const revealFence = useRef({ active, ownerKey });
  revealFence.current = { active, ownerKey };
  useLayoutEffect(() => {
    if (!reveal || !scroller) return;
    if (revealOwner(reveal.owner) !== revealOwner(workspaceId)) return;
    if (!items.some((item) => item.id === reveal.path && item.type === "diff"))
      return;
    consumeReviewCommentReveal(reveal.id);
    if (hideComments) setHideComments(false);
    setFolds((old) => {
      if (old.all === old.exceptions.has(reveal.path)) return old;
      const exceptions = new Set(old.exceptions);
      if (old.all) exceptions.add(reveal.path);
      else exceptions.delete(reveal.path);
      return { ...old, exceptions };
    });
    // Consuming re-renders this effect, so the scroll must not be cancelled
    // by its cleanup; it waits a frame for the unfolded item to lay out.
    // A discussion whose code moved is revealed where it is drawn now.
    const thread = reveal.threadKey
      ? review.threads.find(
          (entry) => `${entry.source}:${entry.id}` === reveal.threadKey,
        )
      : undefined;
    const snapshot = thread ? snapshotFor(reveal.path) : undefined;
    const placed =
      thread && snapshot
        ? reviewThreadPlacement(thread, snapshot).lineNumber
        : 0;
    const target = placed > 0 ? { ...reveal, line: placed } : reveal;
    const owner = ownerKey;
    requestAnimationFrame(() => {
      // A retained viewer hidden or re-owned before the frame stays inert.
      const fence = revealFence.current;
      if (!fence.active || fence.ownerKey !== owner) return;
      releaseTrailingScrollRange(true);
      // A discussion in the file's own slot sits above its code.
      view.current?.scrollTo(target.line < 1 ? { type: "item", id: target.path, align: "start" } : {
        type: "line",
        id: target.path,
        lineNumber: target.line,
        side: target.side === "old" ? "deletions" : "additions",
        align: "center",
      });
      scroller.dataset.reviewRevealed = `${target.path}:${target.line}`;
    });
  }, [
    setFolds,
    hideComments,
    reveal,
    scroller,
    items,
    workspaceId,
    ownerKey,
    review.threads,
    snapshotFor,
    releaseTrailingScrollRange,
  ]);
  const stepTargets = useMemo(
    () => reviewStepTargets(review.threads, shown, snapshotFor),
    [review.threads, shown, snapshotFor],
  );
  const nextCommentKeys = useShortcutText("next-review-comment");
  const previousCommentKeys = useShortcutText("previous-review-comment");
  const commentSteps = useReviewCommentSteps({
    active,
    scroller,
    hideComments,
    targets: stepTargets,
    files: shown,
    onStep: useCallback(
      (target) =>
        requestReviewCommentReveal({
          owner: workspaceId,
          path: target.path,
          side: target.side,
          line: target.line,
          threadKey: target.key,
        }),
      [workspaceId],
    ),
  });
  const { commentOnFile: openFileComment } = inlineReview;
  const commentOnFile = useCallback(
    (path: string) => {
      // The comment box opens at the top of the card's diff, so a folded card
      // unfolds and a Markdown preview shows its diff.
      if (collapsed(path)) toggle(path);
      const file = files.find((entry) => entry.path === path);
      if (file && previewShown(file)) togglePreview(file);
      openFileComment(path);
    },
    [collapsed, toggle, files, previewShown, togglePreview, openFileComment],
  );
  const allCollapsed =
    files.length > 0 && files.every((file) => collapsed(file.path));
  const renderHeader = useCallback(
    (item: CodeViewItem<ChangesAnnotationPayload>) => {
      void viewedVersion;
      const file = byPath.get(item.id);
      if (!file) return null;
      const entry = data.get(file.path);
      const conflicts = actionableConflicts(conflictItems.get(file.path)?.card.parsed);
      const page = previewState(file);
      return (
        <ChangesDiffHeader
          file={file}
          cwd={cwd}
          workspaceId={workspaceId}
          query={queryForFile(file)}
          refreshKey={refreshKey}
          active={active}
          collapsed={collapsed(file.path)}
          onToggle={() => toggle(file.path)}
          onData={(file, key, value, retry) => {
            publish(file, key, value);
            if (retry) redrawFind.current?.(true);
          }}
          onConflictReadStart={onConflictReadStart}
          onConflictReadResolved={onConflictReadResolved}
          onConflictReadFailed={onConflictReadFailed}
          hydrateOnMount={initial(file).loading === true}
          notice={entry?.value.notice}
          viewed={isFileViewed(workspaceId, file.path)}
          onEdit={canEditChangedFile(file) ? editFile : undefined}
          onComment={review.fileCommentsAvailable ? commentOnFile : undefined}
          onWarmEdit={warmFile}
          preview={
            canPreviewChange(file)
              ? {
                  // A file whose new version can't be read keeps only its diff.
                  available: page.text !== null,
                  shown: previewShown(file),
                  needsText: previewShown(file) && !page.current,
                  onToggle: () => togglePreview(file),
                  onRead: (read) => publishPreviewText(file, read),
                }
              : undefined
          }
          conflicts={
            conflicts.length
              ? {
                  count: conflicts.length,
                  shown: Math.min(conflictAt.get(file.path) ?? 0, conflicts.length - 1) + 1,
                  onStep: (direction) => stepCardConflict(file.path, direction),
                }
              : null
          }
        />
      );
      // Viewed is external state. Reconcile the existing header portals on updates.
    },
    [
      byPath,
      cwd,
      data,
      workspaceId,
      queryForFile,
      refreshKey,
      active,
      collapsed,
      toggle,
      publish,
      onConflictReadStart,
      onConflictReadResolved,
      onConflictReadFailed,
      viewedVersion,
      conflictItems,
      conflictAt,
      stepCardConflict,
      editFile,
      warmFile,
      previewShown,
      previewState,
      togglePreview,
      publishPreviewText,
      review.fileCommentsAvailable,
      commentOnFile,
    ],
  );

  return (
    <>
      {active &&
        toolbarContainer &&
        createPortal(
          <div className="flex h-full items-center justify-end gap-1">
            <div className="bg-bg2 flex items-center rounded-md p-0.5">
              {(["unified", "split"] as const).map((style) => (
                <Tooltip
                  key={style}
                  label={style === "unified" ? "Unified diff" : "Split diff"}
                >
                  <IconButton
                    size="standard"
                    label={
                      style === "unified" ? "Unified diff" : "Split diff"
                    }
                    aria-pressed={diffStyle === style}
                    className={cn(
                      // 24px segment inside the 2px-inset track above.
                      "text-fg2 size-6",
                      diffStyle === style && "bg-bg1 text-fg1",
                    )}
                    onClick={() => setDiffStyle(style)}
                  >
                    {style === "unified" ? (
                      <AlignJustify className="size-3.5" />
                    ) : (
                      <Columns2 className="size-3.5" />
                    )}
                  </IconButton>
                </Tooltip>
              ))}
            </div>
            <Tooltip
              label={allCollapsed ? "Expand all" : "Collapse all"}
            >
              <IconButton
                size="standard"
                disabled={!files.length}
                label={
                  allCollapsed ? "Expand all diffs" : "Collapse all diffs"
                }
                onClick={() =>
                  setFolds(() => ({ all: !allCollapsed, exceptions: new Set() }))
                }
              >
                {allCollapsed ? (
                  <ChevronsUpDown className="size-3.5" />
                ) : (
                  <ChevronsDownUp className="size-3.5" />
                )}
              </IconButton>
            </Tooltip>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <IconButton size="standard" label="View options" aria-pressed={hideWhitespace || hideComments || undefined}>
                  <MoreHorizontal className="size-3.5" />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-56">
                {onRefresh && <DropdownMenuItem inset onSelect={() => onRefresh()}>Refresh</DropdownMenuItem>}
                <DropdownMenuCheckboxItem
                  checked={hideWhitespace}
                  onCheckedChange={(checked) => setHideWhitespace(checked === true)}
                >
                  Hide whitespace
                </DropdownMenuCheckboxItem>
                {review.commentsAvailable !== false && (
                  <DropdownMenuCheckboxItem
                    checked={hideComments}
                    onCheckedChange={(checked) => setHideComments(checked === true)}
                  >
                    Hide comments
                  </DropdownMenuCheckboxItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={!commentSteps.below} onSelect={commentSteps.next}>
                  Next comment
                  {nextCommentKeys && <DropdownMenuShortcut>{nextCommentKeys}</DropdownMenuShortcut>}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!commentSteps.above} onSelect={commentSteps.previous}>
                  Previous comment
                  {previousCommentKeys && <DropdownMenuShortcut>{previousCommentKeys}</DropdownMenuShortcut>}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>,
          toolbarContainer,
        )}
      <div
        className="absolute inset-0 flex min-h-0 flex-col focus-visible:outline-none"
        tabIndex={active ? 0 : -1}
        aria-label="Changes diff. Press Command or Control Shift M to comment on lines."
        onPointerDownCapture={() => { commentAtHit.current = null; }}
        onKeyDown={(event) =>
          inlineReview.onKeyDown(
            event,
            selected ?? shown[0]?.path,
            (selection) => view.current?.setSelectedLines(selection),
            commentAtHit.current?.selection,
          )
        }
      >
        <ChangesFindBar
          active={active}
          scroller={scroller}
          view={view}
          redraw={redrawFind}
          expanded={expanded.current}
          shows={shownContents}
          files={files}
          cwd={cwd}
          layout={diffStyle}
          queryForFile={queryForFile}
          refreshKey={refreshKey}
          onCloseAt={hit => {
            const snapshot = hit && snapshotFor(hit.id);
            commentAtHit.current = hit && snapshot
              ? { revision: snapshot.revision, selection: { id: hit.id, range: { start: hit.line, end: hit.line, side: hit.side } } }
              : null;
          }}
          openFile={(path) => {
            const file = byPath.get(path);
            if (!file) return;
            // Find positions the line itself. Consume its sidebar selection
            // before reconciling the list can scroll to the file header.
            lastNavigation.current = { selected: path, request: selectionRequest, fromFind: true };
            onFindFile?.(path);
            if (collapsed(path)) {
              toggle(path);
              view.current?.scrollTo({ type: "item", id: path, align: "start", behavior: "instant" });
            }
            if (previewShown(file)) togglePreview(file);
            if (!file.patch) {
              const key = changesDiffDataKey(queryForFile(file), file, refreshKey, "patch");
              const value = peekChangesDiffData(key);
              if (value) publish(file, key, value);
            }
          }}
        />
        <CodeView
          ref={view}
          containerRef={setScroller}
          items={items}
          options={options}
          renderCustomHeader={renderHeader}
          renderAnnotation={renderAnnotation}
          renderCodeViewFooter={() => (
            <>
              {inlineReview.issue && (
                <p
                  role="status"
                  className="text-fg3 px-3 py-2 font-sans text-xs"
                >
                  {inlineReview.issue}
                </p>
              )}
              <ReviewFeedback review={review} />
            </>
          )}
          className="relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        />
        {active && !hideComments && (
          <ReviewCommentSteps
            above={commentSteps.above}
            below={commentSteps.below}
            onPrevious={commentSteps.previous}
            onNext={commentSteps.next}
          />
        )}
      </div>
    </>
  );
}


/** Card actions that appear while the header is hovered or keyboard-focused. */
const HEADER_HOVER_ACTION =
  "pointer-events-none shrink-0 opacity-0 group-hover/diff-header:pointer-events-auto group-hover/diff-header:opacity-100 group-has-focus-visible/diff-header:pointer-events-auto group-has-focus-visible/diff-header:opacity-100 hover:bg-transparent [&_svg]:size-3";

/** A file's status as a tag before its Viewed box: New in green, Deleted and
 *  Conflicted in red, Renamed in grey; a modified file has none. */
const FILE_STATUS_TAG: Partial<
  Record<FileChangeStatus, { label: string; variant: "success" | "failure" | "neutral" }>
> = {
  added: { label: "New", variant: "success" },
  untracked: { label: "New", variant: "success" },
  deleted: { label: "Deleted", variant: "failure" },
  conflicted: { label: "Conflicted", variant: "failure" },
  renamed: { label: "Renamed", variant: "neutral" },
};

function ChangesDiffHeader({
  file,
  query,
  cwd,
  workspaceId,
  refreshKey,
  active,
  collapsed,
  onToggle,
  onData,
  onConflictReadStart,
  onConflictReadResolved,
  onConflictReadFailed,
  hydrateOnMount,
  notice,
  viewed,
  onEdit,
  onWarmEdit,
  onComment,
  conflicts,
  preview,
}: {
  file: ChangedFile;
  query: WorkspaceFileDiffQuery;
  cwd: string;
  workspaceId: string;
  refreshKey: number;
  active: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onData: (file: ChangedFile, key: string, value: ChangesDiffData, retry: boolean) => void;
  onConflictReadStart: (path: string) => void;
  onConflictReadResolved: (path: string) => void;
  onConflictReadFailed: (path: string) => void;
  hydrateOnMount: boolean;
  notice?: string;
  viewed: boolean;
  /** Opens the file in the File tab's editable Diff view; absent when the
   *  File tab can't edit it. */
  onEdit?: (path: string) => void;
  onWarmEdit: (path: string) => void;
  /** Opens a whole-file comment; absent when the workspace store can't keep one. */
  onComment?: (path: string) => void;
  /** An expanded conflicted card's navigator. */
  conflicts?: {
    count: number;
    shown: number;
    onStep: (direction: 1 | -1) => void;
  } | null;
  /** A Markdown or SVG card's Preview/Diff switch. `needsText` asks the card to
   *  read its new version, which arrives through `onRead`. */
  preview?: {
    available: boolean;
    shown: boolean;
    needsText: boolean;
    onToggle: () => void;
    onRead: (read: { text: string | null } | "failed") => void;
  };
}) {
  const viewedKeys = useShortcutText("toggle-file-viewed");
  // A card without a list patch draws its own -U3 patch first; full context
  // waits for hidden-line expansion or copy.
  const depth = file.patch ? "full" : "patch";
  const key = changesDiffDataKey(query, file, refreshKey, depth);
  useLayoutEffect(() => {
    if (active && !collapsed && hydrateOnMount) return retainChangesDiffData(key);
  }, [active, collapsed, hydrateOnMount, key]);
  const [failure, setFailure] = useState<{ key: string; error: string | null }>(
    { key, error: null },
  );
  const error = failure.key === key ? failure.error : null;
  const setError = useCallback(
    (error: string | null) => setFailure({ key, error }),
    [key],
  );
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const pending = pendingKey === key;
  const [copied, setCopied] = useState(false);
  const managed = useWorkbenchStatusSource(
    {
      active,
      error,
      pending,
      retry: async () => {
        await retry().catch(() => {});
      },
    },
    key,
  );
  const latest = useRef({
    key,
    file,
    query,
    cwd,
    onData,
    onConflictReadStart,
    onConflictReadResolved,
    onConflictReadFailed,
  });
  latest.current = {
    key,
    file,
    query,
    cwd,
    onData,
    onConflictReadStart,
    onConflictReadResolved,
    onConflictReadFailed,
  };
  const load = useCallback(async (retry = false) => {
    setPendingKey(key);
    const args = latest.current;
    const cached = peekChangesDiffData(key);
    const trackConflictRead =
      args.file.status === "conflicted" &&
      !isCloudWorkspace(args.cwd) &&
      cached === undefined;
    if (trackConflictRead) args.onConflictReadStart(args.file.path);
    try {
      const value =
        cached ??
        (await loadChangesDiffData(key, args.query, args.file, args.cwd, depth, retry));
      if (trackConflictRead) args.onConflictReadResolved(args.file.path);
      args.onData(args.file, key, value, retry);
      setError(null);
      return value;
    } catch (failure) {
      if (trackConflictRead) args.onConflictReadFailed(args.file.path);
      setError(failure instanceof Error ? failure.message : String(failure));
      throw failure;
    } finally {
      setPendingKey((current) => (current === key ? null : current));
    }
  }, [key, depth, setError]);
  const loadCopyText = useCallback(async (retry = false) => {
    const value = await load(retry);
    if (value.copyText !== undefined || depth === "full") return value.copyText;
    const args = latest.current;
    const fullKey = changesDiffDataKey(args.query, args.file, refreshKey);
    const full =
      peekChangesDiffData(fullKey) ??
      (await loadChangesDiffData(fullKey, args.query, args.file, args.cwd, undefined, retry));
    return full.copyText;
  }, [load, depth, refreshKey]);
  useEffect(() => {
    if (!active || collapsed || !hydrateOnMount) return;
    let cancelled = false;
    setError(null);
    void load().catch((error) => {
      if (!cancelled)
        setError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      cancelled = true;
    };
  }, [active, collapsed, hydrateOnMount, load, setError]);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const readPreview = useCallback(async (isCurrent: () => boolean, retry = false) => {
    try {
      const text = await loadCopyText(retry);
      if (isCurrent()) previewRef.current?.onRead({ text: text ?? null });
    } catch (failure) {
      if (!isCurrent()) return;
      // The compact diff can be there while the full read behind the page failed.
      setError(failure instanceof Error ? failure.message : String(failure));
      previewRef.current?.onRead("failed");
    }
  }, [loadCopyText, setError]);
  const needsPreviewText = preview?.needsText === true;
  useEffect(() => {
    if (!active || collapsed || !needsPreviewText) return;
    let cancelled = false;
    void readPreview(() => !cancelled);
    return () => {
      cancelled = true;
    };
  }, [active, collapsed, needsPreviewText, readPreview]);
  const retry = async () => {
    setError(null);
    if (preview?.shown) await readPreview(() => latest.current.key === key, true);
    else await load(true);
  };
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <div
      data-testid="changes-diff-header"
      data-file-path={file.path}
      // A collapsed card is only its header, so the card's own edge closes it.
      className={cn(
        "group/diff-header bg-bg1 border-border1 text-fg2 flex h-9 min-w-0 items-center gap-2 px-2 font-sans text-xs",
        !collapsed && "border-b",
      )}
    >
      <Tooltip
        label={collapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
      >
        <IconButton
          size="standard"
          className="relative shrink-0 hover:bg-transparent [&_svg]:size-3.5"
          label={`${collapsed ? "Expand" : "Collapse"} ${file.path}`}
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          <span className="flex items-center justify-center group-hover/diff-header:opacity-0 group-has-focus-visible/diff-header:opacity-0">
            <FileTypeIcon name={file.path} size={14} />
          </span>
          <ChevronDown
            className={cn(
              "absolute opacity-0 group-hover/diff-header:opacity-100 group-has-focus-visible/diff-header:opacity-100",
              collapsed && "-rotate-90",
            )}
          />
        </IconButton>
      </Tooltip>
      <button
        className="hover:text-fg1 min-w-0 text-left"
        onClick={onToggle}
        title={
          file.oldPath && file.oldPath !== file.path
            ? `${file.oldPath} → ${file.path}`
            : file.path
        }
      >
        <FilePathLabel path={file.path} />
      </button>
      {file.lineCountsKnown !== false && (
        <span className="flex shrink-0 gap-1 tabular-nums">
          <span className="text-green-text">+{file.additions}</span>
          <span className="text-red-text">−{file.deletions}</span>
        </span>
      )}
      {preview?.available && (
        <Tooltip label={preview.shown ? "Show diff" : "Show preview"}>
          <IconButton
            size="standard"
            className="shrink-0 [&_svg]:size-3.5"
            label={`${preview.shown ? "Show diff of" : "Show preview of"} ${file.path}`}
            onClick={preview.onToggle}
          >
            {preview.shown ? <FileDiff /> : <Eye />}
          </IconButton>
        </Tooltip>
      )}
      {conflicts && !collapsed && (
        <ConflictNavigator
          count={conflicts.count}
          shown={conflicts.shown}
          onPrevious={() => conflicts.onStep(-1)}
          onNext={() => conflicts.onStep(1)}
          disabled={!active}
        />
      )}
      {/* The header's one action, on the file that failed; the error rides
          in its tooltip. */}
      {error && !managed && (
        <Tooltip label={error}>
          <Button
            size="compact"
            className="shrink-0"
            aria-label={`Retry ${file.path}`}
            onClick={() => {
              void retry().catch(() => {});
            }}
          >
            Retry diff
          </Button>
        </Tooltip>
      )}
      {notice && (
        <Tooltip label={notice}>
          <CircleAlert
            aria-label={notice}
            className="text-yellow-text size-3.5 shrink-0"
          />
        </Tooltip>
      )}
      <Tooltip label="Copy file">
        <IconButton
          size="standard"
          className={HEADER_HOVER_ACTION}
          label={`Copy ${file.path}`}
          disabled={file.binary}
          onClick={() => {
            const immediate = initial(file).copyText;
            void (
              immediate === undefined
                ? loadCopyText().then((copyText) => {
                    if (copyText === undefined)
                      throw new Error(
                        "File content is unavailable for this change",
                      );
                    return copyText;
                  })
                : Promise.resolve(immediate)
            )
              .then((copyText) => navigator.clipboard.writeText(copyText))
              .then(() => setCopied(true))
              .catch(copyFailed);
          }}
        >
          {copied ? <Check /> : <Copy />}
        </IconButton>
      </Tooltip>
      {onComment && (
        <Tooltip label="Comment on file">
          <IconButton
            size="standard"
            className={HEADER_HOVER_ACTION}
            label={`Comment on ${file.path}`}
            onClick={() => onComment(file.path)}
          >
            <MessageSquarePlus />
          </IconButton>
        </Tooltip>
      )}
      {onEdit && (
        <Tooltip label="Edit file">
          <IconButton
            size="standard"
            className={HEADER_HOVER_ACTION}
            label={`Edit ${file.path}`}
            onPointerEnter={() => onWarmEdit(file.path)}
            onFocus={() => onWarmEdit(file.path)}
            onClick={() => onEdit(file.path)}
          >
            <Pencil />
          </IconButton>
        </Tooltip>
      )}
      {/* A modified file carries no tag; the others say what changed. */}
      {FILE_STATUS_TAG[file.status] && (
        <Badge
          variant={FILE_STATUS_TAG[file.status]!.variant}
          className="ml-auto"
        >
          {FILE_STATUS_TAG[file.status]!.label}
        </Badge>
      )}
      {/* The checkbox alone; its name stays Viewed for screen readers. */}
      <Tooltip
        label={viewed ? "Mark unviewed" : "Mark viewed"}
        shortcut={viewedKeys}
      >
        <label
          className={cn(
            "flex size-7 shrink-0 cursor-pointer items-center justify-center",
            !FILE_STATUS_TAG[file.status] && "ml-auto",
          )}
        >
          <Checkbox
            checked={viewed}
            aria-label={`Viewed ${file.path}`}
            onChange={() => toggleChangedFileViewed(workspaceId, file)}
          />
        </label>
      </Tooltip>
    </div>
  );
}
