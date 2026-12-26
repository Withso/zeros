import { useEffect, useRef } from "react";
import type { Node as EditorDocument } from "@tiptap/pm/model";
import type { Selection } from "@tiptap/pm/state";
import type { AgentMessage, AgentTextMessage, AgentTextMessageAttachment } from "@zeros/protocol/agent-messages";
import { parseCloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import { chatKeyFor, chatSender } from "../../platform/chat-senders";
import { lookupChatSender } from "../../platform/chat-senders-lookup";
import { myUserId } from "../../platform/team-sharing-state";
import { isReviewRequest } from "../../shell/pr/repository-prompt-text";
import { loadWorkspaceFileRead } from "../../shell/workspace-file-data-cache";
import { cloudWorkspaceDocument } from "../../state/cloud-workspace-catalog";
import { readAgentAttachmentFile } from "./attachment-file-reader";
import type { CloudPromptView } from "./cloud-prompt-presentation";
import { messageToEditorContent, type ComposerEditorApi } from "./composer-editor";
import { withoutAutomaticDesignFrames } from "./design-frame-attachment";
import { IMPLEMENT_PLAN_PROMPT } from "./plan-handoff";
import { transcriptParentId } from "./transcript-parent";

/** What a plan's buttons send. Their messages carry no other mark. */
const PLAN_BUTTONS = new Set([IMPLEMENT_PLAN_PROMPT, "Implement the approved plan.", "Approved the plan", "Rejected the plan"]);

/** What the person wrote in a chat, newest first and the same prompt once. */
export function ownPrompts(messages: readonly AgentMessage[], mine: (message: AgentTextMessage) => boolean): AgentTextMessage[] {
  const own = new Map<string, AgentTextMessage>();
  for (const message of [...messages].reverse()) {
    if (message.kind !== "text" || message.role !== "user" || message.autoAction || message.localFrom || message.localNote || transcriptParentId(message) ||
      PLAN_BUTTONS.has(message.text) || isReviewRequest(message)) continue;
    const prompt = { ...message, ...withoutAutomaticDesignFrames(message) }, text = prompt.text.trim(), files = prompt.attachments ?? [];
    const key = JSON.stringify([text, files.map(file => file.attachmentId ?? file.diskPath ?? file.name)]);
    if ((text || files.length) && !own.has(key) && mine(message)) own.set(key, prompt);
  }
  return [...own.values()];
}

/** In a shared Cloud workspace teammates write in the same chat. One whose sender isn't known counts as theirs. */
export function sentFromHere(chatId: string | null | undefined, messageId: string, outbox: Pick<CloudPromptView, "states"> | undefined): boolean {
  const target = chatId ? parseCloudScopedId(chatId) : null;
  if (!target || !cloudWorkspaceDocument(target)?.sharing || Object.hasOwn(outbox?.states ?? {}, messageId)) return true;
  const sender = chatSender(chatKeyFor(target, target.id), messageId);
  if (sender === undefined) lookupChatSender(target, target.id, messageId);
  return !!sender && sender === myUserId();
}

/** Where the files lay that are gone. One that can't be asked for now, as in a Cloud workspace that sleeps, isn't among them. */
export async function missingFiles(cwd: string | null | undefined, files: readonly AgentTextMessageAttachment[]): Promise<ReadonlySet<string>> {
  const gone = cwd ? await Promise.all(files.map(async ({ diskPath, attachmentId }) => {
    const read = diskPath && await readAgentAttachmentFile({ cwd, diskPath, attachmentId }, (folder, path) =>
      loadWorkspaceFileRead({ cwd: folder, path }, { maxAgeMs: 15_000 }).catch(() => null));
    return read && read.kind === "error" && read.error === "file no longer exists on disk" ? diskPath : "";
  })) : [];
  return new Set(gone.filter(Boolean));
}

function without(prompt: AgentTextMessage, gone: ReadonlySet<string>): AgentTextMessage | null {
  const stays = ({ diskPath = "" }: { diskPath?: string }) => !gone.has(diskPath);
  const attachments = prompt.attachments?.filter(stays), segments = prompt.segments?.filter(segment => segment.type !== "attachment" || stays(segment));
  return prompt.text.trim() || attachments?.length ? { ...prompt, attachments, segments } : null;
}

export interface PromptRecall {
  /** ↑ and ↓. False: the key is the box's. */
  older(): boolean;
  newer(): boolean;
  /** The box holds a prompt from before, and nobody has changed it. It is no draft yet. */
  shown(): boolean;
}

/**
 * ↑ in an empty message box brings the chat's last prompt back, and ↑ and ↓ go
 * on from there until somebody types, sends or leaves. A prompt that stands in
 * the box unchanged is never saved: the next chat, or the next start, finds the
 * box as it was.
 */
export function usePromptRecall({ editor: box, interactive, prompts, missing }: {
  editor: Pick<ComposerEditorApi, "editor" | "setContent" | "showContent">;
  interactive: boolean;
  prompts: () => readonly AgentTextMessage[];
  missing: (files: readonly AgentTextMessageAttachment[]) => Promise<ReadonlySet<string>>;
}): PromptRecall {
  const walkRef = useRef<{ list: readonly AgentTextMessage[]; at: number; doc: EditorDocument; selection: Selection } | null>(null);
  const walk = () => walkRef.current && walkRef.current.doc === box.editor?.state.doc ? walkRef.current : null;
  const empty = () => { walkRef.current = null; box.setContent({ json: null, attachments: [] }); };
  const show = (list: readonly AgentTextMessage[], at: number, direction: 1 | -1) => {
    const prompt = list[at];
    if (!prompt) return empty();
    box.showContent(messageToEditorContent(prompt));
    const { doc, selection } = box.editor!.state;
    walkRef.current = { list, at, doc, selection };
    if (prompt.attachments?.length) void missing(prompt.attachments).then(gone => {
      if (!gone.size || walk()?.doc !== doc) return;
      const rest = without(prompt, gone), left = list.flatMap((item, index) => index === at ? rest ?? [] : [item]);
      show(left, rest || direction > 0 && at < left.length ? at : at - 1, direction);
    });
  };
  const step = (direction: 1 | -1): boolean => {
    if (!box.editor) return false;
    const { doc, selection } = box.editor.state, now = walk();
    if (!now) {
      // One empty line, and not a blank or two: that is somebody's text already.
      const list = direction > 0 && doc.content.size === 2 ? prompts() : [];
      if (list.length) show(list, 0, direction);
      return list.length > 0;
    }
    // A caret that somebody moved into the text stays in it until it has nowhere further to go, as with the waiting messages.
    const edge = selection.empty && (direction > 0 ? selection.from <= 1 : selection.to >= doc.content.size - 1);
    if (!edge && !selection.eq(now.selection)) return false;
    if (now.at + direction < now.list.length) show(now.list, now.at + direction, direction);
    return true;
  };
  const leaveRef = useRef(() => {});
  leaveRef.current = () => { if (walk()) empty(); };
  useEffect(() => { if (!interactive) leaveRef.current(); }, [interactive]);
  return { older: () => step(1), newer: () => step(-1), shown: () => walk() !== null };
}
