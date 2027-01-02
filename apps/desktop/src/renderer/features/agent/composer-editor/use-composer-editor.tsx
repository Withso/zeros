// The TipTap composer shared by AgentChat, EmptyComposer and edit-in-place:
// the editor (created once, reading current data through refs), the @, slash
// and # suggestion bridge, the attachment side store (bytes by id), drag, drop
// and paste staging, the image lightbox, and serialize() for submit, drafts and
// the sent bubble.

import * as notes from "../next/around/chat-note-words";
import { sayInChat, showsNotes } from "../next/around/chat-notes";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRepositoryOrigin } from "../../repositories/use-repository-remote";
import { createPortal } from "react-dom";
import { captureDeferredFocus } from "@/renderer/shared/ui/deferred-focus";
import { leavesBoldKeyToTheApp, refusesBoldText } from "@/renderer/shared/lib/plain-text-editor-keys";
import { createImeEnterGuard } from "@/renderer/shared/lib/use-ime-enter-guard";
import { EditorContent, useEditor } from "@tiptap/react";
import type { Content, Editor, Range, SingleCommands } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { closeHistory } from "@tiptap/pm/history";
import { NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ChevronLeft, ChevronRight, X as XIcon } from "lucide-react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Toolbar } from "@/renderer/shared/ui/primitives/toolbar";
import { useAttachmentImageSource } from "../attachment-image-source";
import { stepPreviewIndex, type ImagePreviewItem } from "../image-preview-gallery";

import "./composer-editor.css";
import { MentionNode, AttachmentNode, SkillNode } from "./nodes";
import { LocalLinkNode, localLinkPasteSlice, textPasteSlice } from "./local-link-node";
import { useLocalLinks } from "../local-links/context";
import { ComposerKeymap } from "./keymap";
import { SlashCommandDecoration, slashCommandDecorationKey } from "./slash-command-decoration";
import {
  ComposerSuggestions,
  SuggestionStore,
  type SuggestionStatus,
  type SuggestionTrigger,
} from "./suggestion";
import { ComposerSuggestionPopup } from "./suggestion-popup";
import { ComposerEditorProvider } from "./composer-editor-context";
import { serializeComposer, serializeComposerDocument, type ComposerSerialized } from "./serialize";
import { filesToAttachments, textFileAttachment } from "./attachment-io";
import { registerAttachmentSourceOwner } from "../attachment-source-retention";
import { classifyComposerPaste, longPasteToAttachment } from "./long-paste";
import {
  copyComposerSelection,
  pasteComposerClipboard,
  type PlacedCloudAttachmentTransfer,
} from "./clipboard";
import { readCloudAttachmentFile } from "../cloud-attachment-copy";
import {
  collectAttachmentIds,
  collectSourceKeys,
  findAttachmentsBySourceKey,
  positionAfterAttachment,
} from "./attachment-keys";
import { attachmentVideoFrames } from "../attachment-video-frames";
import { attachmentNodeContent } from "./attachment-group";
import { forgetHistory, resetComposerHistory } from "./history";
import { SentContent, type SentState } from "./sent-content";
import { workspaceFileAccessKey } from "@/renderer/platform/workspace-file-scope";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import {
  WORKSPACE_PATH_DRAG_TYPE,
  droppedItems,
  hasDroppedFolder,
  pathMentionContent,
  readFolderFiles,
  readWorkspacePathDrag,
  workspaceRelativeFolder,
  type DroppedItem,
} from "./folder-drop";
import {
  executeGraphSync,
  planGraphSync,
  planSeedStage,
} from "./context-graph-staging";
import type { AttachmentValidation } from "../agent-attachments";
import {
  buildAgentMentions,
  buildPathMentions,
  collectMentions,
  filterMentions,
  type MentionItem,
} from "../mentions";
import { rememberRemoteMention, RemoteMentionFiles, restoreRemoteMentions } from "../remote-mention-files";
import { MentionFileSearch } from "../mention-files-cache";
import { buildTerminalMentions } from "../terminal-mentions";
import { terminalAttachmentName, terminalTitle } from "../../../shell/terminal/terminal-chat-attach";
import { TERMINAL_OUTPUT_SOURCE, terminalOutputText } from "../../../shell/terminal/terminal-chat-output";
import { workspacePathScore } from "@zeros/protocol/workspace-paths";
import { isRemoteDestinationValue, parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { ComposerPrSearch } from "../composer-pr-search";
import { filterSlashCommands } from "../slash-command-filter";
import { slashCommandRunsOnPick } from "@zeros/protocol/builtin-commands";
import { filterPrs, type PrPickerItem } from "../pr-picker";
import type { AvailableCommand, AvailableSubagent } from "../../../platform/bridge/agent-events";
import { loadSkillCatalog } from "../../../platform/skill-catalog";
import { useSlashCommands } from "./use-slash-commands";
import { filePillPath } from "../../../shell/workbench/file-pill-navigation";
import { validSkillSource } from "../../../platform/skill-source";
import { useBrowserPickerSelection } from "../../../state/workspace-store";
import {
  isLocalWorkspaceCreating,
  useLocalWorkspaceCreating,
  useWorkspaceProvisioning,
} from "../../../state/pending-workspaces";
import type {
  ComposerAttachment,
  ComposerAttachmentPreview,
} from "../composer-attachments";

// 40px editor + 4px wrapper gap + 36px toolbar + 24px card padding + 2px
// border = the shared 106px resting composer. Longer drafts still grow to the
// scroll cap below. Keep the entire empty area editable and clickable. A
// height dragged on the card's resize edge holds the editor at that height.
const EDITOR_MIN_HEIGHT_CLASS = "min-h-[var(--composer-editor-min-height,40px)]";
const COMPOSER_FALLBACK_MIN_HEIGHT = 44;

// The cap and its overflow must live on the same element, the .composer-pm
// contenteditable, or a long paste grows past the composer card. The cap is
// 200px unless the card's resize edge sets a taller one.
// The chat's reading text, 14px on 22px lines: taller than a 20px inline pill,
// so a line holding one never grows.
// overscroll-contain keeps the scroll from chaining into the transcript.
const EDITOR_CLASS = `composer-pm w-full ${EDITOR_MIN_HEIGHT_CLASS} max-h-[var(--composer-editor-max-height,200px)] overflow-y-auto overscroll-contain p-0 text-reading text-fg1`;

/** Editor state seed for a draft restore / edit-in-place. */
export interface ComposerInitialContent {
  json: object | null;
  attachments: ComposerAttachment[];
}

/** The person's draft while its message goes, for the box that is opened next in that chat. Without `sent`: all of it goes. */
export interface SentBox extends ComposerInitialContent {
  sent?: SentState;
}

export interface UseComposerEditorOpts {
  agentId: string | null;
  agentName: string | null;
  agentSupportsImage: boolean | undefined;
  modelId: string | null;
  /** cwd the @-file list is read from. */
  cwd: string | null;
  /** False while a retained chat is hidden, so reconstructed image pills do
   *  not acquire and pin full-resolution disk blobs. Defaults true. */
  attachmentImagesActive?: boolean;
  /** The chat this box belongs to, which says what didn't work with a file. */
  chatId?: string | null;
  /** Whether a picture opens large. As `attachmentImagesActive` when left out:
   *  a chat whose own editor is off can still show its transcript's pictures. */
  previewsActive?: boolean;
  /** Stage attachments into <cwd>/.context/ as they are added (default). Set
   *  false where cwd is not the attachments' workspace, such as the dispatcher
   *  composing on the trunk before the worktree exists; the send path stages
   *  into wherever the prompt lands. */
  stageIntoContextGraph?: boolean;
  /** Create drafts must recover independently of a native source or workspace. */
  portableAttachmentSources?: boolean;
  /** The files go to another computer whose workspace isn't there yet. */
  forComputer?: boolean;
  /** No workspace exists yet in cloud Create; never discover Local skills there. */
  discoverSkills?: boolean;
  /** What the chat's place doesn't take so far. "/", or "@" and "#", then stay letters. Without files a long paste stays text,
   *  and a pasted or dropped file goes to `files` instead of into the message. */
  without?: { commands?: true; mentions?: true; files?: () => void };
  /** Which of the "/" list the chat's place can do. */
  offersCommand?: (command: AvailableCommand) => boolean;
  /** The person took these out of the box, and it holds them nowhere else. */
  onAttachmentsRemoved?: (attachments: ComposerAttachment[]) => void;
  /** A pre-workspace surface can preview sources without opening a file tab. */
  onOpenAttachment?: (attachment: ComposerAttachment) => void;
  /** False before a workspace exists; source references remain removable. */
  sourceFilesOpen?: boolean;
  /** Workspace menus sit above the composer; Create follows the caret. */
  suggestionPlacement?: "composer" | "caret";
  /** Repo origin for the #-PR picker (null disables it). */
  originUrl: string | null;
  originRepoRoot?: string | null;
  /** Session-discovered slash commands (merged under the curated floor). */
  availableCommands: AvailableCommand[];
  /** The session's subagents; Claude's appear under @. */
  availableSubagents?: readonly AvailableSubagent[];
  placeholder: string;
  /** Plain Enter / ⌘Enter. */
  onSubmit: () => void;
  /** Enter while ⌘Enter sends and no picker is open, tried before a line is
   *  added — e.g. "open the selected queued row". */
  onOpenRow?: () => boolean;
  /** Escape when no picker is open; return false to fall through to the editor
   *  default. */
  onEscape?: () => void | boolean;
  /** ⌘/Ctrl+Enter, tried before onSubmit — e.g. "send queued row now".
   *  Return false to fall through to the normal submit. */
  onModEnter?: () => boolean;
  /** ⌥/Alt+Enter while no picker is open. Return false to do nothing. */
  onAltEnter?: () => boolean;
  /** ArrowUp/ArrowDown/Backspace hooks for the queued-messages card's
   *  virtual selection. Return true to consume the key, false for the
   *  editor default (caret movement / character deletion). */
  onArrowUp?: () => boolean;
  onArrowDown?: () => boolean;
  onDeleteKey?: () => boolean;
  /** ⌥↑/⌥↓ and ⌘C for the selected queued row; false = editor default. */
  onMoveUp?: () => boolean;
  onMoveDown?: () => boolean;
  onCopy?: () => boolean;
  /** Shift+Tab while no picker is open; return false to keep the browser's
   *  backward focus move. */
  onShiftTab?: () => boolean;
  /** Inline-action slash commands (returns true if it ran the action). */
  onSlashCommand?: (name: string) => boolean;
  /** Request live commands when the picker first opens, without sending text. */
  onSlashOpen?: () => void;
  /** Terminal slash commands (returns true if it opened the terminal flow). */
  onTerminalCommand?: (name: string) => boolean;
  /** A person entered text or added files. Restoring or clearing a document never calls this. */
  onUserInsert?: () => void;
  /** Fired on every doc change (surfaces use it to mirror live drafts). */
  onChange?: () => void;
  /** Initial content (draft / edit-in-place). Applied once at mount. */
  initialContent?: ComposerInitialContent | null;
}

export interface ComposerEditorApi {
  editor: Editor | null;
  isEmpty: boolean;
  /** Snapshot the editor for submit / draft. Null before the editor mounts. */
  serialize: () => ComposerSerialized | null;
  /** The same snapshot for a document held outside the editor (a parked turn),
   *  using this editor's schema. Null before mount or for an unreadable document. */
  serializeContent: (content: ComposerInitialContent) => ComposerSerialized | null;
  /** Stage files (paste/drop/pick) as inline attachment pills at the caret.
   *  Background deliveries append with atEnd and focus: false, preserving the
   *  current selection. Multiple files form one attachment group. */
  insertFiles: (
    files: FileList | File[] | null | undefined,
    options?: { focus?: boolean; atEnd?: boolean; groupName?: string },
  ) => Promise<void>;
  /** True while requested video frames are still being read; a send waits for
   *  them so they go with the video. */
  hasPendingAttachmentReads: () => boolean;
  /** Resolves once every requested extraction still in the document has its
   *  frames and timeline beside it, or turned out to have none. */
  waitForAttachmentReads: () => Promise<void>;
  /** Stage a synthesized text attachment (a chat transcript) under a caller-owned
   *  key, replacing any chip already under it, so switching concise to full swaps
   *  the chip. */
  insertTextAttachment: (input: {
    sourceKey: string;
    name: string;
    text: string;
    /** Shown on the pill instead of the file name. */
    label?: string;
    /** Turns the chip's tooltip into the same hover preview its source pill
     *  has. Frozen at staging time — the chip is a file, not a live view. */
    preview?: ComposerAttachmentPreview;
    /** Kept on the pill's node; see AttachmentNode's `reference`. */
    reference?: unknown;
    /** Words behind the chip, in the same step; the caret goes after them. */
    after?: string;
    /** The validation verdict, or null when unmounted. Returned because an invalid
     *  attachment is excluded at send, and a caller that ignores it ships a chip for
     *  a file the agent never receives. */
  }, options?: { focus?: boolean; atEnd?: boolean;
    /** At the end, and takes the place of all words and of the last file with such a sourceKey. */
    insteadOf?: (sourceKey: string) => boolean }) => AttachmentValidation | null;
  /** Remove whatever is staged under `sourceKey`. No-op when absent. */
  removeAttachmentBySourceKey: (sourceKey: string) => void;
  /** The sourceKeys in the document, recomputed on every change, so transcript
   *  pills derive their state from the composer instead of a second copy. */
  stagedSourceKeys: readonly string[];
  /** Reset to an empty document and drop staged attachment bytes. */
  clear: () => void;
  /** Call as a message is taken from the box. What stands there is followed until `takeOutSent`. `from`: it was taken from
   *  the box before this one, which this one was opened with. */
  followSent: (from?: SentBox) => void;
  /** What is followed, for the box that is opened next. The draft, also while the box shows something aside of it. */
  sentBox: () => SentBox | undefined;
  /** Call once its send has ended. A message that stayed in the box isn't followed any more; one that is out still leaves it. */
  unfollowSent: () => void;
  /** Its message is out: exactly that leaves the box, and what came since stays. `left`: what stays, or null. While the box
   *  shows something aside of the draft, it goes once the draft is back. */
  takeOutSent: () => { left: ComposerSerialized | null } | undefined;
  /** Replace the document from a draft/edit seed. `aside`: with something that isn't the person's draft, which comes back after it. */
  setContent: (content: ComposerInitialContent, options?: { aside?: boolean }) => void;
  /** The same with the caret at the end, and no menu opening at the last word. */
  showContent: (content: ComposerInitialContent) => void;
  /** Replace the document with plain text (no pills). */
  setText: (text: string) => void;
  /** Append plain text at the end (⌥-click element context, etc.); focuses
   *  the composer unless `focus` is false. */
  appendText: (text: string, options?: { focus?: boolean }) => void;
  focus: () => void;
  /** Render where the textarea was. */
  editorContent: ReactNode;
  /** Render inside the composer card (position:relative). */
  suggestionPopup: ReactNode;
  /** Full-screen image lightbox portal (render once per surface). */
  imagePreviewOverlay: ReactNode;
  /** Open the lightbox for a data: URL (sent-bubble image clicks reuse it). */
  openPreview: (dataUri: string) => void;
  /** Open the lightbox on one of a sent message's images; ← → step through
   *  the rest. */
  openPreviewGallery: (items: readonly ImagePreviewItem[], index: number) => void;
  dragActive: boolean;
  dragHandlers: {
    onDragEnter: (e: React.DragEvent) => void;
    onDragOver: (e: React.DragEvent) => void;
    onDragLeave: (e: React.DragEvent) => void;
    onDrop: (e: React.DragEvent) => void;
  };
}

/** Delete the attachment node carrying sourceKey; true when one was removed.
 *  The bytes stay in the side store on purpose: ⌘Z restores the node through
 *  the history plugin but not a Map eviction, so a restored chip would resolve
 *  to nothing and silently drop the file at send. clear() and setContent()
 *  reap orphans. Exported for the undo round-trip test. */
export function removeBySourceKey(ed: Editor, sourceKey: string): boolean {
  const hits = findAttachmentsBySourceKey(ed.state.doc, sourceKey);
  if (hits.length === 0) return false;
  const tr = ed.state.tr;
  // Already sorted highest-position-first — see findAttachmentsBySourceKey.
  for (const hit of hits) tr.delete(hit.from, hit.to);
  ed.view.dispatch(tr);
  return true;
}

/** Puts what comes from outside the editor behind the selected words, or at the end. It never replaces words, and without
 *  `focus` the same ones stay selected. */
function insertBehind(tr: Transaction, commands: SingleCommands, content: Content, { atEnd, focus }: { atEnd?: boolean; focus?: boolean }): boolean {
  const { selection } = tr, at = (atEnd ? TextSelection.atEnd(tr.doc) : TextSelection.near(selection.$to, -1)).to;
  const inserted = commands.insertContentAt(at, content, { updateSelection: focus !== false });
  // A selection that ends there would grow over it, and the next letter replace it.
  if (focus === false && !selection.empty && !(selection instanceof NodeSelection))
    tr.setSelection(TextSelection.between(tr.doc.resolve(Math.min(selection.anchor, at)), tr.doc.resolve(Math.min(selection.head, at))));
  return inserted;
}

function pastedPathIntact(doc: ProseMirrorNode, range: { from: number; to: number; text: string }): boolean {
  return range.from >= 0 && range.to <= doc.content.size && range.from <= range.to &&
    doc.textBetween(range.from, range.to, "\n") === range.text;
}

/** Swap a cross-workspace paste's path text for its copied chips, as its own
 *  undo step. False once the user has edited that text. The side store must
 *  already hold the bytes. */
export function replacePastedPathWithAttachments(
  ed: Editor,
  range: { from: number; to: number; text: string; groupName?: string },
  attachments: readonly ComposerAttachment[],
): boolean {
  if (attachments.length === 0 || !pastedPathIntact(ed.state.doc, range)) return false;
  const { schema } = ed.state;
  const nodes = attachmentNodeContent(attachments, range.groupName)
    .filter(node => node.type === "attachment")
    .map(node => schema.nodeFromJSON(node));
  ed.view.dispatch(closeHistory(ed.state.tr.replaceWith(range.from, range.to, nodes)));
  ed.view.dispatch(closeHistory(ed.state.tr));
  return true;
}

/** Insert attachments just after besideId's node (a video's key frames), as
 *  their own undo step, so ⌘Z removes them and keeps the video. The caret maps
 *  through the insert. False once that node is gone. The side store must
 *  already hold the bytes. */
export function insertAttachmentsAfter(
  ed: Editor,
  besideId: string,
  attachments: readonly ComposerAttachment[],
  groupName?: string,
): boolean {
  if (attachments.length === 0) return false;
  const place = positionAfterAttachment(ed.state.doc, besideId);
  if (!place) return false;
  const { schema } = ed.state;
  const nodes = place.spaced ? [] : [schema.text(" ")];
  if (groupName) {
    nodes.push(...attachmentNodeContent(attachments, groupName).map(node => schema.nodeFromJSON(node)));
  } else for (const a of attachments) {
    nodes.push(
      schema.nodes.attachment!.create({
        attachmentId: a.id,
        name: a.name,
        mimeType: a.mimeType,
        kind: a.kind,
      }),
      schema.text(" "),
    );
  }
  ed.view.dispatch(closeHistory(ed.state.tr.insert(place.at, nodes)));
  ed.view.dispatch(closeHistory(ed.state.tr));
  return true;
}

/** Without a chat to act on, a composer offers only what the agent itself runs. */
const agentRunsCommand = (command: AvailableCommand) => !command.runsIn;

const attachmentOptions = ({ agentName, agentSupportsImage, modelId, portableAttachmentSources, cwd, forComputer }: UseComposerEditorOpts) =>
  ({ agentName, agentSupportsImage, modelId, portableSources: portableAttachmentSources, computer: forComputer || !!cwd && !!parseRemoteWorkspaceKey(cwd) });

function looksLikeFileDrag(e: DragEvent | React.DragEvent): boolean {
  const dt =
    (e as DragEvent).dataTransfer ?? (e as React.DragEvent).dataTransfer;
  if (!dt) return false;
  if (dt.types.length === 0) return false;
  return (
    dt.types.includes("Files") ||
    dt.types.includes(WORKSPACE_PATH_DRAG_TYPE) ||
    dt.types.includes("application/x-moz-file") ||
    dt.types.includes("text/uri-list")
  );
}

export function useComposerEditor(
  opts: UseComposerEditorOpts,
): ComposerEditorApi {
  const localLinks = useLocalLinks();
  const localLinksRef = useRef(localLinks);
  localLinksRef.current = localLinks;
  // Read through optsRef at call time, so the once-built editor validates against
  // the current agent and model.
  const { agentId, cwd, originUrl, availableCommands, placeholder } = opts;
  const attachmentImagesActive = opts.attachmentImagesActive !== false;
  const previewsActive = opts.previewsActive ?? attachmentImagesActive;

  const optsRef = useRef(opts);
  optsRef.current = opts;

  const storeRef = useRef<SuggestionStore | null>(null);
  if (!storeRef.current) storeRef.current = new SuggestionStore();
  const store = storeRef.current;

  const attachmentMapRef = useRef<Map<string, ComposerAttachment>>(new Map());
  const videoReadsRef = useRef(
    new Map<string, { read: Promise<void>; controller: AbortController }>(),
  );
  const cloudCopiesRef = useRef(new Map<Promise<void>, AbortController>());
  useEffect(() => registerAttachmentSourceOwner(() => [...attachmentMapRef.current.values()]), []);
  // Seed staged attachment bytes from the initial content ONCE (draft/edit).
  const seededRef = useRef(false);
  if (!seededRef.current) {
    seededRef.current = true;
    for (const a of opts.initialContent?.attachments ?? []) {
      attachmentMapRef.current.set(a.id, a);
    }
  }

  // State, not derived, so the transcript pill row re-renders when a chip is
  // removed with ×.
  const [stagedSourceKeys, setStagedSourceKeys] = useState<string[]>([]);
  const syncSourceKeys = useCallback((ed: Editor) => {
    const next = collectSourceKeys(ed.state.doc);
    setStagedSourceKeys((prev) =>
      prev.length === next.length && prev.every((k, i) => k === next[i])
        ? prev
        : next,
    );
  }, []);

  // Diff the document's attachment ids on every user edit: a new id stages its
  // file into .context/ at once, so paste, drop, pick, pills, undo and redo all
  // agree. Stage-only: the graph is append-only, so removing a chip never deletes
  // its record (context-graph-staging.ts). Programmatic swaps (send, draft and
  // edit seeds) resync the set without diffing.
  const graphIdsRef = useRef<ReadonlySet<string>>(new Set());
  const graphSyncSuppressedRef = useRef(false);
  const resyncGraphIds = useCallback((ed: Editor) => {
    graphIdsRef.current = new Set(collectAttachmentIds(ed.state.doc));
  }, []);
  // Idempotently stage every byte-carrying attachment in the document, on whole
  // mounts and swaps and when a provisioning worktree lands. Stage-only; see
  // planSeedStage.
  const stageDocIntoGraph = useCallback((ed: Editor) => {
    if (optsRef.current.stageIntoContextGraph === false) return;
    const cwd = optsRef.current.cwd;
    if (!cwd) return;
    const present = collectAttachmentIds(ed.state.doc);
    if (present.length === 0) return;
    executeGraphSync(
      cwd,
      planSeedStage(present, (id) => attachmentMapRef.current.get(id)),
    );
  }, []);
  const syncContextGraph = useCallback((ed: Editor) => {
    const present = collectAttachmentIds(ed.state.doc);
    if (!graphSyncSuppressedRef.current && optsRef.current.onAttachmentsRemoved) {
      const fileOf = (id: string) => attachmentMapRef.current.get(id), recordOf = (a?: ComposerAttachment) => a?.contextAttachmentId ?? a?.id;
      const left = new Set(present.map(id => recordOf(fileOf(id))));
      const removed = [...graphIdsRef.current].map(fileOf).filter(a => a !== undefined && !left.has(recordOf(a)));
      if (removed.length) optsRef.current.onAttachmentsRemoved(removed as ComposerAttachment[]);
    }
    if (
      graphSyncSuppressedRef.current ||
      optsRef.current.stageIntoContextGraph === false
    ) {
      graphIdsRef.current = new Set(present);
      return;
    }
    const plan = planGraphSync(graphIdsRef.current, present, (id) =>
      attachmentMapRef.current.get(id),
    );
    graphIdsRef.current = plan.nextIds;
    const cwd = optsRef.current.cwd;
    if (!cwd) return;
    executeGraphSync(cwd, plan);
  }, []);

  // Called through a ref to break the getPrItems → ensurePrsLoaded → refresh
  // declaration cycle.
  const refreshRef = useRef<() => void>(() => {});
  // A new workspace's composer is live before `git worktree add` makes its
  // folder; reads wait for the create to settle instead of failing.
  const remoteFiles = useMemo(() => new RemoteMentionFiles(() => refreshRef.current(), () => store.dismiss()), [store]);
  const filesSearch = useMemo(
    () =>
      new MentionFileSearch(
        () => refreshRef.current(),
        (dir) => !isLocalWorkspaceCreating(dir),
      ),
    [],
  );
  const creatingWorkspace = useLocalWorkspaceCreating(cwd ?? null);
  useEffect(() => {
    if (!creatingWorkspace) filesSearch.resume();
  }, [creatingWorkspace, filesSearch]);
  const prsSearch = useMemo(
    () => new ComposerPrSearch(() => refreshRef.current()),
    [],
  );
  const filesQueryRef = useRef("");
  const browserSelection = useBrowserPickerSelection();
  const browserSelectionRef = useRef(browserSelection);
  browserSelectionRef.current = browserSelection;

  const { slashCommands, skillSources } = useSlashCommands({
    cwd, agentId, availableCommands, active: attachmentImagesActive, discoverSkills: opts.discoverSkills !== false,
    offers: opts.offersCommand ?? (opts.onSlashCommand ? undefined : agentRunsCommand),
  });
  const skillSourcesRef = useRef(skillSources);
  skillSourcesRef.current = skillSources;
  const slashCommandsRef = useRef(slashCommands);
  slashCommandsRef.current = slashCommands;
  useLayoutEffect(() => { store.dismiss(); }, [store, cwd, agentId, attachmentImagesActive]);

  // Re-push into an open "/" menu when the slash list changes, after the render
  // that updates slashCommandsRef so getSlashItems reads the fresh list.
  useEffect(() => {
    refreshRef.current();
    const editor = editorRef.current;
    if (attachmentImagesActive && editor && !editor.isDestroyed)
      editor.view.dispatch(editor.state.tr.setMeta(slashCommandDecorationKey, true));
  }, [slashCommands, attachmentImagesActive]);

  const { remoteUrl, pending } = useRepositoryOrigin(opts.originRepoRoot, originUrl, attachmentImagesActive);
  // Keep # open through a cold catalog read, without querying the unresolved alias.
  const prUrl = pending ? null : remoteUrl;
  const originUrlRef = useRef(prUrl);
  originUrlRef.current = prUrl;

  // Pointer/focus intent warms the shared filesystem index once; it never
  // subscribes or forces a new tree walk. An open @ menu revalidates. Typing
  // filters known paths immediately and asks the warm engine index for the
  // full rank.
  const loadWorkspaceFiles = useCallback(() => {
    if (optsRef.current.attachmentImagesActive === false || optsRef.current.without?.mentions) return;
    if (isRemoteDestinationValue(optsRef.current.cwd)) return;
    const state = store.getSnapshot();
    if (state.open && state.trigger === "@")
      filesSearch.refresh(optsRef.current.cwd, state.query);
    else filesSearch.prefetch(optsRef.current.cwd);
  }, [filesSearch, store]);

  useLayoutEffect(() => {
    filesSearch.clear();
    refreshRef.current();
    return () => { filesSearch.clear(); remoteFiles.clear(); };
  }, [cwd, opts.attachmentImagesActive, filesSearch, remoteFiles]);

  useEffect(
    () =>
      store.subscribe(() => {
        const state = store.getSnapshot();
        if (!state.open || state.trigger !== "@") { filesSearch.clear(); remoteFiles.clear(); }
      }),
    [filesSearch, remoteFiles, store],
  );

  useLayoutEffect(() => {
    prsSearch.clear();
    refreshRef.current();
    return () => prsSearch.clear();
  }, [cwd, prUrl, opts.attachmentImagesActive, prsSearch]);

  useEffect(() => store.subscribe(() => {
    const state = store.getSnapshot();
    if (!state.open || state.trigger !== "#") prsSearch.clear();
  }), [prsSearch, store]);

  const getMentionItems = useCallback(
    (query: string): MentionItem[] => {
      const dir = optsRef.current.cwd;
      if (optsRef.current.attachmentImagesActive === false) return [];
      filesQueryRef.current = query;
      if (dir && isRemoteDestinationValue(dir)) return remoteFiles.items(dir, query, store.getSnapshot());
      filesSearch.search(dir, query);
      const trailingSpace = /\s$/.test(query);
      const sel = trailingSpace ? [] : filterMentions(
        collectMentions(browserSelectionRef.current),
        query,
      );
      const entries = dir ? (filesSearch.snapshot(dir, query).data ?? []) : [];
      const untrimmed = query.toLowerCase().replace(/^\.\//, "");
      const matching = trailingSpace
        ? entries.filter(entry => workspacePathScore(untrimmed, entry) !== null)
        : entries;
      const paths = buildPathMentions(matching, query, 8);
      const agents = optsRef.current.agentId === "claude" && !trailingSpace
        ? buildAgentMentions(optsRef.current.availableSubagents ?? [], query) : [];
      const terminals = buildTerminalMentions(dir, query);
      return [...sel, ...agents, ...terminals, ...paths].slice(0, 10);
    },
    [filesSearch, remoteFiles, store],
  );

  const getSlashItems = useCallback(
    (query: string): AvailableCommand[] =>
      filterSlashCommands(slashCommandsRef.current, query),
    [],
  );

  const getPrItems = useCallback(
    (query: string): PrPickerItem[] => {
      if (optsRef.current.attachmentImagesActive === false) return [];
      const dir = optsRef.current.cwd, url = originUrlRef.current;
      prsSearch.search(dir, url);
      return filterPrs(prsSearch.snapshot(dir, url)?.data ?? [], query);
    },
    [prsSearch],
  );

  const getPrStatus = useCallback((): SuggestionStatus => {
    if (!originUrlRef.current && optsRef.current.originUrl) return "loading";
    const snapshot = prsSearch.snapshot(optsRef.current.cwd, originUrlRef.current);
    if (!snapshot || snapshot.data !== undefined) return "ready";
    return snapshot.error ? "error" : "loading";
  }, [prsSearch]);

  const prEnabled = useCallback(() => !!optsRef.current.originUrl, []);

  const getFilesStatus = useCallback((): SuggestionStatus => {
    const dir = optsRef.current.cwd;
    if (!dir) return "ready";
    if (isRemoteDestinationValue(dir)) return remoteFiles.status;
    const snapshot = filesSearch.snapshot(dir, filesQueryRef.current);
    if (snapshot.data !== undefined) return "ready";
    return snapshot.error ? "error" : "loading";
  }, [filesSearch, remoteFiles]);
  const getStatus = useCallback(
    (trigger: SuggestionTrigger): SuggestionStatus =>
      trigger === "@"
        ? getFilesStatus()
        : trigger === "#"
          ? getPrStatus()
          : "ready",
    [getFilesStatus, getPrStatus],
  );

  // Recompute the open picker after an async load lands. Search subscriptions
  // latch their key until close, so a failed load cannot become a retry loop.
  const refreshActiveSuggestion = useCallback(() => {
    const s = store.getSnapshot();
    if (!s.open) return;
    if (s.trigger === "@") {
      // TipTap asks for new items before publishing its new query to the
      // popup. A synchronous cache notification must not restart the old query.
      if (s.query !== filesQueryRef.current) return;
      store.setData({
        items: getMentionItems(s.query),
        status: getFilesStatus(),
      });
    } else if (s.trigger === "#") {
      store.setData({
        items: getPrItems(s.query),
        status: getPrStatus(),
      });
    } else if (s.trigger === "/") {
      store.setData({ items: getSlashItems(s.query), status: "ready" });
    }
  }, [store, getMentionItems, getSlashItems, getFilesStatus, getPrItems, getPrStatus]);
  refreshRef.current = refreshActiveSuggestion;

  // Defined below; a picked terminal stages its output through it.
  const insertTextAttachmentRef = useRef<ComposerEditorApi["insertTextAttachment"]>(() => null);
  const onPickMention = useCallback(
    (editor: Editor, range: Range, item: MentionItem) => {
      if (item.kind === "agent") {
        editor.chain().insertContentAt(range, [{ type: "text", text: `${item.token} ` }]).scrollIntoView().run();
        editor.view.focus();
        return;
      }
      if (item.kind === "terminal" || item.kind === "terminal-command") {
        // Read when picked, so the pill holds what the terminal shows now.
        const text = item.kind === "terminal" ? terminalOutputText(item.query) : item.expansion;
        editor.chain().deleteRange(range).run();
        if (!text) {
          sayInChat(optsRef.current.chatId, notes.NO_OUTPUT, () => toast.info("No output to attach yet."));
          editor.view.focus();
          return;
        }
        insertTextAttachmentRef.current({
          sourceKey: `${TERMINAL_OUTPUT_SOURCE}${crypto.randomUUID()}`,
          name: terminalAttachmentName(terminalTitle(item.query)),
          text,
          label: item.label,
        });
        return;
      }
      const folder = optsRef.current.cwd;
      if (folder && isRemoteDestinationValue(folder)) {
        rememberRemoteMention(folder, item);
        editor.view.dispatch(closeHistory(editor.state.tr));
      }
      editor
        .chain()
        .insertContentAt(range, [
          {
            type: "mention",
            attrs: {
              token: item.token,
              label: item.label,
              path: item.kind === "selection" ? "" : item.query,
              kind: item.kind,
            },
          },
          { type: "text", text: " " },
        ])
        .scrollIntoView()
        .run();
      editor.view.focus();
    },
    [],
  );

  const onPickSlash = useCallback(
    (editor: Editor, range: Range, item: AvailableCommand) => {
      if (item.kind === "skill") {
        const skill = skillSourcesRef.current.find(skill => skill.id === item.name || skill.name === item.name);
        const path = skill ? filePillPath(optsRef.current.cwd, skill.path) : null;
        const source = skill && !path ? { agentId: optsRef.current.agentId, path: skill.path, name: skill.name } : null;
        editor.chain().insertContentAt(range, [{ type: "skill", attrs: {
          name: item.name, label: skill?.name || item.name, path: path || "",
          source: validSkillSource(source) ? source : null,
          provider: optsRef.current.agentId,
        } }, { type: "text", text: " " }]).scrollIntoView().run();
        editor.view.focus();
        return;
      }
      // Inline action / terminal command → run it, insert nothing. /clear,
      // /compact and /restart insert instead, unless the user typed the whole name.
      const typed = editor.state.doc.textBetween(range.from + 1, range.to);
      if (
        (slashCommandRunsOnPick(item.name) || typed === item.name) &&
        (optsRef.current.onSlashCommand?.(item.name) ||
          optsRef.current.onTerminalCommand?.(item.name))
      ) {
        // The action may have opened another editor or menu. It owns focus.
        editor.chain().deleteRange(range).run();
        return;
      }
      editor
        .chain()
        .insertContentAt(range, [{ type: "text", text: `/${item.name} ` }])
        .scrollIntoView()
        .run();
      editor.view.focus();
    },
    [],
  );

  const onPickPr = useCallback(
    (editor: Editor, range: Range, item: PrPickerItem) => {
      editor
        .chain()
        .insertContentAt(range, [{ type: "text", text: `#${item.number} ` }])
        .scrollIntoView()
        .run();
      editor.view.focus();
    },
    [],
  );

  // Enter while a picker is open accepts the item.
  const handleSubmit = useCallback(() => {
    if (store.isOpen) return;
    optsRef.current.onSubmit();
  }, [store]);
  const handleOpenRow = useCallback(
    () => !store.isOpen && (optsRef.current.onOpenRow?.() ?? false),
    [store],
  );
  const handleEscape = useCallback(() => optsRef.current.onEscape?.(), []);
  const handleModEnter = useCallback(() => {
    if (store.isOpen) return false;
    return optsRef.current.onModEnter?.() ?? false;
  }, [store]);
  const handleAltEnter = useCallback(() => {
    if (store.isOpen) return false;
    return optsRef.current.onAltEnter?.() ?? false;
  }, [store]);
  const handleArrowUp = useCallback(
    () => optsRef.current.onArrowUp?.() ?? false,
    [],
  );
  const handleArrowDown = useCallback(
    () => optsRef.current.onArrowDown?.() ?? false,
    [],
  );
  const handleDeleteKey = useCallback(
    () => optsRef.current.onDeleteKey?.() ?? false,
    [],
  );
  const handleMoveUp = useCallback(
    () => !store.isOpen && (optsRef.current.onMoveUp?.() ?? false),
    [store],
  );
  const handleMoveDown = useCallback(
    () => !store.isOpen && (optsRef.current.onMoveDown?.() ?? false),
    [store],
  );
  const handleCopy = useCallback(
    () => optsRef.current.onCopy?.() ?? false,
    [],
  );

  const handleShiftTab = useCallback(() => {
    if (store.isOpen) return false;
    return optsRef.current.onShiftTab?.() ?? false;
  }, [store]);

  const [isEmpty, setIsEmpty] = useState(true);

  const extensions = useMemo(
    () => [
      Document,
      Paragraph,
      Text,
      MentionNode,
      AttachmentNode,
      SkillNode,
      LocalLinkNode,
      SlashCommandDecoration.configure({ commands: () => optsRef.current.without?.commands ? [] : slashCommandsRef.current }),
      ComposerKeymap.configure({
        onSubmit: handleSubmit,
        onOpenRow: handleOpenRow,
        onEscape: handleEscape,
        onModEnter: handleModEnter,
        onAltEnter: handleAltEnter,
        onArrowUp: handleArrowUp,
        onArrowDown: handleArrowDown,
        onDeleteKey: handleDeleteKey,
        onMoveUp: handleMoveUp,
        onMoveDown: handleMoveDown,
        onCopy: handleCopy,
        onShiftTab: handleShiftTab,
      }),
      ComposerSuggestions.configure({
        store,
        getMentionItems,
        getSlashItems,
        getPrItems,
        getStatus,
        mentionsEnabled: () => !optsRef.current.without?.mentions,
        commandsEnabled: () => !optsRef.current.without?.commands &&
          (!optsRef.current.offersCommand || slashCommandsRef.current.length > 0),
        onMentionOpen: () => {
          if (optsRef.current.attachmentImagesActive !== false && !isRemoteDestinationValue(optsRef.current.cwd))
            filesSearch.refresh(optsRef.current.cwd, filesQueryRef.current);
        },
        onSlashOpen: () => {
          const options = optsRef.current;
          if (options.attachmentImagesActive === false) return;
          options.onSlashOpen?.();
          if (options.discoverSkills !== false)
            void loadSkillCatalog(options.cwd, options.agentId).catch(() => {});
        },
        prEnabled,
        onPickMention,
        onPickSlash,
        onPickPr,
      }),
      // The editor is intentionally created once. Resolve the current copy
      // through optsRef so the same Placeholder plugin can switch from the
      // new-chat hint to "Send follow up" after the first prompt.
      Placeholder.configure({
        placeholder: () => optsRef.current.placeholder,
      }),
      UndoRedo,
    ],
    // Built once — all dynamic data flows through refs above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const insertDroppedItemsRef = useRef<(items: DroppedItem[]) => Promise<void>>(async () => {});
  const insertFilesRef = useRef<
    (files: FileList | File[] | null | undefined, options?: { pasted?: boolean }) => Promise<void>
  >(async () => {});
  const insertPastedTextRef = useRef<(text: string) => void>(() => {});
  const copyCloudAttachmentsRef = useRef<(placed: PlacedCloudAttachmentTransfer[]) => void>(() => {});
  const imeRef = useRef<ReturnType<typeof createImeEnterGuard> | null>(null);
  const ime = imeRef.current ??= createImeEnterGuard();

  const initialDoc = useMemo(() => restoreRemoteMentions(cwd, opts.initialContent?.json), [cwd, opts.initialContent?.json]);
  const editor = useEditor({
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    autofocus: false,
    extensions,
    content: initialDoc,
    editorProps: {
      // A multi-line textbox that offers the @ / # / slash suggestion lists;
      // the suggestion popup wires aria-controls/aria-activedescendant.
      attributes: { class: EDITOR_CLASS, "aria-label": "Message", role: "textbox", "aria-multiline": "true", "aria-autocomplete": "list" },
      handleDOMEvents: {
        compositionstart: () => { ime.onCompositionStart(); return false; },
        compositionend: () => { ime.onCompositionEnd(); return false; },
        keydown: (_view, event) => ime.shouldIgnoreKeyDown(event) || leavesBoldKeyToTheApp(event),
        beforeinput: (_view, event) => refusesBoldText(event),
        keyup: (_view, event) => { ime.onKeyUp(event); return false; },
        copy: (view, event) => copyComposerSelection(view, event, optsRef.current.cwd, id => attachmentMapRef.current.get(id)),
        cut: (view, event) => copyComposerSelection(view, event, optsRef.current.cwd, id => attachmentMapRef.current.get(id)),
      },
      handlePaste: (view, event) => {
        const { files: refuseFiles, mentions: lettersOnly } = optsRef.current.without ?? {};
        if (refuseFiles && event.clipboardData?.types.includes("Files")) {
          event.preventDefault();
          refuseFiles();
          return true;
        }
        // Our paste handler can consume the event before the browser emits input.
        if (event.isTrusted && event.clipboardData?.getData("text/plain")) optsRef.current.onUserInsert?.();
        if (!refuseFiles && pasteComposerClipboard(view, event, optsRef.current.cwd, attachmentMapRef.current,
          placed => copyCloudAttachmentsRef.current(placed))) return true;
        const pasted = droppedItems(event.clipboardData);
        if (hasDroppedFolder(pasted)) {
          event.preventDefault();
          void insertDroppedItemsRef.current(pasted);
          return true;
        }
        const payload = refuseFiles ? null : classifyComposerPaste(event.clipboardData);
        if (!payload) {
          // A paste is its own undo step: never merged with the typing just
          // before it, nor with the typing that follows.
          view.dispatch(closeHistory(view.state.tr));
          queueMicrotask(() => { if (!view.isDestroyed) view.dispatch(closeHistory(view.state.tr)); });
          const links = localLinksRef.current;
          const text = event.clipboardData?.getData("text/plain");
          // Letter by letter, without what the clipboard says about how they look.
          const slice = text && (lettersOnly || isRemoteDestinationValue(optsRef.current.cwd)) ? textPasteSlice(text, view.state.schema)
            : text ? localLinkPasteSlice(text, view.state.schema, links.enabled || links.cloud || links.computers ? links.scheme : undefined, true, links) : null;
          if (!slice) return false;
          event.preventDefault();
          view.dispatch(view.state.tr.replaceSelection(slice).setMeta("uiEvent", "paste").scrollIntoView());
          return true;
        }
        event.preventDefault();
        if (payload.kind === "files") {
          void insertFilesRef.current(payload.files, { pasted: true });
        } else {
          insertPastedTextRef.current(payload.text);
        }
        return true;
      },
      handleDrop: (_view, event) => {
        const transfer = (event as DragEvent).dataTransfer;
        // Block ProseMirror's default file and text handling; the card-level
        // onDrop (which bubbles) performs the insert.
        return !!(transfer?.files.length || transfer?.types.includes(WORKSPACE_PATH_DRAG_TYPE));
      },
    },
    onCreate: ({ editor: e }) => {
      setIsEmpty(e.isEmpty);
      // A seeded draft can already carry keyed attachments.
      syncSourceKeys(e);
      // Record the seed's ids so the diff cannot read them as user adds, then sweep
      // it into the graph. Edit-in-place seeds use prefixed ids that planSeedStage
      // skips, so a sent message's record is never duplicated.
      resyncGraphIds(e);
      stageDocIntoGraph(e);
    },
    // Focus warms the @ index (at most once a minute, never a forced walk);
    // file changes reach an open @ menu through the refresh bus.
    onFocus: () => loadWorkspaceFiles(),
    onUpdate: ({ editor: e }) => {
      setIsEmpty(e.isEmpty);
      for (const [id, work] of videoReadsRef.current) {
        if (!positionAfterAttachment(e.state.doc, id)) {
          work.controller.abort();
          videoReadsRef.current.delete(id);
        }
      }
      // Covers the path no imperative method sees: the user deleting a chip
      // with its × or with Backspace. Without this the transcript pill would
      // stay lit after its chip was gone.
      syncSourceKeys(e);
      // …and the same event drives the context-graph: every user edit that
      // adds an attachment node stages its file (append-only — removals
      // deliberately leave the graph record in place).
      syncContextGraph(e);
      optsRef.current.onChange?.();
    },
  });

  const editorRef = useRef<Editor | null>(null);
  editorRef.current = editor;

  const refreshPlaceholderDecoration = useCallback(() => {
    const current = editorRef.current;
    if (!current || current.isDestroyed) return;
    // Placeholder is a ProseMirror decoration. Reading optsRef makes its text
    // dynamic, but the view still needs one transaction to recompute the
    // decoration when only React state changed. An empty transaction preserves
    // the document, selection, history, and staged attachments.
    current.view.dispatch(current.state.tr);
  }, []);
  useLayoutEffect(() => {
    refreshPlaceholderDecoration();
  }, [placeholder, refreshPlaceholderDecoration]);

  // While a dispatcher worktree is provisioning, staged attachments wait in an
  // exact-cwd queue (writing into the reserved path would fail git worktree add);
  // this sweep is a second recovery layer once it lands.
  const provisioning = useWorkspaceProvisioning(cwd ?? null);
  useEffect(() => {
    if (provisioning) return;
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) return;
    stageDocIntoGraph(ed);
  }, [provisioning, cwd, opts.stageIntoContextGraph, stageDocIntoGraph]);

  // Attach as frames reads key frames and timeline text on this device and
  // groups them beside the video. A programmatic swap or unmount abandons them.
  const abandonVideoReads = useCallback(() => {
    for (const { controller } of videoReadsRef.current.values()) controller.abort();
    videoReadsRef.current.clear();
  }, []);
  useEffect(() => abandonVideoReads, [abandonVideoReads, cwd, attachmentImagesActive]);
  const readVideoContext = useCallback(
    (videoId: string) => {
      const attachment = attachmentMapRef.current.get(videoId);
      if (!attachment || !attachment.validation.ok || attachment.unavailable || !editorRef.current?.isEditable || optsRef.current.attachmentImagesActive === false || videoReadsRef.current.has(videoId)) return;
      const capturedCwd = optsRef.current.cwd;
      const access = capturedCwd ? workspaceFileAccessKey(capturedCwd) : null;
      const controller = new AbortController();
      const { signal } = controller;
      const reads = videoReadsRef.current;
      // Still there: the user may have taken the video out while it was read.
      const videoStaged = () => {
        const ed = editorRef.current;
        return !signal.aborted && !!ed && !ed.isDestroyed &&
          optsRef.current.cwd === capturedCwd && optsRef.current.attachmentImagesActive !== false && ed.isEditable &&
          attachmentMapRef.current.get(videoId) === attachment &&
          (!capturedCwd || workspaceFileAccessKey(capturedCwd) === access) &&
          positionAfterAttachment(ed.state.doc, videoId) !== null;
      };
      const read = attachmentVideoFrames(attachment, capturedCwd, signal)
        .then(async (files) => {
          if (!videoStaged()) return;
          if (files.length === 0) { sayInChat(optsRef.current.chatId, notes.noPictures(undefined), () => toast.error("No frames could be extracted from this video.")); return; }
          const v = optsRef.current;
          const atts = await filesToAttachments(files, attachmentOptions(v));
          const ed = editorRef.current;
          if (!ed || !videoStaged()) return;
          for (const a of atts) attachmentMapRef.current.set(a.id, a);
          insertAttachmentsAfter(ed, videoId, atts, `${attachment.name} frames`);
          setIsEmpty(ed.isEmpty);
          syncSourceKeys(ed);
        })
        .catch((error: unknown) => {
          if (videoStaged()) sayInChat(optsRef.current.chatId, notes.noPictures(error), () => toast.error(error instanceof Error ? error.message : "Couldn't attach video frames."));
        })
        .finally(() => {
          if (reads.get(videoId)?.read === read) reads.delete(videoId);
        });
      reads.set(videoId, { read, controller });
      return read;
    },
    [syncSourceKeys],
  );
  const videoReadsInDocument = useCallback((): Promise<void>[] => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed || videoReadsRef.current.size === 0) return [];
    const present = new Set(collectAttachmentIds(ed.state.doc));
    return [...videoReadsRef.current]
      .filter(([videoId]) => present.has(videoId))
      .map(([, { read }]) => read);
  }, []);
  const hasPendingAttachmentReads = useCallback(
    () => videoReadsInDocument().length > 0 || cloudCopiesRef.current.size > 0,
    [videoReadsInDocument],
  );
  const waitForAttachmentReads = useCallback(async () => {
    await Promise.allSettled([...videoReadsInDocument(), ...cloudCopiesRef.current.keys()]);
  }, [videoReadsInDocument]);

  // A chip pasted from another cloud workspace lands as its source path. Read
  // each file from that workspace and swap the untouched path text for a fresh
  // upload; on failure the path stays and a toast names the file.
  const abandonCloudCopies = useCallback(() => {
    for (const controller of cloudCopiesRef.current.values()) controller.abort();
    cloudCopiesRef.current.clear();
  }, []);
  useEffect(() => abandonCloudCopies, [abandonCloudCopies, cwd]);
  const copyCloudAttachments = useCallback(
    (placed: PlacedCloudAttachmentTransfer[]) => {
      const ed = editorRef.current;
      if (!ed || ed.isDestroyed) return;
      const capturedCwd = optsRef.current.cwd;
      const controller = new AbortController();
      const { signal } = controller;
      const ranges = placed.map(transfer => ({ ...transfer }));
      const track = ({ transaction, appendedTransactions = [] }: { transaction: Transaction; appendedTransactions?: Transaction[] }) => {
        for (const { mapping } of [transaction, ...appendedTransactions])
          for (const range of ranges) {
            range.from = mapping.map(range.from, 1);
            range.to = Math.max(range.from, mapping.map(range.to, -1));
          }
      };
      ed.on("transaction", track);
      const current = () =>
        !signal.aborted && !ed.isDestroyed && editorRef.current === ed && optsRef.current.cwd === capturedCwd;
      const untouched = (range: (typeof ranges)[number]) => pastedPathIntact(ed.state.doc, range);
      const copy = (async () => {
        const read = await Promise.all(ranges.map(async range => {
          try {
            return { range, files: await Promise.all(range.attachments.map(a => readCloudAttachmentFile(a, signal))) };
          } catch (error) {
            if (current() && untouched(range)) {
              const name = range.groupName ?? range.attachments.map(a => a.name).join(", ");
              const reason = error instanceof Error && error.message ? error.message.replace(/\.?$/, ".") : "";
              sayInChat(optsRef.current.chatId, notes.onlyPath(name, error), () => toast.error(`Couldn't copy ${name}`, { description: `${reason} Its path was pasted instead.`.trim() }));
            }
            return null;
          }
        }));
        if (!current()) return;
        const v = optsRef.current;
        let replaced = false;
        // Replace from the end so earlier positions stay valid.
        for (const item of read.filter(Boolean).sort((a, b) => b!.range.from - a!.range.from)) {
          const { range, files } = item!;
          if (!untouched(range)) continue;
          const atts = await filesToAttachments(files, attachmentOptions(v));
          if (!current() || !untouched(range)) continue;
          // The side store must hold the bytes before onUpdate stages the nodes.
          for (const a of atts) attachmentMapRef.current.set(a.id, a);
          replaced = replacePastedPathWithAttachments(ed, range, atts) || replaced;
        }
        if (!replaced) return;
        setIsEmpty(ed.isEmpty);
        syncSourceKeys(ed);
      })().catch(() => {}).finally(() => {
        ed.off("transaction", track);
        cloudCopiesRef.current.delete(copy);
      });
      cloudCopiesRef.current.set(copy, controller);
    },
    [syncSourceKeys],
  );
  copyCloudAttachmentsRef.current = copyCloudAttachments;

  const insertFiles = useCallback(
    async (files: FileList | File[] | null | undefined, options?: { focus?: boolean; atEnd?: boolean; groupName?: string; pasted?: boolean }) => {
      const ed = editorRef.current;
      if (!ed || ed.isDestroyed) return;
      const mayFocus = options?.focus === false ? () => false : captureDeferredFocus(ed.view.dom);
      const v = optsRef.current;
      const picked = Array.from(files ?? []);
      const read = await filesToAttachments(picked, { ...attachmentOptions(v), pasted: options?.pasted });
      if (editorRef.current !== ed || ed.isDestroyed || optsRef.current.cwd !== v.cwd) return;
      // No agent takes them. The new chat says so at once, and they don't hold the message back later.
      const refused = showsNotes(v.chatId) ? read.filter((a) => a.validation && !a.validation.ok) : [];
      if (refused.length > 0) sayInChat(v.chatId, notes.notAttached(refused.map((a) => ({ name: a.name, reason: a.validation?.reason }))));
      const atts = refused.length > 0 ? read.filter((a) => !refused.includes(a)) : read;
      if (atts.length === 0) return;
      for (const a of atts) {
        attachmentMapRef.current.set(a.id, a);
      }
      if (!options?.atEnd) optsRef.current.onUserInsert?.();
      const content = attachmentNodeContent(atts, options?.groupName);
      if (options?.atEnd) {
        ed.chain().command(({ tr, commands }) => insertBehind(tr, commands, content, options)).run();
      } else {
        ed.chain().insertContent(content, { updateSelection: options?.focus !== false }).run();
      }
      // TipTap's focus command schedules another animation frame. Focus the
      // view synchronously after checking intent so a later click cannot be
      // overtaken by that unowned frame.
      if (mayFocus()) ed.view.focus();
      setIsEmpty(ed.isEmpty);
      syncSourceKeys(ed);
    },
    [syncSourceKeys],
  );
  insertFilesRef.current = insertFiles;

  // A workspace file or folder becomes the same mention the @ menu inserts.
  const insertPathMentions = useCallback((mentions: { path: string; kind: "file" | "folder" }[], at?: number | null) => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed || mentions.length === 0) return;
    const content = pathMentionContent(mentions);
    const chain = ed.chain();
    (at == null ? chain.insertContent(content) : chain.insertContentAt(at, content)).scrollIntoView().run();
    ed.view.focus();
    setIsEmpty(ed.isEmpty);
  }, []);

  // A folder in this Local workspace is mentioned; any other folder attaches
  // its files as one bounded group, which cloud uploads like any attachment.
  const insertDroppedItems = useCallback(async (items: DroppedItem[]) => {
    const cwd = optsRef.current.cwd;
    const mentions: { path: string; kind: "folder" }[] = [];
    const files: File[] = [];
    const outside: Extract<DroppedItem, { kind: "folder" }>[] = [];
    for (const item of items) {
      if (item.kind === "file") files.push(item.file);
      else {
        const relative = workspaceRelativeFolder(cwd, item.path);
        if (relative) mentions.push({ path: relative, kind: "folder" });
        else outside.push(item);
      }
    }
    insertPathMentions(mentions);
    if (files.length) await insertFiles(files);
    for (const folder of outside) {
      const read = await readFolderFiles(folder.entry).catch(() => null);
      if (optsRef.current.cwd !== cwd) return;
      if (!read?.files.length) {
        sayInChat(optsRef.current.chatId, { ...notes.notAttached([{ name: folder.name }]), more: read ? "It has no files" : "Its files can’t be read" },
          () => toast.error(`Couldn't attach ${folder.name}`, { description: read ? "It has no files to attach." : "Its files couldn't be read." }));
        continue;
      }
      await insertFiles(read.files, { groupName: folder.name });
      if (!read.complete) sayInChat(optsRef.current.chatId, notes.onlyFirst(read.files.length, folder.name), () => toast(`Attached the first ${read.files.length} files of ${folder.name}`));
    }
  }, [insertFiles, insertPathMentions]);
  insertDroppedItemsRef.current = insertDroppedItems;

  // Unlike File.text(), the clipboard already gave us the exact string. Build
  // and insert synchronously so fast follow-up typing cannot move the pill
  // away from the selection where the paste happened.
  const insertPastedText = useCallback(
    (text: string) => {
      const ed = editorRef.current;
      if (!ed || ed.isDestroyed) return;
      const v = optsRef.current;
      const attachment = longPasteToAttachment(text, attachmentOptions(v));
      // The side-store write MUST precede the editor transaction: onUpdate
      // synchronously diffs this new node into the context graph and needs its
      // bytes to be available during that same call stack.
      attachmentMapRef.current.set(attachment.id, attachment);
      ed.chain()
        .insertContent([
          {
            type: "attachment",
            attrs: {
              attachmentId: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              kind: attachment.kind,
            },
          },
          { type: "text", text: " " },
        ])
        .scrollIntoView()
        .run();
      ed.view.focus();
      setIsEmpty(ed.isEmpty);
      syncSourceKeys(ed);
    },
    [syncSourceKeys],
  );
  insertPastedTextRef.current = insertPastedText;

  // Transcripts are built in memory, not pasted as a File; sourceKey gives the
  // caller a stable handle for replace and remove.
  const insertTextAttachment = useCallback(
    (input: {
      sourceKey: string;
      name: string;
      text: string;
      label?: string;
      preview?: ComposerAttachmentPreview;
      reference?: unknown;
      after?: string;
      managedHandoff?: boolean;
    }, options?: { focus?: boolean; atEnd?: boolean; insteadOf?: (sourceKey: string) => boolean }): AttachmentValidation | null => {
      const ed = editorRef.current;
      // isDestroyed too: the ref is never nulled, and a read landing after unmount
      // would throw into a torn-down view and report a successful read as failed.
      if (!ed || ed.isDestroyed) return null;
      const attachment = textFileAttachment(input.name, input.text, undefined, attachmentOptions(optsRef.current).computer);
      const { id, mimeType } = attachment;
      attachmentMapRef.current.set(id, {
        ...attachment,
        sourceKey: input.sourceKey,
        preview: input.preview,
        ...(input.managedHandoff ? { managedHandoff: true } : {}),
      });
      const content = [
        {
          type: "attachment",
          attrs: {
            attachmentId: id,
            name: input.name,
            mimeType,
            kind: "text",
            sourceKey: input.sourceKey,
            label: input.label ?? "",
            ...(input.reference !== undefined ? { reference: input.reference } : {}),
          },
        },
        { type: "text", text: input.after ? ` ${input.after} ` : " " },
      ];
      // Replace-in-place: attaching the full transcript of a chat whose
      // concise one is already staged must swap the chip, not add a rival. In
      // one step: drawing the new chip flushes React, and a page that mirrors
      // this box would put the half-done text back.
      const transaction = ed.chain().command(({ tr, commands }) => {
        for (const hit of findAttachmentsBySourceKey(tr.doc, input.sourceKey)) tr.delete(hit.from, hit.to);
        const insteadOf = options?.insteadOf, words: { from: number; to: number }[] = [], files: typeof words = [];
        if (insteadOf) tr.doc.descendants((node, from) => {
          const at = { from, to: from + node.nodeSize };
          if (node.type.name === "attachment") { if (node.attrs.sourceKey && insteadOf(node.attrs.sourceKey)) files.push(at); }
          else if (node.isText && node.text!.trim()) words.push(at);
        });
        for (const { from, to } of [...words, ...files.slice(-1)].sort((a, b) => b.from - a.from)) tr.delete(from, to);
        return insertBehind(tr, commands, content, { ...options, atEnd: options?.atEnd || !!insteadOf });
      });
      if (options?.focus !== false) transaction.scrollIntoView();
      transaction.run();
      if (options?.focus !== false) ed.view.focus();
      setIsEmpty(ed.isEmpty);
      syncSourceKeys(ed);
      return attachment.validation;
    },
    [syncSourceKeys],
  );
  insertTextAttachmentRef.current = insertTextAttachment;

  const removeAttachmentBySourceKey = useCallback(
    (sourceKey: string) => {
      const ed = editorRef.current;
      if (!ed || ed.isDestroyed) return;
      if (!removeBySourceKey(ed, sourceKey)) return;
      setIsEmpty(ed.isEmpty);
      syncSourceKeys(ed);
    },
    [syncSourceKeys],
  );

  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  useEffect(() => {
    if (!attachmentImagesActive) {
      dragDepth.current = 0;
      setDragActive(false);
      return;
    }
    const onDragOver = (e: DragEvent) => {
      if (looksLikeFileDrag(e)) e.preventDefault();
    };
    // Any drop or drag end clears the overlay, even when the composer never saw
    // its dragleave (it is display:none while a card holds its slot). Document
    // listeners fire after the card's onDrop, so drops on the card insert first.
    const endDrag = () => {
      dragDepth.current = 0;
      setDragActive(false);
    };
    const onDrop = (e: DragEvent) => {
      if (looksLikeFileDrag(e)) e.preventDefault();
      endDrag();
    };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("drop", onDrop);
    document.addEventListener("dragend", endDrag);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("drop", onDrop);
      document.removeEventListener("dragend", endDrag);
    };
  }, [attachmentImagesActive]);

  const dragHandlers = useMemo(
    () => ({
      onDragEnter: (e: React.DragEvent) => {
        if (!looksLikeFileDrag(e)) return;
        e.preventDefault();
        if (optsRef.current.without?.files) return;
        dragDepth.current += 1;
        setDragActive(true);
      },
      onDragOver: (e: React.DragEvent) => {
        if (!looksLikeFileDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!looksLikeFileDrag(e)) return;
        e.preventDefault();
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragActive(false);
      },
      onDrop: (e: React.DragEvent) => {
        if (!looksLikeFileDrag(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragActive(false);
        if (optsRef.current.without?.files) { optsRef.current.without.files(); return; }
        const tree = readWorkspacePathDrag(e.dataTransfer);
        if (tree) {
          if (tree.owner !== optsRef.current.cwd) return;
          const ed = editorRef.current;
          const at = ed && !ed.isDestroyed ? ed.view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos : null;
          insertPathMentions([tree], at);
          return;
        }
        const items = droppedItems(e.dataTransfer);
        if (hasDroppedFolder(items)) { void insertDroppedItems(items); return; }
        const files = e.dataTransfer.files;
        if (files && files.length > 0) void insertFiles(files);
      },
    }),
    [insertFiles, insertDroppedItems, insertPathMentions],
  );

  const [preview, setPreview] = useState<{ items: readonly ImagePreviewItem[]; index: number } | null>(null);
  const openPreview = useCallback((src: string) => setPreview({ items: [{ name: "", src }], index: 0 }), []);
  const openPreviewGallery = useCallback((items: readonly ImagePreviewItem[], index: number) => {
    if (items.length > 0) setPreview({ items, index: stepPreviewIndex(index, 0, items.length) });
  }, []);
  const closePreview = useCallback(() => setPreview(null), []);
  const stepPreview = useCallback((delta: number) => setPreview(current =>
    current && { ...current, index: stepPreviewIndex(current.index, delta, current.items.length) }), []);
  const previewOpen = preview !== null;
  const previewGallery = (preview?.items.length ?? 0) > 1;
  useEffect(() => {
    if (!previewsActive) { closePreview(); return; }
    if (!previewOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePreview();
    };
    // Capture, so the editor or a list behind the lightbox never also moves.
    const onArrow = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      stepPreview(e.key === "ArrowLeft" ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    if (previewGallery) window.addEventListener("keydown", onArrow, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("keydown", onArrow, true);
    };
  }, [previewOpen, previewGallery, closePreview, stepPreview, previewsActive]);

  /** `files`: those of the draft, while the box shows something else. */
  const sentRef = useRef<{ content: SentContent; files: ReadonlyMap<string, ComposerAttachment> | null; out: boolean } | null>(null);
  const serialize = useCallback((): ComposerSerialized | null => {
    const ed = editorRef.current;
    return ed && serializeComposer(ed, (id) => attachmentMapRef.current.get(id));
  }, []);

  const serializeContent = useCallback((content: ComposerInitialContent): ComposerSerialized | null => {
    const ed = editorRef.current;
    if (!ed || !content.json) return null;
    const attachments = new Map(content.attachments.map((attachment) => [attachment.id, attachment]));
    try {
      return serializeComposerDocument(ed.schema.nodeFromJSON(content.json), content.json, (id) => attachments.get(id));
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!editor) return;
    const follow = ({ transaction, appendedTransactions = [] }: { transaction: Transaction; appendedTransactions?: Transaction[] }) => {
      for (const tr of [transaction, ...appendedTransactions]) sentRef.current?.content.follow(tr);
    };
    editor.on("transaction", follow);
    return () => { editor.off("transaction", follow); };
  }, [editor]);
  const followSent = useCallback((from?: SentBox) => {
    const ed = editorRef.current;
    sentRef.current = ed && { content: from?.sent ? SentContent.from(from.sent, ed.state.doc) : new SentContent(ed.state.doc), files: null, out: false };
  }, []);
  const sentBox = useCallback((): SentBox | undefined => {
    const followed = sentRef.current, sent = followed?.content.state();
    return sent && { json: sent.doc, attachments: [...(followed!.files ?? attachmentMapRef.current).values()], sent };
  }, []);
  const unfollowSent = useCallback(() => {
    if (!sentRef.current?.out) sentRef.current = null;
  }, []);

  const clear = useCallback(() => {
    const ed = editorRef.current;
    sentRef.current = null;
    abandonVideoReads();
    attachmentMapRef.current.clear();
    if (ed) {
      // Suppressed: clear() runs on SEND (and programmatic resets) — the
      // just-sent attachments' graph records must survive the doc emptying.
      graphSyncSuppressedRef.current = true;
      try {
        ed.commands.clearContent(true);
        resetComposerHistory(ed);
      } finally {
        graphSyncSuppressedRef.current = false;
      }
      resyncGraphIds(ed);
      setIsEmpty(true);
    } else {
      graphIdsRef.current = new Set();
    }
  }, [abandonVideoReads, resyncGraphIds]);

  const removeSent = useCallback(() => {
    const ed = editorRef.current, sent = sentRef.current;
    if (!ed || ed.isDestroyed || !sent?.out || sent.content.away) return;
    if (ed.view.composing) {
      // A change now would end the letters that are being composed. ProseMirror reads them right after this event.
      ed.view.dom.addEventListener("compositionend", () => setTimeout(removeSent, 50), { once: true });
      return;
    }
    const tr = forgetHistory(ed.state.tr, ed.state);
    if (!sent.content.leave(tr)) return clear();
    sentRef.current = null;
    // As in clear(): the files have gone with the message, and nobody took them out.
    graphSyncSuppressedRef.current = true;
    try {
      // A menu that is open moves along with its choice, and none opens because of this.
      if (store.isOpen) ed.view.dispatch(tr);
      else store.place(() => { ed.view.dispatch(tr); return ed.state.doc; });
    } finally {
      graphSyncSuppressedRef.current = false;
    }
    const present = new Set(collectAttachmentIds(ed.state.doc));
    for (const id of [...attachmentMapRef.current.keys()]) if (!present.has(id)) attachmentMapRef.current.delete(id);
  }, [clear, store]);
  const takeOutSent = useCallback((): ReturnType<ComposerEditorApi["takeOutSent"]> => {
    const sent = sentRef.current;
    if (!sent) return undefined;
    const left = sent.content.left();
    const out = { left: left && serializeComposerDocument(left, left.toJSON(), (id) => (sent.files ?? attachmentMapRef.current).get(id)) };
    sent.out = true;
    removeSent();
    return out;
  }, [removeSent]);

  const setContent = useCallback(
    (content: ComposerInitialContent, { aside = false }: { aside?: boolean } = {}) => {
      const ed = editorRef.current, sent = sentRef.current;
      abandonVideoReads();
      if (sent) {
        sent.files = aside ? sent.files ?? attachmentMapRef.current : null;
        sent.content.away = aside;
      }
      // Another map: what a send took may still need the files of this one.
      attachmentMapRef.current = new Map(content.attachments.map((a) => [a.id, a]));
      if (ed) {
        // emitUpdate:false, so onUpdate won't run — sync explicitly or a
        // restored draft's transcript chips leave their pills unlit.
        ed.commands.setContent(restoreRemoteMentions(optsRef.current.cwd, content.json), { emitUpdate: false });
        resetComposerHistory(ed);
        setIsEmpty(ed.isEmpty);
        syncSourceKeys(ed);
        // A seed swap, not a user gesture — record the new id set so the
        // diff can't unstage anything, then sweep it into the graph (same
        // reasoning as onCreate: idempotent, stage-only).
        resyncGraphIds(ed);
        stageDocIntoGraph(ed);
        removeSent();
      } else {
        graphIdsRef.current = new Set(content.attachments.map((a) => a.id));
      }
    },
    [abandonVideoReads, syncSourceKeys, resyncGraphIds, stageDocIntoGraph, removeSent],
  );

  const setText = useCallback(
    (text: string) => {
      const ed = editorRef.current;
      abandonVideoReads();
      attachmentMapRef.current = new Map();
      if (ed) {
        ed.commands.setContent(
          text
            ? {
                type: "doc",
                content: [
                  { type: "paragraph", content: [{ type: "text", text }] },
                ],
              }
            : "",
          { emitUpdate: false },
        );
        resetComposerHistory(ed);
        setIsEmpty(ed.isEmpty);
        syncSourceKeys(ed);
        resyncGraphIds(ed);
      } else {
        graphIdsRef.current = new Set();
      }
    },
    [abandonVideoReads, syncSourceKeys, resyncGraphIds],
  );

  const appendText = useCallback((text: string, options?: { focus?: boolean }) => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed || !text) return;
    const end = ed.state.doc.content.size;
    // A node, not a string: a string is parsed as HTML, so a path such as
    // src/<p>a.ts would lose its brackets and split into paragraphs.
    ed.chain()
      .insertContentAt(end, { type: "paragraph", content: [{ type: "text", text }] })
      .scrollIntoView()
      .run();
    if (options?.focus !== false) ed.view.focus();
    setIsEmpty(ed.isEmpty);
  }, []);

  const focus = useCallback(() => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) return;
    ed.chain().setTextSelection(TextSelection.atEnd(ed.state.doc).from).scrollIntoView().run();
    ed.view.focus();
  }, []);

  const showContent = useCallback((content: ComposerInitialContent) => store.place(() => {
    setContent(content);
    focus();
    return editorRef.current?.state.doc ?? null;
  }), [focus, setContent, store]);

  // setEditable emits an update without changing the document; publish that
  // boolean once for every pill action.
  const editable = useSyncExternalStore(
    useCallback(
      (listener) => {
        if (!editor) return () => {};
        editor.on("update", listener);
        return () => {
          editor.off("update", listener);
        };
      },
      [editor],
    ),
    useCallback(() => editor?.isEditable ?? false, [editor]),
    () => false,
  );
  const ctxValue = useMemo(
    () => ({
      getAttachment: (id: string) => attachmentMapRef.current.get(id),
      cwd,
      attachmentImagesActive,
      editable,
      sourceFilesOpen: opts.sourceFilesOpen,
      onOpenAttachment: opts.onOpenAttachment,
      attachVideoFrames: readVideoContext,
      agentId,
      skills: skillSources,
    }),
    [cwd, attachmentImagesActive, editable, opts.sourceFilesOpen, opts.onOpenAttachment, agentId, skillSources, readVideoContext],
  );

  const editorContent = (
    <ComposerEditorProvider value={ctxValue}>
      {editor ? (
        // The size limits live on .composer-pm (EDITOR_CLASS); pb-1 is the gap above
        // the toolbar.
        <EditorContent
          editor={editor}
          className="pb-1"
          onInput={event => {
            const input = event.nativeEvent;
            if (input.isTrusted && input instanceof InputEvent && input.inputType.startsWith("insert") && input.data)
              optsRef.current.onUserInsert?.();
          }}
          onPointerEnter={loadWorkspaceFiles}
        />
      ) : (
        <div style={{ minHeight: COMPOSER_FALLBACK_MIN_HEIGHT }} />
      )}
    </ComposerEditorProvider>
  );

  const suggestionPopup = (
    <ComposerSuggestionPopup store={store} agentId={agentId} active={attachmentImagesActive} placement={opts.suggestionPlacement} />
  );

  const imagePreviewOverlay =
    previewsActive && preview && typeof document !== "undefined"
      ? createPortal(
          <div data-zeros-root="">
            <div
              className="bg-scrim fixed inset-0 z-[1000] flex cursor-zoom-out items-center justify-center p-8 backdrop-blur-[4px]"
              role="dialog"
              aria-modal="true"
              aria-label="Image preview"
              onClick={(e) => {
                if (e.target === e.currentTarget) closePreview();
              }}
            >
              <button
                type="button"
                className={
                  // bg3 fill is intentional: a floating control OVER the
                  // lightbox scrim, not a chip on an app surface — the
                  // veil beneath it is never bg1/bg2 in either theme.
                  // check:ui ignore-next (floating control over the scrim)
                  "border-border1 bg-bg3 text-fg1 hover:bg-bg2-hover absolute top-4 right-4 inline-flex size-8 cursor-pointer items-center justify-center rounded-sm border"
                }
                onClick={closePreview}
                aria-label="Close preview"
              >
                <XIcon size={16} />
              </button>
              <PreviewImage item={preview.items[preview.index]} />
              {preview.items.length > 1 && (
                <Toolbar role="group" aria-label="Images" className="absolute bottom-4 left-1/2 -translate-x-1/2">
                  <IconButton label="Previous image" disabled={preview.index === 0} onClick={() => stepPreview(-1)}>
                    <ChevronLeft />
                  </IconButton>
                  <span className="text-fg2 text-3xxs shrink-0 px-1 leading-4 tabular-nums">
                    {preview.index + 1} / {preview.items.length}
                  </span>
                  <IconButton label="Next image" disabled={preview.index === preview.items.length - 1} onClick={() => stepPreview(1)}>
                    <ChevronRight />
                  </IconButton>
                </Toolbar>
              )}
            </div>
          </div>,
          document.body,
        )
      : null;

  return {
    editor,
    isEmpty,
    serialize,
    serializeContent,
    insertFiles,
    hasPendingAttachmentReads,
    waitForAttachmentReads,
    insertTextAttachment,
    removeAttachmentBySourceKey,
    stagedSourceKeys,
    clear,
    followSent,
    sentBox,
    unfollowSent,
    takeOutSent,
    setContent,
    showContent,
    setText,
    appendText,
    focus,
    editorContent,
    suggestionPopup,
    imagePreviewOverlay,
    openPreview,
    openPreviewGallery,
    dragActive,
    dragHandlers,
  };
}

/** The lightbox's image. A transcript image is read only while it is the one
 *  on screen, so stepping through a long message holds one full-size image. */
function PreviewImage({ item }: { item: ImagePreviewItem }) {
  const source = useAttachmentImageSource({
    cwd: item.cwd,
    diskPath: item.diskPath,
    attachmentId: item.attachmentId,
    legacyUri: item.src,
  });
  if (!source) return null;
  return (
    <img
      src={source}
      alt={item.name}
      className="ring-fg1/10 max-h-[90vh] max-w-[min(90vw,1200px)] cursor-default rounded-lg ring-1"
    />
  );
}
