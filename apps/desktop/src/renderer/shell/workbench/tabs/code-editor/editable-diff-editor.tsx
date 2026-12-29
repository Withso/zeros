import {
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ElementType,
} from "react";
import {
  DEFAULT_CODE_VIEW_LAYOUT,
  parseDiffFromFile,
  type CodeViewItem,
  type FileContents,
} from "@pierre/diffs";
import {
  Editor,
  EditStateManager,
  type EditorFactory,
} from "@pierre/diffs/edit";
import { CodeView, EditProvider, type CodeViewHandle } from "@pierre/diffs/react";
import { cloudRepositoryFolder } from "@/renderer/platform/bridge/cloud-repository-routing";
import { reviewContentRevision, type ReviewCodeSnapshot } from "@/renderer/features/code-review/review-anchors";
import { reviewAnnotationVersion, type ReviewAnnotationPayload } from "@/renderer/features/code-review/review-annotations";
import { reviewCodeViewVersion } from "@/renderer/features/code-review/review-code-view-items";
import { ReviewFeedback } from "@/renderer/features/code-review/review-feedback";
import { labelReviewGutter, REVIEW_GUTTER_CSS } from "@/renderer/features/code-review/review-pierre-options";
import { useDiffSelection } from "@/renderer/features/code-review/use-diff-selection";
import { useInlineReview } from "@/renderer/features/code-review/use-inline-review";
import type { CodeReviewController } from "@/renderer/features/code-review/use-code-review";
import { isNativeEditHistoryTarget, registerEditHistory } from "@/renderer/shared/ui/edit-history";
import { useCodeFontRevision } from "@/renderer/shared/theme/code-font";
import { useCodeTheme } from "@/renderer/shared/theme/use-code-theme";
import {
  FILES_DIFF_GUTTER_CSS,
  finishDiffRender,
  NEW_FILE_DIFF_CSS,
  zerosCodeViewOptions,
} from "@/renderer/shared/theme/diff-theme";
import { useWorkbenchStatusSource } from "../../tab-status";
import { useScrollMemory } from "../../../scroll-memory";
import {
  loadWorkspaceFileDiff,
  useWorkspaceFileDiffSnapshot,
  workspaceFileDiffKey,
  type WorkspaceFileDiffQuery,
} from "../../../workspace-file-data-cache";
import { hashString } from "../use-viewed-files";
import {
  EditableDiffUnavailable,
  editableDiffBase,
  withEditableContext,
  type EditableDiffUnavailableReason,
} from "./editable-diff-model";
import { FileDiff, FileMinus, FileXCorner } from "lucide-react";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { EmptyState } from "@/renderer/shared/ui/layout/empty-state";

/** A comparison that can't become an editor says so in the body, with the way
 *  out; only a partial read offers Retry, the one case a reload can fix. */
const UNAVAILABLE: Record<
  EditableDiffUnavailableReason,
  { icon: ElementType; message: string }
> = {
  "too-large": { icon: FileXCorner, message: "This diff is too large to edit here." },
  binary: { icon: FileXCorner, message: "Binary files can’t be edited in Diff view." },
  deleted: { icon: FileMinus, message: "This file is deleted in this comparison." },
  partial: { icon: FileDiff, message: "Diff view needs the whole file to edit it." },
};

const createEditor: EditorFactory<ReviewAnnotationPayload, undefined> = (
  type,
  options,
  key,
) => new Editor(type, { ...options, ownsVerticalViewport: true }, key);

interface EditableDiffEditorProps {
  query: WorkspaceFileDiffQuery;
  value: string;
  savedContent: string;
  isNewFile: boolean;
  /** Changes only on an external replacement or explicit discard. */
  revision: number;
  refreshKey: number;
  active: boolean;
  onChange: (value: string) => void;
  onSave: (value: string) => void;
  onTurnOffDiffView: () => void;
  scrollMemoryKey: string;
  lineNumbers?: boolean;
  wordWrap?: boolean;
  /** The shared unified/split preference. Split edits the new side. */
  diffStyle?: "unified" | "split";
  review: CodeReviewController;
}

export function EditableDiffEditor(props: EditableDiffEditorProps) {
  const { query, savedContent, isNewFile, active, refreshKey } = props;
  const completeQuery = useMemo(
    () => ({ ...query, fullContext: true }),
    [query],
  );
  const snapshot = useWorkspaceFileDiffSnapshot(completeQuery);
  useEffect(() => {
    if (active)
      void loadWorkspaceFileDiff(completeQuery, { maxAgeMs: 15_000 }).catch(
        () => {},
      );
  }, [active, completeQuery, refreshKey]);
  // The patch owns the baseline. A save echo changing the current source must
  // not move that baseline or replace Pierre's live session before Git replies.
  const baseline = useMemo(() => {
    if (snapshot.data === undefined) return null;
    try {
      return {
        oldFile: editableDiffBase(
          snapshot.data,
          query.path,
          savedContent,
          isNewFile,
          cloudRepositoryFolder(query.workspaceId, query.path),
        ),
        error: null,
      };
    } catch (error) {
      return { oldFile: null, error };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- savedContent is fallback text only when a new complete comparison arrives
  }, [snapshot.data, snapshot.updatedAt, query.workspaceId, query.path, isNewFile]);
  const unavailable =
    baseline?.error instanceof EditableDiffUnavailable ? baseline.error : null;
  const retry = () => loadWorkspaceFileDiff(completeQuery, { force: true });
  useWorkbenchStatusSource(
    {
      active,
      // The body owns a refusal; the banner keeps read failures.
      error: unavailable ? null : (baseline?.error ?? snapshot.error),
      pending: snapshot.loading || snapshot.refreshing,
      hasContent: (!!baseline && !baseline.error) || !!unavailable,
      retry,
    },
    workspaceFileDiffKey(completeQuery),
  );
  if (unavailable) {
    const { icon, message } = UNAVAILABLE[unavailable.reason];
    return (
      <EmptyState
        icon={icon}
        action={
          <div className="flex items-center gap-2">
            <Button
              size="compact"
              onClick={props.onTurnOffDiffView}
            >
              Turn off Diff view
            </Button>
            {unavailable.reason === "partial" ? (
              <Button variant="ghost" size="compact" onClick={() => void retry()}>
                Retry
              </Button>
            ) : null}
          </div>
        }
      >
        {message}
      </EmptyState>
    );
  }
  if (!baseline || baseline.error)
    return <div className="h-full" aria-busy={snapshot.loading || undefined} />;
  return (
    <EditableDiffSession
      key={JSON.stringify([
        query.path,
        props.revision,
        baseline.oldFile?.name,
        baseline.oldFile ? hashString(baseline.oldFile.contents) : null,
      ])}
      {...props}
      oldFile={baseline.oldFile}
    />
  );
}

function EditableDiffSession({
  value,
  query,
  oldFile,
  active,
  onChange,
  onSave,
  scrollMemoryKey,
  lineNumbers = true,
  wordWrap = true,
  diffStyle = "unified",
  review,
}: EditableDiffEditorProps & { oldFile: FileContents | null }) {
  const sessionKey = useId();
  const historyRoot = useRef<HTMLDivElement>(null);
  const codeView = useRef<CodeViewHandle<ReviewAnnotationPayload, undefined>>(null);
  useLayoutEffect(() => {
    if (!active || !historyRoot.current) return;
    return registerEditHistory(historyRoot.current, (direction, target) => {
      if (isNativeEditHistoryTarget(target)) return false;
      codeView.current?.getEditor(query.path)?.[direction]();
      return true;
    });
  }, [active, query.path]);
  // A native edit can be followed by Save before React commits its draft prop.
  const currentValue = useRef(value);
  const theme = useCodeTheme();
  const fontRevision = useCodeFontRevision();
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  useScrollMemory(scroller, scrollMemoryKey);
  const [item, setItem] = useState<CodeViewItem<ReviewAnnotationPayload>>(() => {
    const file = { name: query.path, contents: value };
    // An empty comparison has no diff rows to attach an editor to. Pierre's
    // file editor supplies the initial caret without inventing a saved line.
    return value === "" && !oldFile?.contents
      ? { id: query.path, type: "file", version: 0, file }
      : {
          id: query.path,
          type: "diff",
          version: 0,
          fileDiff: withEditableContext(parseDiffFromFile(oldFile, file)),
        };
  });
  // Comments anchor to the draft on screen. Pierre moves placed annotations
  // with each edit itself; the deferred snapshot only catches up for anchors.
  const inline = useInlineReview(review, active, query.path);
  const { annotationsForDiff } = inline;
  const reviewedText = useDeferredValue(value);
  const snapshot = useMemo<Extract<ReviewCodeSnapshot, { kind: "diff" }>>(
    () => ({
      kind: "diff",
      path: query.path,
      revision: reviewContentRevision(JSON.stringify([oldFile?.contents ?? null, reviewedText])),
      fileDiff: parseDiffFromFile(oldFile, { name: query.path, contents: reviewedText }),
    }),
    [oldFile, query.path, reviewedText],
  );
  // An empty new file starts as a plain file item, which has no diff sides.
  const commentable = item.type === "diff";
  const annotations = useMemo(
    () => (commentable ? annotationsForDiff(query.path, snapshot) : []),
    [commentable, annotationsForDiff, query.path, snapshot],
  );
  // Edit notifications go to the shared draft, not back into controlled items.
  // Replacing input per keystroke destroys native selection/IME/undo state:
  // keep the same fileDiff so only the annotations reach the live session.
  const annotationVersion = reviewAnnotationVersion(annotations);
  const stableAnnotations = useMemo(
    () => annotations,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- equal annotation content keeps Pierre's session annotations untouched
    [annotationVersion],
  );
  const items = useMemo(
    () => [
      {
        ...item,
        edit: true,
        annotations: stableAnnotations,
        version: reviewCodeViewVersion(`${item.version ?? 0}:${annotationVersion}`),
      },
    ],
    [item, stableAnnotations, annotationVersion],
  );
  const selectionRedrawn = useDiffSelection({
    active,
    view: codeView,
    scroller,
    items,
    layout: diffStyle,
    editor: () => codeView.current?.getEditor(query.path),
  });
  // An empty base is a new or untracked file: no row wash, only bars and +.
  const newFile = oldFile === null;
  const options = useMemo(() => {
    const base = zerosCodeViewOptions<ReviewAnnotationPayload>({
      diffStyle,
      codeThemeId: theme,
      fontRevision,
      disableFileHeader: true,
      surface: "bg1",
    });
    // Pierre leaves removed lines out of a drag across them and copies text
    // selected inside one; blocking selection there would lose the latter.
    // Only the gutter +: dragging the line numbers keeps selecting text to edit.
    const { enableGutterUtility, lineHoverHighlight, onGutterUtilityClick } = inline.options;
    return {
      ...base,
      enableGutterUtility: enableGutterUtility && commentable,
      lineHoverHighlight,
      onGutterUtilityClick,
      onPostRender: (node: HTMLElement) => {
        finishDiffRender(node);
        labelReviewGutter(node);
        selectionRedrawn();
      },
      unsafeCSS: `${base.unsafeCSS}${FILES_DIFF_GUTTER_CSS}${REVIEW_GUTTER_CSS}${newFile ? NEW_FILE_DIFF_CSS : ""}`,
      disableLineNumbers: !lineNumbers,
      overflow: wordWrap ? ("wrap" as const) : ("scroll" as const),
      // The plain editor's 12px above the first line and below the last.
      layout: {
        ...DEFAULT_CODE_VIEW_LAYOUT,
        ...base.layout,
        paddingTop: 12,
        paddingBottom: 12,
      },
      expandUnchanged: true,
    };
  }, [theme, fontRevision, newFile, lineNumbers, wordWrap, diffStyle, inline.options, commentable, selectionRedrawn]);
  useEffect(
    () => () => {
      EditStateManager.clear("file-diff", sessionKey);
      EditStateManager.clear("file", sessionKey);
    },
    [sessionKey],
  );
  return (
    <div
      ref={historyRoot}
      data-editable-diff
      className="h-full min-h-0 select-text"
      aria-label={`Editable diff for ${query.path}`}
      onKeyDownCapture={(event) => {
        if (
          active &&
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          event.stopPropagation();
          onSave(currentValue.current);
        }
      }}
    >
      <EditProvider createEditor={createEditor}>
        {/* A virtual viewport initialized at zero size cannot attach an editor.
            Keep the document/session here; mount its viewport only when shown. */}
        {active && (
          <CodeView
            ref={codeView}
            items={items}
            options={options}
            containerRef={setScroller}
            getEditStateKey={() => sessionKey}
            renderAnnotation={inline.renderAnnotation}
            renderCodeViewFooter={() => (
              <>
                {inline.issue && (
                  <p role="status" className="text-fg3 px-3 py-2 font-sans text-xs">
                    {inline.issue}
                  </p>
                )}
                <ReviewFeedback review={review} />
              </>
            )}
            onItemEditChange={(event) => {
              if (active) {
                currentValue.current = event.file.contents;
                onChange(event.file.contents);
              }
            }}
            onItemEditComplete={(_event, _item, nextItem) => {
              setItem((current) => ({
                ...(nextItem.type === "diff"
                  ? {
                      ...nextItem,
                      fileDiff: withEditableContext(nextItem.fileDiff),
                    }
                  : nextItem),
                version: (current.version ?? 0) + 1,
              }));
              return "accept";
            }}
            className="h-full min-h-0 overflow-x-hidden overflow-y-auto"
          />
        )}
      </EditProvider>
    </div>
  );
}
