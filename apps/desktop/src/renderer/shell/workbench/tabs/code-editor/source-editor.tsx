// ──────────────────────────────────────────────────────────
// SourceEditor — editable file source for the Files-tab Edit mode
// ──────────────────────────────────────────────────────────
//
// Shares one draft between source and Pierre diff editing, with auto save and
// dirty tracking plus ⌘S / File options save through
// the engine write path (writeWorkspaceFile). A Git conflict is resolved in
// place (merge-conflict-blocks): accepting a block is an ordinary edit, so it
// shares this draft, its undo history and its saves.
// Cloud .env files are the exception: saves require explicit confirmation.
// A file in an older encoding is saved in it. A letter the encoding doesn't
// have holds the save until the letter is gone or the file becomes UTF-8.
//
// Mounted with key={cwd::path} by the file viewer, so a new file = fresh state.
// The viewer owns the on-disk read (it re-reads on gitRefresh) and passes the
// latest `content` down; this component owns the editable draft.
// ──────────────────────────────────────────────────────────

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudEnvironmentPath } from "@zeros/protocol/cloud-v2-relay";
import { encodeText, encodingName } from "@zeros/protocol/text-encoding";

import { CodeEditor } from "./index";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import {
  writeWorkspaceFile,
  type WriteFileResult,
} from "@/renderer/platform/files";
import { triggerGitRefresh } from "@/renderer/shell/use-git-refresh-key";
import { setWorkbenchEditorDirty, takeWorkbenchEditorClosing } from "./editor-state";
import { resolveDiskContentSync } from "./source-editor-sync";
import { consumeForgottenEditorDraft, editorDraftJournal, editorDraftKey } from "./draft-journal";
import { onNativeBeforeQuit } from "@/renderer/platform/runtime";
import { recordCloudFileEdit } from "@/renderer/state/cloud-file-edit-activity";
import { recordWorkspaceActivity } from "@/renderer/state/workspace-store";
import type { CodeReviewController } from "@/renderer/features/code-review/use-code-review";
import { useEditorCodeReview } from "@/renderer/features/code-review/use-editor-code-review";
import { conflictMarkerNotice } from "@/renderer/features/code-review/merge-conflict-rows";
import { Button } from "@/renderer/shared/ui/primitives";
import { MessageRow } from "@/renderer/shared/ui/primitives/message-row";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import type { EditorView } from "@codemirror/view";
import type { WorkspaceFileBlameQuery, WorkspaceFileDiffQuery } from "../../../workspace-file-data-cache";
import { EditorGitBlame } from "./editor-git-blame";
import type { EditorKeybindings } from "./editor-preferences";
import { gitBlameGutter } from "./git-blame-gutter";
import { EditableDiffEditor } from "./editable-diff-editor";
import type { FileEditorControls } from "./file-editor-options";
import { goToConflict, mergeConflictBlocks, type EditorConflictStatus } from "./merge-conflict-blocks";
import type { LineReveal } from "./line-reveal";

/** A rejected write never reached a verdict (engine or cloud VM unreachable,
 * stopped, reconnecting); it is retried. A write the engine refused is final. */
const SAVE_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const saveRetryDelay = (attempt: number) =>
  SAVE_RETRY_DELAYS_MS[Math.min(attempt, SAVE_RETRY_DELAYS_MS.length) - 1]!;
const DRAFT_JOURNAL_DELAY_MS = 150;
const DISK_CHANGED = "The file changed on disk. Your edits are kept. ⌘S replaces the file with your draft.";
const fileName = (path: string) => path.split("/").pop() || path;
const BLAME_GUTTER = gitBlameGutter();
const missingCharacter = (text: string, encoding: string) => {
  const result = encodeText(text, encoding);
  return "missing" in result ? result.missing : null;
};
/** Characters that show nothing between quotation marks: controls, halves, spaces and accents without a letter. */
const INVISIBLE = /^[\p{C}\p{Z}\p{M}]/u;

interface SourceEditorProps {
  /** Owning File-tab id. Dirty state is registered per tab so this editor can
   * remain mounted while the user works in Terminal/Browser. */
  editorId: string;
  cwd: string;
  path: string;
  /** The latest on-disk content (the viewer re-reads this on gitRefresh). */
  content: string;
  /** The encoding of the file on disk, when it isn't UTF-8. */
  encoding?: string;
  /** True while the viewer shows Diff / Markdown preview instead of this editor
   *  — it stays mounted only to keep its draft, so it skips the synchronous
   *  first-paint highlight it wouldn't be painting anyway. */
  offscreen?: boolean;
  /** The owning File tab may still save its draft while showing Preview. */
  active?: boolean;
  autoSave?: boolean;
  /** File options: the number gutter and soft wrap, in source and Diff view. */
  lineNumbers?: boolean;
  wordWrap?: boolean;
  /** File options: the source editor's keys. Diff view has only its own. */
  keybindings?: EditorKeybindings;
  /** File options: annotate the source editor with each line's last commit. */
  gitBlameQuery?: WorkspaceFileBlameQuery;
  editableDiffQuery?: WorkspaceFileDiffQuery;
  onDiffViewChange?: (diffView: boolean) => void;
  /** Diff view follows the shared unified/split preference. */
  diffStyle?: "unified" | "split";
  refreshKey?: number;
  isNewFile?: boolean;
  onControlsChange?: (controls: FileEditorControls | null) => void;
  review: CodeReviewController;
  /** Git lists the file as unmerged: mark its conflict blocks in place. */
  isGitConflict?: boolean;
  /** A cited line to scroll to in source view. */
  reveal?: LineReveal;
}

export function SourceEditor({
  editorId,
  cwd,
  path,
  content,
  encoding: fileEncoding,
  offscreen,
  active = !offscreen,
  autoSave = false,
  lineNumbers = true,
  wordWrap = true,
  keybindings = "default",
  gitBlameQuery,
  editableDiffQuery,
  onDiffViewChange,
  diffStyle,
  refreshKey = 0,
  isNewFile = false,
  onControlsChange,
  review,
  isGitConflict = false,
  reveal,
}: SourceEditorProps) {
  const guardEnvironmentFile = isRemoteDestinationValue(cwd) || (isCloudWorkspace(cwd) && isCloudEnvironmentPath(fileName(path)));
  // Saved as UTF-8 since the file was last read.
  const [converted, setConverted] = useState(false);
  useEffect(() => { setConverted(false); }, [content, fileEncoding]);
  const encoding = !converted && encodingName(fileEncoding) ? fileEncoding : undefined;
  const encodingRef = useRef(encoding);
  encodingRef.current = encoding;
  // Such a save names the text it replaces, so a file that changed keeps both versions.
  const guarded = guardEnvironmentFile || encoding !== undefined;
  const guardedRef = useRef(guarded);
  guardedRef.current = guarded;
  const wasGuarded = useRef(guarded);
  const [draft, setDraft] = useState(content);
  const baselineRef = useRef(content); // last on-disk content we're in sync with
  const conflictingDraftBase = useRef<string | null>(null);
  const lastContentRef = useRef(content); // last `content` prop we processed
  const pendingSaveRef = useRef<string | null>(null);
  const saveEchoesRef = useRef<string[]>([]);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  useLayoutEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [editRevision, setEditRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The first character of the draft that the encoding doesn't have, once a save met it. */
  const [missing, setMissing] = useState<string | null>(null);
  const missingRef = useRef(missing);
  missingRef.current = missing;
  const dirty = draft !== baselineRef.current;
  const currentDraft = useRef(draft);
  const viewRef = useRef<EditorView | null>(null);
  const [editorView, setEditorView] = useState<EditorView | null>(null);
  const [conflictStatus, setConflictStatus] = useState<EditorConflictStatus | null>(null);
  const conflicts = isGitConflict ? conflictStatus : null;
  // Diff view waits until Git no longer lists the file as conflicted, so an
  // accept never swaps editors and drops the undo history behind it.
  // Git compares bytes, so it has no readable diff of an older encoding.
  const diffQuery = isGitConflict || encoding !== undefined ? undefined : editableDiffQuery;
  const [retryAttempt, setRetryAttempt] = useState(0);
  // The baseline is a ref; a confirmed save bumps this so effects that depend
  // on "is the draft saved" re-run even when React batches saving true/false.
  const [savedRevision, setSavedRevision] = useState(0);
  const explicitRetry = useRef<{ attempt: number; timer: ReturnType<typeof setTimeout> | null; generation: number }>({ attempt: 0, timer: null, generation: 0 });
  // A retry must never write text the user discarded or an adopted disk
  // update replaced, including a save still in flight when that happened.
  const cancelExplicitRetry = useCallback(() => {
    const retry = explicitRetry.current;
    if (retry.timer) clearTimeout(retry.timer);
    retry.timer = null;
    retry.attempt = 0;
    retry.generation += 1;
  }, []);
  const autoSaveRef = useRef(autoSave);
  autoSaveRef.current = autoSave;
  const editedSinceOpen = useRef(false);
  const journalKey = useMemo(() => editorDraftKey(cwd, path), [cwd, path]);
  const flushJournal = useRef<(() => Promise<void>) | null>(null);
  const journalWrite = useRef<Promise<void>>(Promise.resolve());
  // Only an entry this editor wrote is removed when its draft becomes clean;
  // a clean first render must not race the restore read for an older entry.
  const journaled = useRef(false);
  const editorReview = useEditorCodeReview({
    review,
    path,
    content: draft,
    active: !offscreen && !diffQuery,
  });
  const conflictBlocks = useMemo(
    () => (isGitConflict ? mergeConflictBlocks(setConflictStatus) : null),
    [isGitConflict],
  );
  // Diff view has no source editor to annotate.
  const blameQuery = diffQuery ? undefined : gitBlameQuery;
  const blameShown = !!blameQuery;
  const editorExtensions = useMemo(
    () => [
      ...(blameShown ? [BLAME_GUTTER] : []),
      editorReview.extensions,
      ...(conflictBlocks ? [conflictBlocks] : []),
    ],
    [editorReview.extensions, conflictBlocks, blameShown],
  );
  const reviewCreateView = editorReview.onCreateView;
  const focusSourceOnCreate = useRef(false);
  const createView = useCallback((view: EditorView) => {
    viewRef.current = view;
    setEditorView(view);
    reviewCreateView?.(view);
    if (focusSourceOnCreate.current) {
      focusSourceOnCreate.current = false;
      if (active && !offscreen) view.focus();
    }
  }, [reviewCreateView, active, offscreen]);

  // Register the dirty transition in the same input event as the draft write.
  // React normally flushes the effect below before the next tab click, but this
  // closes the tiny type→immediate-Terminal-click window deterministically.
  const changeDraft = useCallback(
    (next: string) => {
      void recordCloudFileEdit(cwd);
      editedSinceOpen.current = true;
      currentDraft.current = next;
      setDraft(next);
      if (next === baselineRef.current) conflictingDraftBase.current = null;
      setError(conflictingDraftBase.current === null ? null : DISK_CHANGED);
      if (missingRef.current !== null) setMissing(encodingRef.current ? missingCharacter(next, encodingRef.current) : null);
      setRetryAttempt(0);
      setWorkbenchEditorDirty(editorId, next !== baselineRef.current);
    },
    [cwd, editorId],
  );

  const restoreDraft = useCallback(
    (text: string, originalBase = baselineRef.current) => {
      if (!mountedRef.current) return;
      currentDraft.current = text;
      conflictingDraftBase.current = guardedRef.current && originalBase !== baselineRef.current ? originalBase : null;
      setDraft(text);
      setError(conflictingDraftBase.current === null ? null : DISK_CHANGED);
      setMissing(null);
      setRetryAttempt(0);
      setEditRevision(version => version + 1);
      setWorkbenchEditorDirty(editorId, text !== baselineRef.current);
    },
    [editorId],
  );

  // Reopening a file brings back what was typed but never saved. It is applied
  // only onto the exact content it was edited from; a file changed since then
  // keeps its disk content and the draft is offered instead.
  useEffect(() => {
    if (!journalKey) return;
    let cancelled = false;
    const journal = editorDraftJournal();
    if (consumeForgottenEditorDraft(journalKey)) {
      void journal.remove(journalKey).catch(() => {});
      return;
    }
    void journal.read(journalKey).then(entry => {
      if (cancelled || !entry) return;
      if (entry.draft === baselineRef.current) {
        if (!journaled.current) void journal.remove(journalKey).catch(() => {});
      } else if (!editedSinceOpen.current && entry.base === baselineRef.current) {
        restoreDraft(entry.draft);
      } else if (!encodingRef.current || !entry.draft.includes("\ufffd")) {
        // A draft from before the file's encoding was known has � for its letters.
        toast.info(`Unsaved changes to ${fileName(path)} weren't restored because the file changed.`, {
          id: `editor-draft:${journalKey}`,
          duration: 20_000,
          action: { label: "Restore", onClick: () => restoreDraft(entry.draft, entry.base) },
        });
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [journalKey, path, restoreDraft]);

  // Keep the unsaved draft outside this renderer as it changes, so a closed
  // tab, closed window, quit, update or archive cannot discard it.
  useEffect(() => {
    if (!journalKey) return;
    const flush = () => {
      flushJournal.current = null;
      const journal = editorDraftJournal();
      const text = currentDraft.current;
      const clean = text === baselineRef.current;
      // Reopening must still offer a conflicted draft for explicit restore.
      const base = conflictingDraftBase.current ?? baselineRef.current;
      if (clean && !journaled.current) return journalWrite.current;
      journaled.current = !clean;
      journalWrite.current = (clean
        ? journal.remove(journalKey)
        : journal.write({ key: journalKey, base, draft: text, updatedAt: Date.now() })
      ).catch(() => {});
      return journalWrite.current;
    };
    flushJournal.current = flush;
    const timer = setTimeout(flush, DRAFT_JOURNAL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [journalKey, draft, dirty, savedRevision]);

  // Quit and Restart to Update wait for this write; closing the window or
  // hiding the app flushes as well, best effort.
  useEffect(() => {
    const flush = () => { void flushJournal.current?.(); };
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    const stopQuit = onNativeBeforeQuit(async () => {
      await flushJournal.current?.();
      await journalWrite.current;
    });
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
      stopQuit();
    };
  }, []);

  useEffect(() => () => {
    void flushJournal.current?.();
    const retry = explicitRetry.current;
    if (retry.timer) clearTimeout(retry.timer);
    if (takeWorkbenchEditorClosing(editorId) && journalKey && !savingRef.current &&
        currentDraft.current !== baselineRef.current)
      toast.info(`Unsaved changes to ${fileName(path)} are kept`, {
        description: "Open the file again to continue editing.",
      });
  }, [editorId, journalKey, path]);

  // Mirror the dirty state to the per-tab registry (see editor-state) so
  // this File surface stays mounted across Terminal/Browser switches. Cleared
  // on unmount; the draft journal keeps a closed editor's unsaved text.
  useEffect(() => {
    setWorkbenchEditorDirty(editorId, dirty);
    return () => setWorkbenchEditorDirty(editorId, false);
  }, [editorId, dirty]);

  // A letter that the file's old encoding didn't have may fit in its new one.
  useEffect(() => {
    if (missingRef.current !== null) setMissing(encoding ? missingCharacter(currentDraft.current, encoding) : null);
  }, [encoding]);

  useEffect(() => {
    // A draft that waited in the file's old encoding is still kept when another program made the file UTF-8.
    const keepsDraft = guarded || wasGuarded.current || conflictingDraftBase.current !== null;
    wasGuarded.current = guarded;
    const previousBaseline = baselineRef.current;
    const sync = resolveDiskContentSync({
      incoming: content,
      lastSeen: lastContentRef.current,
      baseline: previousBaseline,
      draft,
      pendingSave: pendingSaveRef.current,
      saveEchoes: saveEchoesRef.current,
    });
    if (sync.kind === "unchanged") return;
    lastContentRef.current = content;
    baselineRef.current = sync.baseline;
    if (sync.kind === "adopt-disk") {
      cancelExplicitRetry();
      saveEchoesRef.current = [];
      if (keepsDraft && draft !== previousBaseline && draft !== content) {
        conflictingDraftBase.current ??= previousBaseline;
        setError(DISK_CHANGED);
        setSavedRevision(version => version + 1);
        return;
      }
      conflictingDraftBase.current = null;
      currentDraft.current = sync.draft;
      setDraft(sync.draft);
      setEditRevision(version => version + 1);
      setError(null);
      setMissing(null);
      // Clear synchronously so a dirty inactive File can return to lazy mounting
      // as soon as the authoritative external update has been adopted.
      setWorkbenchEditorDirty(editorId, false);
    } else if (conflictingDraftBase.current !== null && content === pendingSaveRef.current) {
      conflictingDraftBase.current = null;
      setError(null);
      setSavedRevision(version => version + 1);
    }
    pendingSaveRef.current = sync.pendingSave;
  }, [content, draft, editorId, guarded, cancelExplicitRetry]);

  const save = useCallback(
    async (text: string, convert = false) => {
      if (savingRef.current || !activeRef.current) return;
      if (text === baselineRef.current) return;
      const from = encodingRef.current;
      const lost = from && !convert ? missingCharacter(text, from) : null;
      setMissing(lost);
      if (lost !== null) { setError(null); return; }
      const lastSeenAtSaveStart = lastContentRef.current;
      pendingSaveRef.current = text;
      savingRef.current = true;
      setSaving(true);
      setError(null);
      // A save attempt is a deliberate workspace action at invocation time,
      // just like a submitted terminal command or prompt. Record before the
      // transport await so a slow write cannot leapfrog a later action in a
      // different workspace; ordinary typing remains passive.
      recordWorkspaceActivity(cwd);
      const retry = explicitRetry.current;
      const generation = retry.generation;
      if (retry.timer) { clearTimeout(retry.timer); retry.timer = null; }
      // writeWorkspaceFile rejects on transport absence (engine bridge down,
      // still connecting, cloud VM stopped or waking) instead of resolving.
      let unreachable = false;
      const write = from
        ? writeWorkspaceFile(cwd, path, text, { expectedContent: baselineRef.current, encoding: from, ...(convert ? { convert } : {}) })
        : guardEnvironmentFile
        ? writeWorkspaceFile(cwd, path, text, { expectedContent: baselineRef.current })
        : writeWorkspaceFile(cwd, path, text);
      const res = await write.catch(
        (err: unknown): WriteFileResult => {
          // Making a file UTF-8 is asked for once, and isn't repeated later.
          unreachable = !isRemoteDestinationValue(cwd) && !convert;
          return { kind: "error", path, bytes: 0, error: err instanceof Error ? err.message : String(err) };
        },
      );
      savingRef.current = false;
      if (unreachable) {
        // The draft is journaled, so this waits quietly: autosave retries the
        // latest text with backoff (and at once after the next edit); an
        // explicit save with autosave off retries the text it asked for.
        if (pendingSaveRef.current === text) pendingSaveRef.current = null;
        if (mountedRef.current) {
          if (autoSaveRef.current) setRetryAttempt(attempt => attempt + 1);
          else if (generation === retry.generation) {
            retry.attempt += 1;
            retry.timer = setTimeout(() => {
              retry.timer = null;
              void saveRef.current(text);
            }, saveRetryDelay(retry.attempt));
          }
        }
      } else if (res && res.kind === "success") {
        retry.attempt = 0;
        if (convert) { encodingRef.current = undefined; setConverted(true); }
        if (mountedRef.current) { setRetryAttempt(0); setSavedRevision(revision => revision + 1); }
        // Advance the baseline only — do NOT reset `draft`. The editor stays
        // editable during the await, so resetting it would silently discard any
        // keystrokes typed mid-save (and clear `dirty`, hiding the loss). A clean
        // draft already equals `text`; an edited one stays dirty so the next
        // save persists it.
        // If a different external version arrived while this write was pending,
        // leave its adopted baseline intact until the refresh below confirms
        // which writer won. Otherwise this successful write is authoritative.
        if (
          lastContentRef.current === lastSeenAtSaveStart ||
          lastContentRef.current === text
        ) {
          baselineRef.current = text;
          conflictingDraftBase.current = null;
        }
        saveEchoesRef.current = [...saveEchoesRef.current.filter(value => value !== text), text].slice(-4);
        if (mountedRef.current) setWorkbenchEditorDirty(editorId, currentDraft.current !== baselineRef.current);
        triggerGitRefresh(cwd); // origin-side File / All Files / Changes refresh
      } else if (res?.missingCharacter) {
        if (pendingSaveRef.current === text) pendingSaveRef.current = null;
        setMissing(res.missingCharacter);
      } else {
        if (pendingSaveRef.current === text) pendingSaveRef.current = null;
        setError(conflictingDraftBase.current === null ? res?.error ?? "Couldn't save the file" : DISK_CHANGED);
        if (guardEnvironmentFile || from) triggerGitRefresh(cwd);
        toast.error("Couldn't save file", { description: res?.error ?? "Try saving again when the workspace is available." });
      }
      setSaving(false);
    },
    [cwd, path, editorId, guardEnvironmentFile],
  );
  const saveRef = useRef(save);
  saveRef.current = save;

  // One debounce per visible owning tab. A refused write keeps the draft and
  // stops automatic retries until another edit or an explicit Save file; an
  // unreachable one retries with backoff. Conflicted files save like any other.
  useEffect(() => {
    if (!autoSave || !active || !dirty || saving || error || missing !== null) return;
    const delay = retryAttempt ? saveRetryDelay(retryAttempt) : 500;
    const timer = setTimeout(() => { void save(currentDraft.current); }, delay);
    return () => clearTimeout(timer);
  }, [autoSave, active, dirty, draft, saving, error, missing, save, retryAttempt]);

  const discardDraft = useCallback(() => {
    if (!activeRef.current || savingRef.current) return;
    cancelExplicitRetry();
    conflictingDraftBase.current = null;
    currentDraft.current = baselineRef.current;
    setDraft(baselineRef.current);
    setError(null);
    setMissing(null);
    setEditRevision(version => version + 1);
    setWorkbenchEditorDirty(editorId, false);
  }, [editorId, cancelExplicitRetry]);
  const conflictCount = conflicts?.count ?? 0;
  const conflictShown = conflicts?.shown ?? 0;
  const controls = useMemo<FileEditorControls>(() => ({
    dirty, saving,
    canSave: active && dirty && !saving,
    canDiscard: active && dirty && !saving,
    save: () => { void save(currentDraft.current); }, discard: discardDraft,
    conflicts: conflictCount
      ? {
          count: conflictCount,
          shown: conflictShown,
          previous: () => { if (viewRef.current) goToConflict(viewRef.current, -1); },
          next: () => { if (viewRef.current) goToConflict(viewRef.current, 1); },
        }
      : null,
  }), [active, dirty, saving, save, discardDraft, conflictCount, conflictShown]);
  useLayoutEffect(() => { onControlsChange?.(controls); }, [onControlsChange, controls]);
  useLayoutEffect(() => () => { onControlsChange?.(null); }, [onControlsChange]);

  const markerNotice = conflictMarkerNotice(conflicts?.parsed);

  return (
    <div
      className="bg-bg1 relative flex h-full min-h-0 flex-col"
      onBlur={event => {
        if (autoSave && !error && missing === null && !event.currentTarget.contains(event.relatedTarget)) void save(currentDraft.current);
      }}
      {...(offscreen ? { inert: "" } : {})}
    >
      {markerNotice && (
        <MessageRow tone="error" bar role="status">
          {markerNotice}
        </MessageRow>
      )}
      {error && (
        <MessageRow tone="error" bar role="alert">
          {error === DISK_CHANGED ? error : `Couldn't save ${path}. Your edits are kept; ⌘S tries again.`}
        </MessageRow>
      )}
      {!error && missing !== null && encoding && (
        <MessageRow tone="warning" bar role="alert" title={INVISIBLE.test(missing) ? undefined : `${encodingName(encoding)} can’t save “${missing}”.`} actions={
          <Button variant="ghost" size="compact" disabled={saving} onClick={() => { void save(currentDraft.current, true); }}>Save as UTF-8</Button>
        }>
          {INVISIBLE.test(missing) ? `${encodingName(encoding)} can’t save this text.` : (
            // In a narrow pane the sentence shortens and the letter stays.
            <span className="flex">
              <span className="truncate">{`${encodingName(encoding)} can’t save`}</span>
              <span className="shrink-0 whitespace-pre">{` “${missing}”.`}</span>
            </span>
          )}
        </MessageRow>
      )}
      <div className="min-h-0 flex-1">
        {diffQuery && onDiffViewChange ? (
          <EditableDiffEditor query={diffQuery} value={draft} savedContent={content}
            revision={editRevision} refreshKey={refreshKey} isNewFile={isNewFile}
            active={!offscreen} onChange={changeDraft} onSave={save}
            onTurnOffDiffView={() => {
              focusSourceOnCreate.current = true;
              onDiffViewChange(false);
            }}
            lineNumbers={lineNumbers} wordWrap={wordWrap}
            diffStyle={diffStyle} review={review}
            scrollMemoryKey={JSON.stringify(["editable-diff", cwd, editorId, path])} />
        ) : <>
        <CodeEditor
          tokenCacheScope={cwd && !isCloudWorkspace(cwd) ? "local" : undefined}
          value={draft}
          historyRevision={editRevision}
          filePath={path}
          onChange={changeDraft}
          onSave={save}
          offscreen={offscreen}
          lineNumbers={lineNumbers}
          lineWrapping={wordWrap}
          keybindings={keybindings}
          additionalExtensions={editorExtensions}
          onCreateView={createView}
          reveal={reveal}
          ariaLabel={review.commentsAvailable === false ? `Source editor for ${path}` : `Source editor for ${path}. Press Command or Control Shift M to comment.`}
          scrollMemoryKey={JSON.stringify(["editor", cwd, editorId, path])}
        />
        {editorReview.portals}
        {blameQuery && (
          <EditorGitBlame query={blameQuery} view={editorView} content={content}
            active={!offscreen} refreshKey={refreshKey} />
        )}
        </>}
      </div>
    </div>
  );
}
