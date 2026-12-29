import { useEffect, useSyncExternalStore } from "react";
import { useLatestCallback } from "@/renderer/shared/lib/use-latest-callback";
import { usePendingComposerAppend, useWorkspaceDispatch } from "../../state/workspace-store";
import { stageChatText } from "../agent/chat-selection-popup";
import { registerLiveChatFileStager } from "../agent/composer-file-attachment-delivery";
import { registerLiveChatTextAttachmentStager } from "../agent/composer-text-attachment-delivery";
import type { ComposerEditorApi } from "../agent/composer-editor";
import { isAwayFromChat } from "./adds-to-chat";
import { nameSource } from "./remote-box-files";

/** What the words over a selection in the chat do with its message box. */
export interface RemoteBox {
  add(kind: "selection" | "reply", text: string, label: string): boolean;
  /** Beside what stands in the box. False: it didn't go, and the person knows why. */
  reply(quote: string, reply: string): Promise<boolean>;
}
const boxes = new Map<string, RemoteBox>(), listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function openBox(chatId: string, box: RemoteBox): () => void {
  const tell = () => { for (const listener of [...listeners]) listener(); };
  boxes.set(chatId, box);
  tell();
  return () => {
    if (boxes.get(chatId) === box) boxes.delete(chatId);
    tell();
  };
}
/** The box of this chat, while it is on another computer, shows, and takes files. */
export const useRemoteBox = (chatId: string | null): RemoteBox | undefined => useSyncExternalStore(subscribe, () => chatId ? boxes.get(chatId) : undefined, () => undefined);

/**
 * Puts into this box what other parts of the window have for its chat, as a
 * Local chat's box does. `open`: it shows, and this person may write there.
 * What comes for a chat that isn't open waits for that one.
 */
export function useRemoteBoxDeliveries({ chatId, composer, open, takesFiles, connected, reply }: {
  chatId: string; composer: ComposerEditorApi; open: boolean; takesFiles: boolean; connected: boolean; reply: RemoteBox["reply"];
}): void {
  const { editor, focus, insertFiles } = composer;
  const stage = useLatestCallback((...[input, options]: Parameters<ComposerEditorApi["insertTextAttachment"]>) => {
    if (input.label) nameSource(input.sourceKey, input.label);
    return composer.insertTextAttachment(input, options);
  });
  const add = useLatestCallback((...[kind, text, label]: Parameters<RemoteBox["add"]>) => !isAwayFromChat(chatId) && stageChatText(stage, kind, text, label));
  const send = useLatestCallback(reply);
  useEffect(() => open && takesFiles ? openBox(chatId, { add, reply: send }) : undefined, [add, chatId, open, send, takesFiles]);

  const takesNow = open && takesFiles && connected && !!editor;
  useEffect(() => {
    if (!takesNow) return;
    const stops = [
      registerLiveChatTextAttachmentStager(chatId, input => stage(input, { focus: false }) !== null),
      registerLiveChatFileStager(chatId, ({ files, groupName }, { focus: mayFocus }) => {
        if (editor!.isDestroyed) return false;
        if (mayFocus) focus();
        void insertFiles(files, { focus: mayFocus, atEnd: true, groupName });
        return true;
      }),
    ];
    return () => { for (const stop of stops) stop(); };
  }, [chatId, editor, focus, insertFiles, stage, takesNow]);

  const append = usePendingComposerAppend(), dispatch = useWorkspaceDispatch();
  const take = useLatestCallback(({ text, preserveFocus }: NonNullable<typeof append>) => {
    // An empty box needs no line between.
    if (composer.serialize()?.isEmpty) editor!.commands.insertContent({ type: "text", text });
    else composer.appendText(`\n\n${text}`, { focus: false });
    if (!preserveFocus) focus();
  });
  useEffect(() => {
    if (!open || !editor || append?.chatId !== chatId) return;
    take(append);
    dispatch({ type: "CONSUME_COMPOSER_APPEND", id: append.id });
  }, [append, chatId, dispatch, editor, open, take]);
}
