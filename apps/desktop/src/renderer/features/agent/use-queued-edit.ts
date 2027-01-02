import * as notes from "./next/around/chat-note-words";
import { sayInChat } from "./next/around/chat-notes";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { composerDraftContent } from "../../state/composer-draft-payload";
import type { ComposerDraft, QueuedEdit } from "../../state/store";
import type { Transaction } from "@tiptap/pm/state";
import { SentContent } from "./composer-editor/sent-content";
import type { ComposerEditorApi, ComposerInitialContent, ComposerSerialized } from "./composer-editor";
import { isSubmittedComposerDocument } from "./composer-submission";
import { appendComposerContent } from "./harness-switch";
import { getSendKey } from "../settings/send-key";
import type { AgentTextMessage } from "./use-agent-session";

/** What a chat's place does with the messages that wait there. */
export interface QueueActions {
  /** All of them, in the order they show. */
  rows: readonly AgentTextMessage[];
  /** Those that can be changed in the box and moved. */
  messages: readonly AgentTextMessage[];
  /** Hands a row back to the box as if it had never been sent. False: it is changed where it waits. */
  takeBack?: (id: string) => boolean;
  /** What the box shows to change it. */
  content: (id: string) => ComposerInitialContent;
  /**
   * Called when Save is pressed. What it returns writes the draft onto the
   * message once its attachments are read, and says whether it did. `same` is
   * false once the box holds something else.
   */
  save: (id: string) => (draft: ComposerSerialized, same: () => boolean) => Promise<boolean>;
  /** False: it is on its way and stays. */
  remove: (id: string) => boolean;
  move?: (id: string, beforeId: string | null) => void;
  /**
   * Called when Send now is pressed. What it returns sends the message, saved
   * before if it was being changed. Null: it can't go now, or the place sends it.
   */
  sendNow: (id: string) => ((saved: boolean) => Promise<unknown>) | null;
  /** An edit is open on screen. */
  hold?: () => void;
  release?: () => void;
  /** The message went out, or somebody took it back, while it was being changed. `kept`: what was written stands in the box,
   * above the draft from before. */
  lost?: (kept: boolean) => void;
  /** Local and Cloud: an edit outlives its box. Absent: it ends when the chat leaves the screen. */
  kept?: KeptQueuedEdit;
}

export interface KeptQueuedEdit {
  /** The one this chat has. Its message waits for as long as this stands. */
  edit: QueuedEdit | undefined;
  editable: boolean;
  begin: (edit: QueuedEdit) => void;
  type: (draft: ComposerDraft) => void;
  /** The box goes away and the edit stays. */
  park: () => void;
  end: () => void;
  /** Called when the message is gone, with what was written for it. False: the caller has to store it as well. */
  onReturn: (back: (draft: ComposerDraft | null) => boolean) => () => void;
}

/** The chosen row and the one being changed. Kept apart from `useQueuedEdit`, since the editor's keys need them first. */
export function useQueueRows() {
  // Mid-turn sends park in the queue card above the composer. Its ↑/↓ selection
  // is virtual: the composer keeps DOM focus.
  const [collapsed, setCollapsed] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedId]);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;
  const editingRef = useRef<string | null>(null);
  editingRef.current = editingId;
  const keysRef = useRef({
    arrowUp: (): boolean => false,
    arrowDown: (): boolean => false,
    deleteKey: (): boolean => false,
    move: (_direction: -1 | 1): boolean => false,
    copy: (): boolean => false,
    modEnter: (): boolean => false,
    openRow: (): boolean => false,
    escape: (): boolean => false,
    typed: (): void => {},
    restoreDraft: (_draft: ComposerInitialContent): boolean => false,
  });
  return { collapsed, setCollapsed, selectedId, setSelectedId, editingId, setEditingId, copiedId, setCopiedId, selectedRef, editingRef, keysRef };
}
export type QueueRows = ReturnType<typeof useQueueRows>;

/** One below the other. */
function both(above: ComposerInitialContent | null, below: ComposerInitialContent | null): ComposerInitialContent {
  if (!above || !below) return above ?? below ?? { json: null, attachments: [] };
  const lines = [above, below].flatMap(({ json }) => (json as { content?: object[] } | null)?.content ?? []);
  return { json: { type: "doc", content: lines }, attachments: [...above.attachments, ...below.attachments] };
}

/** What comes into the box while that which stands there now is saved. */
const writtenSince = ({ editor, serialize }: Pick<ComposerEditorApi, "editor" | "serialize">) => {
  if (!editor) return undefined;
  const saved = new SentContent(editor.state.doc), follow = ({ transaction }: { transaction: Transaction }) => saved.follow(transaction);
  editor.on("transaction", follow);
  return {
    end: () => { editor.off("transaction", follow); },
    written: (): ComposerInitialContent | null => {
      const left = saved.left();
      return left && { json: left.toJSON(), attachments: serialize()?.attachments ?? [] };
    },
  };
};

const draftOf = ({ displayText, attachments, json }: ComposerSerialized): ComposerDraft => ({ text: displayText, attachments, json });

/** Choosing, changing, copying and removing a waiting message with the box and its keys. */
export function useQueuedEdit({ chatId, state, queue, editor, interactive, onDraft, onLeave, onOtherSend }: {
  chatId?: string;
  state: QueueRows;
  queue: QueueActions;
  editor: Pick<ComposerEditorApi, "editor" | "serialize" | "setContent" | "focus" | "hasPendingAttachmentReads" | "waitForAttachmentReads">;
  interactive: boolean;
  /** The box holds the person's own draft again. */
  onDraft: () => void;
  /** The chat leaves the screen. */
  onLeave: () => void;
  /** ⌘↵ with no row chosen, while ↵ sends: the other way to send. */
  onOtherSend: () => void;
}) {
  const { selectedRef, editingRef, keysRef, editingId, selectedId, setSelectedId, setEditingId, setCollapsed, setCopiedId } = state;
  const { rows, messages } = queue;
  /** The draft that was in the composer when a queued-message edit began —
   *  restored on cancel/save/target-vanish so the user's typing survives. */
  const stashRef = useRef<ComposerInitialContent | null>(null);
  /** The message as it came into the box. */
  const cameRef = useRef<object | null>(null);
  /** Re-entrancy latch for save (a second Enter while attachment
   *  encoding awaits would double-apply the edit). It is its edit's
   *  own, so one that was left holds back no other. */
  const saveInFlightRef = useRef<object | false>(false);
  const generationRef = useRef(0);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  /** The message in the box. `editingRef` follows the state, which can lag a render behind the end of an edit. */
  const openRef = useRef<string | null>(null);

  /** Leave queued-edit mode. Restores the stashed pre-edit draft, releases
   *  the provider-side queue hold, and hands focus back to the composer. */
  const exitQueuedEdit = (releaseQueue = true, written: ComposerInitialContent | null = null) => {
    if (openRef.current == null) return;
    generationRef.current++;
    openRef.current = null;
    editingRef.current = null;
    setEditingId(null);
    setSelectedId(null);
    editor.setContent(both(written, stashRef.current));
    stashRef.current = null;
    if (releaseQueue) endHold();
    // setContent doesn't emit an editor change — re-sync the live draft to
    // the restored content explicitly.
    onDraft();
    if (interactiveRef.current) queueMicrotask(() => editor.focus());
    else if (queue.kept) onLeave();
  };
  const endHold = () => {
    queue.kept?.end();
    queue.release?.();
  };

  /** The message is gone, and what somebody wrote for it isn't. */
  const loseQueuedEdit = () => {
    const now = editor.serialize(), kept = now && !now.isEmpty && !(cameRef.current && isSubmittedComposerDocument(cameRef.current, now.json)) ? { json: now.json, attachments: now.attachments } : null;
    queue.lost?.(kept !== null);
    exitQueuedEdit(true, kept);
  };

  /** The box takes a message over from the draft that stands in it. */
  const openEdit = (id: string, content: ComposerInitialContent) => {
    if (openRef.current == null) {
      // First entry into edit mode — stash the in-progress draft. Switching
      // targets mid-edit keeps the ORIGINAL stash (the queued text in the
      // editor is never worth stashing).
      const s = editor.serialize();
      stashRef.current = s && !s.isEmpty ? { json: s.json, attachments: s.attachments } : null;
    }
    generationRef.current++;
    saveInFlightRef.current = false;
    openRef.current = id;
    editingRef.current = id;
    setEditingId(id);
    setSelectedId(id);
    setCollapsed(false);
    editor.setContent(content, { aside: true });
  };

  /** Load a queued message into the composer for editing. Stash the current
   *  draft and hold the queue so a settling turn cannot flush the target. */
  const startQueuedEdit = (id: string) => {
    if (queue.takeBack?.(id)) return;
    const target = messages.find((m) => m.id === id);
    if (!target || target.queuedEditable === false || target.queuedDelivery) return;
    if (editingRef.current === id) return;
    if (openRef.current == null) queue.hold?.();
    openEdit(id, queue.content(id));
    const came = editor.serialize();
    cameRef.current = came?.json ?? null;
    if (came) queue.kept?.begin({ messageId: id, said: target.text, from: came.json, draft: draftOf(came) });
    queueMicrotask(() => editor.focus());
  };

  /** The chat is back on screen, or its composer is new: the edit it keeps is open again. */
  const reopenQueuedEdit = () => {
    const edit = queue.kept?.editable ? queue.kept.edit : undefined;
    if (!edit || !editor.editor) return;
    if (openRef.current !== edit.messageId) {
      openEdit(edit.messageId, composerDraftContent(edit.draft));
      cameRef.current = edit.from;
    }
    if (interactive) queue.hold?.();
  };

  /** The message is gone. What was written for it stands above the draft from before. */
  const takeBackWritten = (draft: ComposerDraft | null): boolean => {
    if (!editor.editor) return false;
    if (openRef.current != null) {
      exitQueuedEdit(false);
      queue.release?.();
    }
    if (draft) {
      const now = editor.serialize();
      editor.setContent(appendComposerContent(composerDraftContent(draft), now && !now.isEmpty ? [now] : []));
      onDraft();
      if (!interactive) onLeave();
    }
    return queue.kept?.editable === true;
  };

  /** Save the composer back onto the queued entry through the same pipeline as a
   *  send, so nothing degrades through an edit. */
  const saveQueuedEdit = async (releaseQueue = true): Promise<boolean> => {
    const id = editingRef.current;
    if (!id || saveInFlightRef.current) return false;
    // After a restart the edit is here before its message is read back.
    if (queue.kept && !messages.some((m) => m.id === id)) return false;
    const generation = generationRef.current;
    const here = () => editingRef.current === id && generationRef.current === generation;
    const flight = saveInFlightRef.current = {};
    let saved = false, since: ReturnType<typeof writtenSince>;
    try {
      const write = queue.save(id);
      while (editor.hasPendingAttachmentReads()) {
        await editor.waitForAttachmentReads();
        if (!here()) return false;
      }
      const draft = editor.serialize();
      if (!draft) return false;
      since = writtenSince(editor);
      saved = await write(draft, () => {
        // Upload completion belongs to this edit instance and document only.
        // Keep newer typing (or a different/reopened edit) intact, including
        // when this save was initiated by Send now.
        if (!here()) return false;
        if (isSubmittedComposerDocument(draft.json, editor.serialize()?.json)) return true;
        sayInChat(chatId, notes.CHANGED_MEANWHILE, () => toast.error("Queued message changed while saving", {
          description: "Your changes are still in the editor. Save again to include them.",
        }));
        return false;
      });
      if (!saved) return false;
    } finally {
      since?.end();
      if (saveInFlightRef.current === flight) saveInFlightRef.current = false;
      if (!saved && queue.lost && here() && !messagesRef.current.some((m) => m.id === id)) loseQueuedEdit();
    }
    // Left meanwhile, the box can hold another message by now.
    if (here()) exitQueuedEdit(releaseQueue, since?.written());
    return true;
  };

  const deleteQueued = (id: string) => {
    const list = messages.some((m) => m.id === id) ? messages : rows;
    const idx = list.findIndex((m) => m.id === id);
    // Remove while the edit hold still owns the queue. Releasing first can
    // dispatch this very message if the running turn finished during editing.
    if (!queue.remove(id)) return;
    if (editingRef.current === id) exitQueuedEdit();
    // Deleting the message withdraws the prompt, not its files from the
    // append-only context graph (context-graph-staging.ts). Keep the selection on
    // the neighbouring row so repeated ⌫ walks the list.
    if (selectedRef.current === id) {
      const next = list[idx + 1]?.id ?? list[idx - 1]?.id ?? null;
      setSelectedId(next === id ? null : next);
    }
  };

  /** Copies a queued row's full text, not its one-line preview. */
  const copyQueued = (id: string) => {
    const text = rows.find((m) => m.id === id)?.text;
    if (text === undefined) return;
    void navigator.clipboard.writeText(text.trimEnd()).then(
      () => setCopiedId(id),
      () => { /* clipboard may be blocked under some sandbox configs */ },
    );
  };

  /** "Send now": steer the running turn, or flush when idle. An edited row is
   *  saved first, so what is sent is what the composer shows. */
  const sendNowQueued = async (id: string) => {
    const send = queue.sendNow(id);
    if (!send) return;
    const wasEditing = editingRef.current === id;
    if (wasEditing && !(await saveQueuedEdit(false))) return;
    let delivery: Promise<unknown> | undefined;
    try {
      // Select the edited message before releasing the hold, otherwise an
      // idle queue can drain its earlier head (or this row) before Send now.
      delivery = send(wasEditing);
    } finally {
      // Another one can be open by now, and that one keeps its hold.
      if (wasEditing && (editingRef.current === null || editingRef.current === id)) {
        queue.kept?.end();
        queue.release?.();
      }
    }
    await delivery;
    if (selectedRef.current === id) setSelectedId(null);
  };

  /** Opens the chosen row. False: there is none, or a message is already in the box. */
  const openRow = () => {
    const selected = selectedRef.current;
    if (editingRef.current || !selected) return false;
    startQueuedEdit(selected);
    return true;
  };

  // ↑/↓/⌫/⌘↵/Esc from inside the editor — the queued card's virtual
  // selection. Reassigned every render so the once-built keymap always sees
  // fresh state through keysRef.
  keysRef.current = {
    arrowUp: () => {
      if (editingRef.current) return false;
      if (rows.length === 0) return false;
      const selected = selectedRef.current;
      if (selected == null) {
        // Capture ↑ only when the caret has nowhere further up to go —
        // multi-line drafts keep native line navigation.
        const ed = editor.editor;
        if (!ed) return false;
        const sel = ed.state.selection;
        if (!sel.empty || sel.from > 1) return false;
        setCollapsed(false);
        setSelectedId(rows[rows.length - 1]!.id);
        return true;
      }
      const idx = rows.findIndex((m) => m.id === selected);
      if (idx > 0) setSelectedId(rows[idx - 1]!.id);
      return true;
    },
    arrowDown: () => {
      if (editingRef.current) return false;
      const selected = selectedRef.current;
      if (selected == null) return false;
      const idx = rows.findIndex((m) => m.id === selected);
      if (idx === -1 || idx === rows.length - 1) {
        setSelectedId(null);
      } else {
        setSelectedId(rows[idx + 1]!.id);
      }
      return true;
    },
    deleteKey: () => {
      if (editingRef.current) return false;
      const selected = selectedRef.current;
      if (selected == null) return false;
      deleteQueued(selected);
      return true;
    },
    move: (direction) => {
      if (editingRef.current) return false;
      const selected = selectedRef.current;
      const idx = messages.findIndex((m) => m.id === selected);
      if (selected == null || idx === -1) return false;
      // The selected row has the keyboard: consume the key even at an edge.
      const neighbour = messages[idx + direction];
      if (!messages[idx]!.queuedDelivery && neighbour && !neighbour.queuedDelivery) {
        queue.move?.(selected, direction < 0 ? neighbour.id : messages[idx + 2]?.id ?? null);
      }
      return true;
    },
    copy: () => {
      if (editingRef.current) return false;
      const selected = selectedRef.current;
      // A text selection in the composer keeps the native copy.
      if (selected == null || editor.editor?.state.selection.empty === false) return false;
      copyQueued(selected);
      return true;
    },
    modEnter: () => {
      if (editingRef.current) return false;
      const selected = selectedRef.current;
      if (selected != null) void sendNowQueued(selected);
      else if (getSendKey() === "mod-enter") return false;
      else onOtherSend();
      return true;
    },
    openRow,
    escape: () => {
      if (editingRef.current) {
        exitQueuedEdit();
        return true;
      }
      if (selectedRef.current) {
        setSelectedId(null);
        return true;
      }
      return false;
    },
    typed: () => {
      const now = openRef.current != null ? editor.serialize() : null;
      if (now) queue.kept?.type(draftOf(now));
    },
    restoreDraft: (draft) => {
      if (openRef.current == null || stashRef.current) return false;
      stashRef.current = draft;
      return true;
    },
  };

  // The edit target / selection can vanish underneath the card — Stop
  // discards the queue, a remote surface removes the message. Exit edit
  // mode (restoring the stashed draft) and drop the dangling selection.
  const keptId = queue.kept?.edit?.messageId;
  useEffect(() => {
    if (editingId && queue.kept) {
      // The queue says when a kept edit's message is gone: the transcript can
      // be away for a moment. Here only the edit itself can have ended.
      if (openRef.current == null || keptId === openRef.current) return;
      exitQueuedEdit(false);
      queue.release?.();
    } else if (editingId && !messages.some((m) => m.id === editingId)) {
      // A place that saves a change by itself says there whether that came too late.
      if (queue.lost && saveInFlightRef.current) return;
      if (queue.lost) loseQueuedEdit();
      else exitQueuedEdit();
    } else if (selectedId && !rows.some((m) => m.id === selectedId)) {
      setSelectedId(null);
    }
    // exitQueuedEdit is a per-render closure by design (it reaches current
    // composer/session state); the ids + list are the real triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, rows, editingId, selectedId, keptId]);

  const { editor: mountedEditor } = editor, keptEditable = queue.kept?.editable;
  // Before paint, so a returning composer never shows the draft first.
  useLayoutEffect(() => {
    reopenQueuedEdit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mountedEditor, keptEditable, interactive]);
  const takeBackRef = useRef(takeBackWritten);
  takeBackRef.current = takeBackWritten;
  const onReturn = queue.kept?.onReturn;
  useEffect(() => onReturn?.((draft) => takeBackRef.current(draft)), [onReturn]);

  // A retained chat no longer unmounts on every switch. Leaving its surface
  // must still release the provider hold; otherwise an invisible editor could
  // park that provider queue indefinitely. A kept edit goes on without it, and
  // only its own message waits. Any other ends.
  const keptRef = useRef(queue.kept);
  keptRef.current = queue.kept;
  const releaseRef = useRef<(() => void) | undefined>(undefined);
  releaseRef.current = queue.release;
  const exitQueuedEditRef = useRef(exitQueuedEdit);
  exitQueuedEditRef.current = exitQueuedEdit;
  const wasActiveRef = useRef(interactive);
  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = interactive;
    // Intent pre-rendering mounts a chat inactive. Only a real visible→parked
    // transition owns queue release/draft persistence; otherwise a hover would
    // publish a redundant global store write before the user even selects it.
    if (interactive || !wasActive) return;
    if (editingRef.current != null && !keptRef.current) exitQueuedEditRef.current();
    else {
      if (openRef.current != null) keptRef.current?.park();
      releaseRef.current?.();
    }
    // exitQueuedEdit restores the pre-edit stash synchronously; persist only
    // afterward so a parked chat can never save queued-message text as its
    // ordinary composer draft.
    onLeave();
  }, [onLeave, interactive, editingRef]);
  // Bounded-deck eviction and application shutdown retain the old unmount
  // guarantee as a final idempotent safety net.
  useEffect(() => {
    const generation = generationRef;
    return () => {
      generation.current++;
      if (openRef.current != null) keptRef.current?.park();
      releaseRef.current?.();
    };
  }, []);

  /** The send key with a message being changed saves it, and with a row chosen opens it. False: it sends the draft. */
  const enter = (): boolean => {
    if (editingRef.current) {
      void saveQueuedEdit();
      return true;
    }
    return openRow();
  };

  return { exitQueuedEdit, startQueuedEdit, saveQueuedEdit, deleteQueued, copyQueued, sendNowQueued, enter };
}
