// Every event between two user prompts forms a turn. groupMessagesIntoTurns
// (turn-grouping.ts, React-free for the transcript formatter and tests) starts
// a turn at each user text message; events before any prompt form a system
// turn with a null prompt.

import { Avatar, AvatarFallback, AvatarImage } from "@/renderer/shared/ui/primitives/avatar";
import { initialsOf } from "@/renderer/shared/lib/initials";
import type { AutomationSender } from "@zeros/protocol/automations";
import { AutomationSenderLine } from "./automation-sender-line";
import type { PromptSender } from "./use-prompt-sender";
import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import type { LocalMessageChatRef } from "@zeros/protocol/agent-messages";
import { Forward, Plus } from "lucide-react";
import type {
  AgentTextMessageAttachment,
  MessageContentSegment,
} from "./use-agent-session";
import { MessageHoverActions } from "./message-hover-actions";
import { autoActionIcon } from "./auto-action";
import { transcriptPaintBenchmarkEnabled } from "./transcript-benchmark-metadata";
import { cn } from "@/renderer/shared/ui/cn";
import { useResetFileCount } from "./use-reset-file-count";
import { editScope, resetFilesLabel } from "./turn-reset-files";
import { useSessionsStore } from "./sessions-store";
import { Checkbox, Tooltip } from "@/renderer/shared/ui/primitives";
import type { ComposerAttachment } from "./composer-attachments";
import {
  COMPOSER_DRAG_CLS,
  COMPOSER_SEND_CLS,
  COMPOSER_SURFACE_CLS,
  COMPOSER_SURFACE_RADIUS,
  ComposerDropVeil,
  PROMPT_SURFACE_RADIUS,
} from "./composer-shell";
import {
  useComposerEditor,
  type UseComposerEditorOpts,
  messageToEditorContent,
  textToDoc,
  type ComposerInitialContent,
  type ComposerSegment,
} from "./composer-editor";
import type { AvailableCommand, AvailableSubagent } from "../../platform/bridge/agent-events";
import {
  PromptInput,
  PromptInputBody,
  PromptInputToolbar,
  PromptInputTools,
  PromptInputSubmit,
  toast,
} from "@/renderer/shared/ui/primitives/elements";
import {
  useEditComposerDraft,
  useWorkspaceDispatch,
  type EditDraftStash,
} from "../../state/store";

import { editSeedSource } from "./edit-seed";
import { withoutAutomaticDesignFrames } from "./design-frame-attachment";
import { isPristineEditDraft } from "./edit-draft-content";
import { registerLiveEditDraft } from "./edit-live-drafts";
import { turnKey, type Turn } from "./turn-grouping";
import { TRANSCRIPT_SELECTION_REVEAL_EVENT } from "./chat-selection";
import { LocalLinkPill } from "./local-links/pill";
import { PromptFold } from "./prompt-fold";
import { findPartKey } from "./find/find-text";
import { useSendKeyNames } from "../settings/send-key";
import { DiagramsAhead, mayHaveDiagrams } from "./renderers/diagrams-ahead";
import { watchReader } from "./renderers/reader-place";
import { PILL_GROUND } from "./composer-editor/pill-views";

export {
  groupMessagesIntoTurns,
  isProviderTurnTail,
  isTailProviderTurnSegment,
  turnKey,
  type Turn,
} from "./turn-grouping";

interface TurnContainerProps {
  turn: Turn;
  /** True for the most recent turn; only one turn is active at a time. */
  isActive: boolean;
  children: React.ReactNode | (() => React.ReactNode);
  /** Shared Local and Cloud transcripts defer rich offscreen trees. Content
   * within the observer margin stays mounted while its chat hides. */
  deferContent?: boolean;
  initialContent?: boolean;
  surfaceActive?: boolean;
  scrollRoot?: HTMLElement | null;
}

/** Establishes the layout boundary for the turn's prompt header. Memoized so
 *  a chunk streaming into the active turn doesn't re-render the turns above. */
export const TurnContainer = memo(function TurnContainer({
  turn,
  isActive,
  children,
  deferContent = false,
  initialContent = false,
  surfaceActive = true,
  scrollRoot,
}: TurnContainerProps) {
  const element = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState(!deferContent || initialContent);
  const [drawings, setDrawings] = useState(0);
  // A turn with diagrams is high and takes longer, so it enters earlier.
  const margin = deferContent && !isActive && mayHaveDiagrams(turn.events) ? "1000px 0px" : "300px 0px";
  const revealedRef = useRef(revealed);
  const nearViewport = useRef(initialContent);
  revealedRef.current = revealed;
  const showContent = !deferContent || initialContent || (revealed && (surfaceActive || nearViewport.current));
  useLayoutEffect(() => {
    if (initialContent) {
      nearViewport.current = true;
      if (!revealedRef.current) {
        revealedRef.current = true;
        setRevealed(true);
      }
    }
    if (!deferContent || !surfaceActive) {
      if (deferContent && !surfaceActive && !initialContent && !nearViewport.current) {
        revealedRef.current = false;
        setRevealed(false);
      }
      return;
    }
    const node = element.current;
    if (!node) return;
    if (scrollRoot) watchReader(scrollRoot);
    let observing = true;
    const revealSelection = () => {
      if (!observing || revealedRef.current) return;
      revealedRef.current = true;
      setRevealed(true);
    };
    node.addEventListener(TRANSCRIPT_SELECTION_REVEAL_EVENT, revealSelection);
    if (typeof IntersectionObserver === "undefined") {
      nearViewport.current = true;
      if (!revealedRef.current) {
        revealedRef.current = true;
        setRevealed(true);
      }
      return () => {
        observing = false;
        node.removeEventListener(TRANSCRIPT_SELECTION_REVEAL_EVENT, revealSelection);
      };
    }
    const observer = new IntersectionObserver(entries => {
      if (!observing) return;
      for (const entry of entries) {
        nearViewport.current = entry.isIntersecting;
        if (entry.isIntersecting && !revealedRef.current) {
          revealedRef.current = true;
          setRevealed(true);
        }
      }
    }, { root: scrollRoot, rootMargin: margin });
    observer.observe(node);
    return () => {
      observing = false;
      observer.disconnect();
      node.removeEventListener(TRANSCRIPT_SELECTION_REVEAL_EVENT, revealSelection);
    };
  }, [deferContent, initialContent, surfaceActive, scrollRoot, margin]);
  // `zeros-agent-turn` and `zeros-agent-turn-active` stay as hooks for DOM
  // selectors; styling lives in the utilities. `group/turn` reveals an older
  // turn's footer actions on hover or focus anywhere in the turn.
  // content-visibility skips layout and paint for finalized off-screen turns;
  // the active turn always renders. `auto` in contain-intrinsic-size makes a
  // skipped turn keep its last rendered height instead of the 240px estimate,
  // so hiding and revealing a chat no longer shifts the reading position.
  // Hover/focus lift the paint clip so the prompt's popup above the turn shows.
  const className = isActive
    ? "group/turn zeros-agent-turn zeros-agent-turn-active flex flex-col gap-4 relative [content-visibility:visible] [contain-intrinsic-size:auto_0px_auto_240px]"
    : "group/turn zeros-agent-turn flex flex-col gap-4 relative [content-visibility:auto] hover:[content-visibility:visible] focus-within:[content-visibility:visible] [contain-intrinsic-size:auto_0px_auto_240px]";
  // data-checkpoint-id is CheckpointRail's anchor. It sits on this
  // content-visibility boundary because measuring a descendant would force
  // layout of every skipped turn; the prompt is the first child, so their tops
  // match.
  return (
    <div
      ref={element}
      className={className}
      // Keep the existing intrinsic-size geometry while rich content is deferred,
      // with room for the diagrams drawn by then. It stays: content that has
      // just mounted is not laid out before it is close to the view.
      style={{
        ...(!showContent && { contentVisibility: "hidden" }),
        ...(drawings > 0 && { containIntrinsicSize: `auto 0px auto ${240 + drawings}px` }),
      }}
      data-transcript-deferred={showContent ? undefined : ""}
      data-checkpoint-id={turn.userPrompt?.id}
      data-turn-key={turnKey(turn)}
      data-transcript-content-id={
        transcriptPaintBenchmarkEnabled && showContent ? turn.userPrompt?.id : undefined
      }
      // Pane-host reparenting snapshots this content-visibility boundary's
      // live block size before detach. Chromium otherwise forgets the `auto`
      // remembered size and paints one frame of 240px fallback geometry.
      data-scroll-intrinsic-size=""
    >
      {showContent ? typeof children === "function" ? children() : children
        : surfaceActive && mayHaveDiagrams(turn.events) && <DiagramsAhead events={turn.events} turn={element} onHeight={setDrawings} />}
    </div>
  );
});

/** A turn's user prompt bubble. With originalText and onEdit, its edit button
 *  swaps in an inline editor seeded with the prompt; submitting truncates from
 *  this message (the caller's job) and resends. Files on disk are not reverted;
 *  that is a separate snapshot operation. */
/** Agent context the edit composer needs for attachment validation and
 *  image-versus-disk routing, as the main composer has. */
export interface EditAgentContext {
  agentId: string | null;
  agentName: string | null;
  agentSupportsImage: boolean | undefined;
  modelId: string | null;
  /** Picker inputs, so the edit composer has the same pickers as the chat
   *  composer. */
  availableCommands?: AvailableCommand[];
  availableSubagents?: readonly AvailableSubagent[];
  cwd?: string | null;
  originUrl?: string | null;
  originRepoRoot?: string | null;
  /** As in the chat composer, for a chat on another computer. */
  box?: Pick<UseComposerEditorOpts, "without" | "stageIntoContextGraph" | "discoverSkills" | "onAttachmentsRemoved" | "availableCommands" | "offersCommand" | "cwd" | "originUrl">;
}

export const TurnPromptHeader = memo(function TurnPromptHeader({
  children,
  chatId,
  messageId,
  createdAt,
  editingMessageId,
  onRequestEdit,
  originalText,
  originalAttachments,
  originalSegments,
  onEdit,
  rewinds,
  editToolbarPills,
  editAgentContext,
  autoAction,
  forwardedDraft,
  localFrom,
  sender,
  automation,
  pending = false,
  surfaceActive = true,
  onSideChat,
  onSideChatIntent,
}: {
  children: React.ReactNode;
  /** With messageId, keys the edit-draft stash in the workspace store so a draft
   *  survives chat switches. */
  chatId?: string;
  /** Only the header whose id matches the parent's editingMessageId edits. */
  messageId?: string;
  /** Epoch-ms the user message was created, shown as the sent time in the
   *  hover popup. */
  createdAt?: number;
  /** Lifted to the parent, so opening one turn's edit closes any other; null
   *  means none. */
  editingMessageId?: string | null;
  /** Called with this header's `messageId` to claim edit mode, or
   *  with `null` to release it. */
  onRequestEdit?: (id: string | null) => void;
  /** The message's plain text; with onEdit, enables editing. */
  originalText?: string;
  /** Attachments stamped on the original user message. Disk-backed image
   *  references are reconstructed into the inline editor; legacy data URLs
   *  remain supported. */
  originalAttachments?: AgentTextMessageAttachment[];
  /** Ordered segments of the original message — reconstructs mention pills
   *  when editing (plain-text fallback for pre-editor messages). */
  originalSegments?: MessageContentSegment[];
  rewinds?: boolean;
  /** Submit for click-to-edit, with the trimmed text, every staged attachment
   *  (reconstructed originals and new ones) and the ordered segments. */
  onEdit?: (
    editedText: string,
    attachments: ComposerAttachment[],
    segments: ComposerSegment[],
    resetFiles?: boolean,
    lastMsgId?: string,
  ) => void | boolean | Promise<void | boolean>;
  /** Pills rendered in the edit toolbar, before its own Cancel and Send. */
  editToolbarPills?: React.ReactNode;
  /** The agent and model context for per-attachment validation; required with
   *  onEdit. */
  editAgentContext?: EditAgentContext;
  /** Set when Zeros sent this message on the user's behalf (PR island, Create
   *  PR): the blue "sent by Zeros" bubble. Callers also omit onEdit, because the
   *  wire text is a generated brief the label cannot round-trip. */
  autoAction?: string;
  forwardedDraft?: React.ReactNode;
  /** Provenance belongs above the bubble, including steers and saved history. */
  localFrom?: LocalMessageChatRef;
  /** Team sharing: another person sent this message (their roster name and avatar). */
  sender?: PromptSender | null;
  automation?: AutomationSender;
  /** Sent now into a running turn, but the agent has not read it yet. The
   *  bubble stays dimmed until it does. */
  pending?: boolean;
  /** Whether this chat is currently surfaced in its pane. The retained edit
   *  composer uses this to keep hidden attachment previews inert. Defaults
   *  true for callers that do not track surfacing. */
  surfaceActive?: boolean;
  /** Opens a side chat branched at this message. */
  onSideChat?: () => void;
  onSideChatIntent?: () => void;
}) {
  // Edit drafts live in the workspace store, keyed by chatId:messageId, so they
  // survive the chat view remounting on a chat switch; local state died with it.
  const dispatch = useWorkspaceDispatch();
  const editStashKey =
    chatId && messageId !== undefined ? `${chatId}:${messageId}` : null;
  // Subscribe to just THIS turn's edit-draft entry, so a draft change in one
  // turn header doesn't re-render every other header in the transcript.
  const editStash = useEditComposerDraft(editStashKey ?? "") ?? null;
  const persistEditStash = useCallback(
    (stash: EditDraftStash) => {
      if (!chatId || messageId === undefined) return;
      dispatch({ type: "SET_EDIT_DRAFT", chatId, messageId, stash });
    },
    [chatId, messageId, dispatch],
  );
  const clearEditStash = useCallback(() => {
    if (!chatId || messageId === undefined) return;
    dispatch({ type: "CLEAR_EDIT_DRAFT", chatId, messageId });
  }, [chatId, messageId, dispatch]);

  const editable = !localFrom && !!onEdit && typeof originalText === "string";
  const editing =
    editable && messageId !== undefined && messageId === editingMessageId;

  const beginEdit = useCallback(() => {
    if (!editable || messageId === undefined) return;
    onRequestEdit?.(messageId);
  }, [editable, messageId, onRequestEdit]);

  const exitEdit = useCallback(() => {
    onRequestEdit?.(null);
  }, [onRequestEdit]);

  // Edit mode is the bottom composer at full width. Mounted only while
  // editing, so its document-level drag listeners exist for the active edit
  // alone.
  if (editing && onEdit) {
    return (
      <TurnPromptEditor
        key={editStashKey}
        chatId={chatId}
        messageId={rewinds ? undefined : messageId}
        draftKey={editStashKey}
        originalText={originalText ?? ""}
        originalAttachments={originalAttachments}
        originalSegments={originalSegments}
        stash={editStash}
        onPersistDraft={persistEditStash}
        onClearDraft={clearEditStash}
        onEdit={onEdit}
        onCancel={exitEdit}
        editToolbarPills={editToolbarPills}
        agentContext={editAgentContext}
        surfaceActive={surfaceActive}
      />
    );
  }

  // A sent message sits at the lane's right edge, as wide as its text up to
  // 7/8 of the lane, so even a long one reads as the reader's own. The row
  // caps at the lane like the answers (turn-event-list.tsx) and holds the
  // hover row's right edge. bg2 with no edge sets it apart from the composer.
  // The text is selectable; editing uses the hover row's button. A long
  // message folds (prompt-fold.tsx), and oversized clipboard text still
  // becomes a .txt attachment before send.
  const AutoIcon = autoAction ? autoActionIcon(autoAction) : null;
  const bubble = (
    <div
      data-user-bubble=""
      data-prompt-pending={pending || undefined}
      aria-busy={pending || undefined}
      className={cn(
        "w-fit max-w-7/8 min-w-0 cursor-text px-3 py-2 select-text",
        "transition-opacity duration-base ease-out",
        pending && "opacity-50",
        // Its pills rest on selected-bg with no edge (PILL_GROUND.message).
        PILL_GROUND.message,
        PROMPT_SURFACE_RADIUS,
        autoAction ? "bg-accent-bg text-accent-on-bg font-medium" : "bg-bg2",
      )}
    >
      <PromptFold messageId={messageId} surfaceActive={surfaceActive}>
        {AutoIcon ? (
          <div className="flex items-start gap-1.5">
            <AutoIcon
              className="text-accent-on-bg mt-0.5 size-4 shrink-0"
              strokeWidth={2}
            />
            <div className="min-w-0">{children}</div>
          </div>
        ) : (
          children
        )}
      </PromptFold>
    </div>
  );
  return (
    // The top padding reserves the popup's band, so it never covers the
    // output above.
    <div className="zeros-agent-turn-prompt group/usermsg flex w-full max-w-(--chat-lane) min-w-0 flex-col items-end pt-5">
      <div className="relative flex w-full min-w-0 flex-col items-end">
      {automation && <AutomationSenderLine sender={automation} />}
      {localFrom ? (
        // A sender line, as in a chat app: the sending chat's name and logo,
        // right-aligned above its bubble. "Sent from" is for screen readers.
        <div data-local-from-group="" className="flex w-full min-w-0 flex-col items-end">
          <div data-local-from="" className="mb-2 flex max-w-full min-w-0 items-center self-end text-xs">
            <span className="sr-only">Sent from</span>
            <LocalLinkPill href={localFrom.link} fallback={localFrom} appearance="sender" className="shrink" />
          </div>
          {bubble}
        </div>
      ) : sender ? (
        // Team sharing: who sent it, the same sender line as a chat app.
        <div data-prompt-sender-group="" className="flex w-full min-w-0 flex-col items-end">
          <div data-prompt-sender="" className="text-fg2 mb-2 flex max-w-full min-w-0 items-center gap-1.5 self-end text-xs leading-4.5">
            <span className="sr-only">Sent by</span>
            <Avatar size="xs" aria-hidden="true">
              {sender.avatarUrl && <AvatarImage src={sender.avatarUrl} alt="" referrerPolicy="no-referrer" />}
              <AvatarFallback>{initialsOf(sender.name)}</AvatarFallback>
            </Avatar>
            <span className="min-w-0 truncate">{sender.name}</span>
          </div>
          {bubble}
        </div>
      ) : (
        bubble
      )}
      {typeof originalText === "string" && (
        <MessageHoverActions
          text={originalText}
          createdAt={createdAt}
          timeLabel="Sent"
          onEdit={editable ? beginEdit : undefined}
          onSideChat={onSideChat}
          onSideChatIntent={onSideChatIntent}
          revealClassName="group-focus-within/usermsg:pointer-events-auto group-focus-within/usermsg:opacity-100 group-hover/usermsg:pointer-events-auto group-hover/usermsg:opacity-100"
        />
      )}
      </div>
      {forwardedDraft && (
        <div className="mt-2 flex w-full min-w-0 items-start justify-end gap-2">
          <span className="sr-only">Forwarded draft</span>
          <Forward aria-hidden="true" className="text-fg3 mt-2.5 size-4 shrink-0" />
          <div
            data-user-bubble=""
            className={cn(
              "bg-bg2 w-fit max-w-7/8 min-w-0 cursor-text px-3 py-2 select-text",
              PILL_GROUND.message,
              PROMPT_SURFACE_RADIUS,
            )}
          >
            <PromptFold messageId={messageId && findPartKey(messageId, "draft")} surfaceActive={surfaceActive}>{forwardedDraft}</PromptFold>
          </div>
        </div>
      )}
    </div>
  );
});

function TurnPromptEditor({
  chatId,
  messageId,
  draftKey,
  originalText,
  originalAttachments,
  originalSegments,
  stash,
  onPersistDraft,
  onClearDraft,
  onEdit,
  onCancel,
  editToolbarPills,
  agentContext,
  surfaceActive,
}: {
  chatId?: string;
  messageId?: string;
  draftKey: string | null;
  originalText: string;
  originalAttachments?: AgentTextMessageAttachment[];
  originalSegments?: MessageContentSegment[];
  stash: EditDraftStash | null;
  onPersistDraft: (stash: EditDraftStash) => void;
  onClearDraft: () => void;
  onEdit: (
    editedText: string,
    attachments: ComposerAttachment[],
    segments: ComposerSegment[],
    resetFiles?: boolean,
    lastMsgId?: string,
  ) => void | boolean | Promise<void | boolean>;
  onCancel: () => void;
  editToolbarPills?: React.ReactNode;
  agentContext?: EditAgentContext;
  surfaceActive: boolean;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const submittingRef = useRef(false);
  const [resetFiles, setResetFiles] = useState(false);
  const messages = useSessionsStore(state => chatId && messageId && surfaceActive ? state.sessions[chatId]?.messages : undefined);
  const scope = chatId && messageId && messages ? editScope(chatId, messageId, messages) : undefined;
  const lastSeen = useRef(scope?.lastMsgId);
  const later = scope?.later ?? 0;
  const count = useResetFileCount(later > 0, chatId ?? "", messageId ?? "", scope?.count ?? 0);
  const [submitting, setSubmitting] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Seed order: a prior in-progress edit, its plain-text mirror, then the whole
  // original message reconstructed inline (edit-seed.ts explains why the middle
  // rung matters).
  const originalContentRef = useRef<ComposerInitialContent | null>(null);
  originalContentRef.current ??= messageToEditorContent(withoutAutomaticDesignFrames({
    text: originalText,
    segments: originalSegments,
    attachments: originalAttachments,
  }));
  const initialContentRef = useRef<ComposerInitialContent>(
    (() => {
      switch (editSeedSource(stash)) {
        case "stash-json":
          return { json: stash!.json!, attachments: stash!.newAttachments };
        case "stash-text":
          // Chips are gone with the bytes; the words survive.
          return { json: textToDoc(stash!.text), attachments: [] };
        default:
          return originalContentRef.current!;
      }
    })(),
  );
  const submitRef = useRef<() => void>(() => {});
  const persistRef = useRef<() => void>(() => {});

  const composer = useComposerEditor({
    agentId: agentContext?.agentId ?? null,
    agentName: agentContext?.agentName ?? null,
    agentSupportsImage: agentContext?.agentSupportsImage,
    modelId: agentContext?.modelId ?? null,
    cwd: agentContext?.cwd ?? null,
    attachmentImagesActive: surfaceActive,
    originUrl: agentContext?.originUrl ?? null,
    originRepoRoot: agentContext?.originRepoRoot,
    availableCommands: agentContext?.availableCommands ?? [],
    availableSubagents: agentContext?.availableSubagents,
    ...agentContext?.box,
    placeholder: "Edit your message…",
    suggestionPlacement: "caret",
    onSubmit: () => submitRef.current(),
    onEscape: () => {
      if (!submittingRef.current) onCancel();
    },
    onChange: () => persistRef.current(),
    initialContent: initialContentRef.current,
  });
  const {
    editor,
    isEmpty: composerEmpty,
    serialize,
    insertFiles: addFiles,
    hasPendingAttachmentReads,
    waitForAttachmentReads,
    editorContent,
    suggestionPopup,
    imagePreviewOverlay,
    dragActive,
    dragHandlers,
    focus: focusEditor,
  } = composer;

  useEffect(() => {
    if (editor) focusEditor();
  }, [editor, focusEditor]);

  // The @, / and # pickers and the pills' menus are portaled out of the card,
  // so DOM containment cannot see they belong to this edit. React events still
  // pass through the card's capture handler on their way to the document, so
  // that handler marks the event as inside.
  const insidePointerRef = useRef<Event | null>(null);
  useEffect(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      if (submittingRef.current || e === insidePointerRef.current) return;
      const root = wrapperRef.current;
      if (!root) return;
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (root.contains(target)) return;
      onCancel();
    };
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onDocPointerDown);
    };
  }, [onCancel]);

  // Mirrors live state for the unmount persist or discard, which cannot read
  // state in its cleanup; submittedRef flips on send to discard the stash.
  const liveRef = useRef<{
    text: string;
    attachments: ComposerAttachment[];
    json: object | null;
  }>({
    text: stash?.text ?? originalText,
    attachments: stash?.newAttachments ?? initialContentRef.current.attachments,
    json: stash?.json ?? initialContentRef.current.json ?? null,
  });
  const submittedRef = useRef(false);
  const liveDraftOwnerRef = useRef<ReturnType<typeof registerLiveEditDraft> | null>(null);
  const readDraft = useCallback((): EditDraftStash | null => {
    const isPristine = isPristineEditDraft(liveRef.current, originalContentRef.current!);
    if (submittedRef.current || isPristine) return null;
    const { text, attachments, json } = liveRef.current;
    return { text, newAttachments: attachments, keptOriginals: [], json };
  }, []);
  const persistDraft = useCallback(() => {
    const s = serialize();
    if (!s) return;
    liveRef.current = {
      text: s.displayText,
      attachments: s.attachments,
      json: s.json,
    };
    liveDraftOwnerRef.current?.update(readDraft());
  }, [serialize, readDraft]);
  persistRef.current = persistDraft;

  useEffect(() => {
    const owner = chatId && draftKey
      ? registerLiveEditDraft(draftKey, chatId, readDraft())
      : null;
    liveDraftOwnerRef.current = owner;
    return () => {
      if (owner && !owner.isCurrent()) return;
      const draft = readDraft();
      if (draft) onPersistDraft(draft);
      else onClearDraft();
      owner?.dispose();
      if (liveDraftOwnerRef.current === owner) liveDraftOwnerRef.current = null;
    };
  }, [chatId, draftKey, onClearDraft, onPersistDraft, readDraft]);

  const submitEdit = useCallback(async () => {
    if (submittingRef.current) return;
    // A dropped video's key frames are still being read: they go with it.
    if (hasPendingAttachmentReads()) {
      submittingRef.current = true;
      setSubmitting(true);
      try {
        await waitForAttachmentReads();
      } finally {
        submittingRef.current = false;
        if (mountedRef.current) setSubmitting(false);
      }
      if (!mountedRef.current) return;
    }
    const s = serialize();
    const trimmed = (s?.displayText ?? "").trim();
    const attachments = s?.attachments ?? [];
    if (trimmed.length === 0 && attachments.length === 0) {
      // Nothing to send — treat as cancel.
      onCancel();
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    editor?.setEditable(false);
    try {
      const accepted = await onEdit(trimmed, attachments, s?.segments ?? [], resetFiles && later > 0 && count > 0, lastSeen.current);
      if (accepted === false) {
        if (chatId && messageId) lastSeen.current = editScope(chatId, messageId, useSessionsStore.getState().sessions[chatId]?.messages ?? []).lastMsgId;
        return;
      }
      submittedRef.current = true;
      liveDraftOwnerRef.current?.update(null);
      onClearDraft();
      // Truncation may already have removed this turn. Do not close a newer edit.
      if (mountedRef.current) onCancel();
    } catch (error) {
      toast.error("Edited message wasn't sent", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
        if (editor && !editor.isDestroyed) editor.setEditable(true);
      }
    }
  }, [
    serialize,
    chatId,
    messageId,
    resetFiles,
    later,
    count,
    onEdit,
    onCancel,
    onClearDraft,
    editor,
    hasPendingAttachmentReads,
    waitForAttachmentReads,
  ]);
  submitRef.current = submitEdit;

  const sendDisabled = composerEmpty || submitting;
  const sendKey = useSendKeyNames();
  const resend = (
    <Tooltip label="Resend" shortcut={sendKey.glyph}>
      <PromptInputSubmit
        data-composer-toolbar-actions=""
        disabled={sendDisabled}
        aria-label="Resend edited prompt"
        className={COMPOSER_SEND_CLS}
      />
    </Tooltip>
  );

  return (
    <div
      ref={wrapperRef}
      className={cn(
        "zeros-agent-turn-prompt is-editing relative w-full border px-3.5 py-3",
        COMPOSER_SURFACE_CLS,
        COMPOSER_SURFACE_RADIUS,
        dragActive && COMPOSER_DRAG_CLS,
      )}
      // Stop clicks from re-firing the parent's beginEdit.
      onClick={(e) => e.stopPropagation()}
      onPointerDownCapture={(e) => {
        insidePointerRef.current = e.nativeEvent;
      }}
      {...(submitting ? {} : dragHandlers)}
    >
      {suggestionPopup}
      {dragActive && <ComposerDropVeil />}
      <PromptInput
        onSubmit={(e) => {
          e.preventDefault();
          if (!sendDisabled) submitEdit();
        }}
      >
        <PromptInputBody className="items-stretch rounded-none border-0 bg-transparent p-0 shadow-none has-[[data-slot=input-group-control]:focus-visible]:border-0 has-[[data-slot=input-group-control]:focus-visible]:shadow-none has-[[data-slot=input-group-control]:focus-visible]:ring-0">
          {editorContent}
          <PromptInputToolbar
            data-permission-feedback-boundary=""
            className={cn("min-w-0 gap-1.5 pt-1 pr-0 pb-1 pl-0", later ? "flex-wrap" : "flex-nowrap")}
          >
            <PromptInputTools className="min-w-0 flex-nowrap gap-1">
              {!agentContext?.box?.without?.files && <IconButton
                size="standard"
                type="button"
                onClick={() => fileInputRef.current?.click()}
                label="Attach file"
                disabled={submitting}
              >
                <Plus size={14} />
              </IconButton>}
              <input
                ref={fileInputRef}
                type="file"
                disabled={submitting}
                multiple
                hidden
                onChange={(e) => {
                  const files = e.target.files;
                  if (files) void addFiles(files);
                  e.target.value = "";
                }}
              />
              {editToolbarPills}
            </PromptInputTools>
            {later > 0 ? (
              <div className="ml-auto flex min-w-0 grow basis-80 items-center justify-end gap-2.5">
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
                  <span className="text-fg2 text-3xxs">{`Replaces ${later} later message${later === 1 ? "" : "s"}`}</span>
                  {count > 0 && <Checkbox
                    checked={resetFiles}
                    disabled={submitting}
                    onChange={() => setResetFiles(on => !on)}
                    label={resetFilesLabel(count)}
                  />}
                </div>
                <div className="shrink-0">{resend}</div>
              </div>
            ) : resend}
          </PromptInputToolbar>
        </PromptInputBody>
      </PromptInput>
      {imagePreviewOverlay}
    </div>
  );
}
