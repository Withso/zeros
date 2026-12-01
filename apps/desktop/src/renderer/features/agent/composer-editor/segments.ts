// ──────────────────────────────────────────────────────────
// segments.ts — ordered composer content model
// ──────────────────────────────────────────────────────────
//
// The editor's ProseMirror doc is walked, in document order, into a flat
// list of segments: plain text runs interleaved with inline mention pills
// and inline attachment pills (exactly where the user placed them at the
// caret). This is the seam between the rich editor and the rest of the app:
//
//   • displayText / wireText — text + mention tokens, attachments omitted
//     (the agent reads the prompt string; attachments ride as content
//     blocks, same as before).
//   • the user-message bubble — renders these segments inline so a sent
//     message looks identical to what was composed.
//
// Attachment segments carry only an `attachmentId`; the bytes live in the
// editor hook's side store keyed by that id, so the doc/JSON stays small.
// ──────────────────────────────────────────────────────────

import type { MessageContentSegment } from "@zeros/protocol/agent-messages";
import type { SkillSource } from "../../../platform/skill-source";

type EditorSkill = {
  name: string;
  label: string;
  path: string;
  source: SkillSource | null;
  provider: string | null;
};

/** Renderer-owned Local queue metadata. The text remains the wire fallback. */
export type EditableMessageSegment = MessageContentSegment & { editorSkill?: EditorSkill };

export function withoutQueueSkillMetadata<T extends { segments?: MessageContentSegment[] } | undefined>(message: T): T {
  if (!message?.segments?.some(segment => "editorSkill" in segment)) return message;
  const segments = message.segments.map(segment => {
    if (!("editorSkill" in segment)) return segment;
    const { editorSkill: _editorSkill, ...wireSegment } = segment;
    return wireSegment;
  });
  return { ...message, segments };
}

export type ComposerSegment =
  | { type: "text"; text: string; editorSkill?: EditorSkill }
  | {
      type: "mention";
      /** Serialized token inserted into the prompt string (e.g. "`src/foo.ts`"
       *  or "@selection"). */
      token: string;
      /** Display label shown on the pill. */
      label: string;
      /** Repo-relative path (files/folders) — drives the pill icon. */
      path: string;
      kind: "file" | "folder" | "selection";
    }
  | {
      type: "attachment";
      /** Key into the editor hook's attachment side store (the bytes). */
      attachmentId: string;
      name: string;
      mimeType: string;
      kind: "image" | "text" | "file";
      group?: { id: string; name: string };
    };
