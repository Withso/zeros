// ──────────────────────────────────────────────────────────
// serialize.ts — walk the editor doc into ordered segments
// ──────────────────────────────────────────────────────────
//
// One depth-first walk (document order = caret order) produces everything
// the rest of the app needs from the editor:
//   • segments    — text / mention / attachment, in order (sent-bubble inline)
//   • displayText — text + mention tokens, attachments omitted (prompt + title)
//   • attachments — the staged ComposerAttachments in document order, resolved
//     from the hook's side store (the surface builds content blocks from them)
//   • json        — editor.getJSON() for draft / edit-in-place persistence
// ──────────────────────────────────────────────────────────

import { linkNeedsSpaceBefore, textNeedsSpaceAfterLink } from "./local-link-node";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import type { ComposerSegment, EditableMessageSegment } from "./segments";
import type { ComposerAttachment } from "../composer-attachments";
import { unavailableAttachment } from "./clipboard";
import { attachmentNodeIds, validAttachmentGroup } from "./attachment-group";

export interface ComposerSerialized {
  /** No text, no mentions, no attachments → nothing to send. */
  isEmpty: boolean;
  /** editor.getJSON() — round-trippable draft state. */
  json: object;
  /** Prompt text with mention tokens inline; attachments omitted. */
  displayText: string;
  /** Ordered content for inline rendering in the sent bubble. */
  segments: ComposerSegment[];
  /** Staged attachments (with bytes) in document order. */
  attachments: ComposerAttachment[];
}

/** Map the composer's serialized segments to the persisted message segments
 *  the sent bubble renders. Drops transient editor fields and copies only the
 *  encoder's durable graph reference — never the staged image base64. Pure —
 *  shared by direct send, queued edit, and edit-resubmit. */
export function toMessageSegments(
  segments: ComposerSegment[],
  attachments: ComposerAttachment[],
  bubbleAttachmentById?: ReadonlyMap<
    string,
    {
      designFrame?: ComposerAttachment["designFrame"];
      diskPath?: string;
      thumbnailUri?: string;
      attachmentId?: string;
      delivery?: "reference";
      size?: number;
    }
  >,
  preserveSkills = false,
): EditableMessageSegment[] {
  return segments.map((s): EditableMessageSegment => {
    if (s.type === "text") return {
      type: "text", text: s.text,
      ...(preserveSkills && s.editorSkill ? { editorSkill: s.editorSkill } : {}),
    };
    if (s.type === "mention")
      return { type: "mention", label: s.label, path: s.path, kind: s.kind };
    const att = attachments.find((a) => a.id === s.attachmentId);
    const bubbleAttachment = att
      ? bubbleAttachmentById?.get(att.id)
      : undefined;
    return {
      type: "attachment",
      name: s.name,
      mimeType: s.mimeType,
      kind: s.kind,
      ...(bubbleAttachment?.designFrame ? { designFrame: bubbleAttachment.designFrame } : {}),
      ...(s.group ? { group: s.group } : {}),
      ...(bubbleAttachment?.delivery ? { delivery: bubbleAttachment.delivery, size: bubbleAttachment.size } : {}),
      ...(bubbleAttachment?.diskPath
        ? { diskPath: bubbleAttachment.diskPath }
        : {}),
      ...(bubbleAttachment?.attachmentId
        ? { attachmentId: bubbleAttachment.attachmentId }
        : {}),
      // Compatibility for a legacy message being edited and saved without a
      // disk path. New encoder results never supply thumbnailUri.
      ...(bubbleAttachment?.thumbnailUri
        ? { thumbnailUri: bubbleAttachment.thumbnailUri }
        : {}),
    };
  });
}

/** Build a minimal editor doc from plain text — used to seed pre-editor
 *  drafts (which only stored a string) into the TipTap composer. */
export function textToDoc(text: string): object {
  return {
    type: "doc",
    content: [
      text
        ? { type: "paragraph", content: [{ type: "text", text }] }
        : { type: "paragraph" },
    ],
  };
}

/** The last character the displayed text ends with (attachments add none). */
function lastDisplayChar(segs: ComposerSegment[]): string {
  for (let index = segs.length - 1; index >= 0; index--) {
    const segment = segs[index]!;
    if (segment.type === "text" && segment.text) return segment.text.at(-1)!;
    if (segment.type === "mention" && segment.token) return segment.token.at(-1)!;
  }
  return "";
}

function pushText(segs: ComposerSegment[], text: string): void {
  if (!text) return;
  const last = segs[segs.length - 1];
  if (last?.type === "text" && !last.editorSkill) last.text += text;
  else segs.push({ type: "text", text });
}

export function serializeComposer(
  editor: Editor,
  getAttachment: (id: string) => ComposerAttachment | undefined,
): ComposerSerialized {
  return serializeComposerDocument(editor.state.doc, editor.getJSON(), getAttachment);
}

/** The same walk over a document that is not in the editor, such as a parked
 *  turn held outside the composer. `doc` is built from `json` with the
 *  composer's schema. */
export function serializeComposerDocument(
  doc: ProseMirrorNode,
  json: object,
  getAttachment: (id: string) => ComposerAttachment | undefined,
): ComposerSerialized {
  const segments: ComposerSegment[] = [];
  const attachments: ComposerAttachment[] = [];
  let firstParagraph = true;
  // A link atom just ended: the next text must not run into its URL.
  let afterLink = false;

  doc.descendants((node) => {
    if (node.isText) {
      const text = node.text ?? "";
      pushText(segments, afterLink && textNeedsSpaceAfterLink(text) ? " " + text : text);
      afterLink = false;
      return false;
    }
    const name = node.type.name;
    if (name === "skill") {
      if (afterLink) pushText(segments, " ");
      const { name, label, path, source, provider } = node.attrs;
      segments.push({ type: "text", text: `/${name}`, editorSkill: { name, label, path, source, provider } });
      afterLink = false;
      return false;
    }
    if (name === "localLink") {
      if (linkNeedsSpaceBefore(lastDisplayChar(segments))) pushText(segments, " ");
      pushText(segments, String(node.attrs.href ?? ""));
      afterLink = true;
      return false;
    }
    if (afterLink && name === "mention") pushText(segments, " ");
    if (name !== "attachment") afterLink = false;
    if (name === "mention") {
      segments.push({
        type: "mention",
        token: (node.attrs.token as string) || (node.attrs.label as string) || "",
        label: (node.attrs.label as string) || "",
        path: (node.attrs.path as string) || "",
        kind: (node.attrs.kind as "file" | "folder" | "selection") || "file",
      });
      return false;
    }
    if (name === "attachment") {
      const ids = attachmentNodeIds(node.attrs);
      const group = { id: node.attrs.groupId, name: node.attrs.name };
      for (const id of ids) {
        const att = getAttachment(id) ?? unavailableAttachment({ ...node.attrs, attachmentId: id });
        segments.push({ type: "attachment", attachmentId: id, name: att.name,
          mimeType: att.mimeType, kind: att.kind,
          ...(ids.length > 1 && validAttachmentGroup(group) ? { group } : {}),
        });
        attachments.push(att);
      }
      return false;
    }
    if (name === "paragraph") {
      // Blocks join with a single newline; the first one gets no prefix.
      if (!firstParagraph) pushText(segments, "\n");
      firstParagraph = false;
      return true;
    }
    if (name === "hardBreak") {
      pushText(segments, "\n");
      return false;
    }
    return true;
  });

  let displayText = "";
  for (const s of segments) {
    if (s.type === "text") displayText += s.text;
    else if (s.type === "mention") displayText += s.token;
  }

  const hasAttachment = segments.some((s) => s.type === "attachment");
  const isEmpty = displayText.trim().length === 0 && !hasAttachment;

  return {
    isEmpty,
    json,
    displayText,
    segments,
    attachments,
  };
}
