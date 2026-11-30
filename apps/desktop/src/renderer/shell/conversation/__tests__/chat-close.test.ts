// Discard-vs-archive contract for closing a chat tab (see conversation/chat-close).
// A never-used "Untitled" tab is DISCARDED on close so it never clutters the
// History menu; any tab that was actually used (a message, a rename/auto-title,
// or a typed draft) ARCHIVES like normal. Terminals never discard.
import { describe, it, expect } from "vitest";

import {
  canDiscardUnboundChat,
  draftHasContent,
  isChatDiscardableOnClose,
  messageCountForChatClose,
  type ChatCloseInputs,
} from "../chat-close";
import type { ChatThread, ComposerDraft } from "../../../state/store";
import { BLANK } from "../../../features/agent/sessions-store";

/** Build a ComposerDraft. Only `.text` and `.attachments.length` are read by
 *  the code under test, so the attachment shape is intentionally loose. */
function draft(text: string, attachmentCount = 0): ComposerDraft {
  return {
    text,
    attachments: Array.from({ length: attachmentCount }, (_, i) => ({
      id: `att-${i}`,
    })) as unknown as ComposerDraft["attachments"],
    json: null,
  };
}

/** A pristine, never-used chat tab — the one case that discards. Override one
 *  field per test to prove each guard flips it back to archive. */
function pristineInputs(over: Partial<ChatCloseInputs> = {}): ChatCloseInputs {
  return {
    kind: "chat",
    title: "Untitled",
    messageCount: 0,
    liveDraft: null,
    storedDraft: undefined,
    ...over,
  };
}

describe("draftHasContent", () => {
  it("is false for a missing draft", () => {
    expect(draftHasContent(null)).toBe(false);
    expect(draftHasContent(undefined)).toBe(false);
  });

  it("is false for empty or whitespace-only text with no attachments", () => {
    expect(draftHasContent(draft(""))).toBe(false);
    expect(draftHasContent(draft("   "))).toBe(false);
    expect(draftHasContent(draft("\n\t "))).toBe(false);
  });

  it("is true for any non-whitespace text", () => {
    expect(draftHasContent(draft("h"))).toBe(true);
    expect(draftHasContent(draft("  hi  "))).toBe(true);
  });

  it("is true when an attachment is present even with empty text", () => {
    expect(draftHasContent(draft("", 1))).toBe(true);
  });
});

describe("isChatDiscardableOnClose", () => {
  it.each(["legacy", "grouped"].flatMap(shape => ["live", "stored"].map(owner => ({ shape, owner }))))("keeps a $shape reference-only $owner draft on close", ({ shape, owner }) => {
    const target = { workspaceId: "local", directoryId: "design", frame: "home.html", intent: "code" as const };
    const referenceDraft = { ...draft(""), designFrame: shape === "legacy" ? target : [target, { ...target, frame: "pricing.html" }] };
    expect(draftHasContent(referenceDraft)).toBe(true);
    expect(isChatDiscardableOnClose(pristineInputs(owner === "live" ? { liveDraft: referenceDraft } : { storedDraft: referenceDraft }))).toBe(false);
  });

  it("discards a pristine, never-used Untitled chat tab", () => {
    expect(isChatDiscardableOnClose(pristineInputs())).toBe(true);
  });

  it("treats an undefined kind (legacy chat) the same as chat", () => {
    expect(isChatDiscardableOnClose(pristineInputs({ kind: undefined }))).toBe(
      true,
    );
  });

  it("keeps a chat that has any transcript messages", () => {
    expect(isChatDiscardableOnClose(pristineInputs({ messageCount: 1 }))).toBe(
      false,
    );
  });

  it("keeps a chat whose title was promoted (renamed or auto-titled)", () => {
    expect(
      isChatDiscardableOnClose(pristineInputs({ title: "Friendly Greeting" })),
    ).toBe(false);
    // A resumed-from-disk thread carries its title even before messages
    // hydrate — the title guard protects it from being mistaken for empty.
    expect(
      isChatDiscardableOnClose(
        pristineInputs({ title: "Fix login redirect", messageCount: 0 }),
      ),
    ).toBe(false);
  });

  it("keeps a chat with a keystroke-fresh live draft", () => {
    expect(
      isChatDiscardableOnClose(pristineInputs({ liveDraft: draft("h") })),
    ).toBe(false);
  });

  it("keeps a chat with an unmount-flushed stored draft", () => {
    expect(
      isChatDiscardableOnClose(pristineInputs({ storedDraft: draft("hi") })),
    ).toBe(false);
  });

  it("keeps a chat whose only draft content is an attachment", () => {
    expect(
      isChatDiscardableOnClose(pristineInputs({ liveDraft: draft("", 1) })),
    ).toBe(false);
  });

  it("still discards when a draft exists but is only whitespace", () => {
    expect(
      isChatDiscardableOnClose(pristineInputs({ liveDraft: draft("   ") })),
    ).toBe(true);
    expect(
      isChatDiscardableOnClose(pristineInputs({ storedDraft: draft("") })),
    ).toBe(true);
  });

  it("never discards a terminal tab, even when otherwise pristine", () => {
    expect(isChatDiscardableOnClose(pristineInputs({ kind: "terminal" }))).toBe(
      false,
    );
  });
});

describe("messageCountForChatClose", () => {
  it("keeps a used chat after its resident transcript payload was evicted", () => {
    expect(
      messageCountForChatClose({ messages: [], hasTranscript: true }),
    ).toBe(1);
  });

  it("keeps a genuinely pristine empty chat discardable", () => {
    expect(
      messageCountForChatClose({ messages: [], hasTranscript: false }),
    ).toBe(0);
  });
});

it("only considers unbound Local parent chats eligible for discard", () => {
  const local = { folder: "/repo", id: "empty" } as ChatThread;
  const cloud = { ...local, folder: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" };
  expect(canDiscardUnboundChat(local, undefined)).toBe(true);
  expect(canDiscardUnboundChat(local, { ...BLANK, executionId: "live" })).toBe(false);
  expect(canDiscardUnboundChat(local, { ...BLANK, status: "warming" })).toBe(false);
  expect(canDiscardUnboundChat({ ...local, parentChatId: "parent" }, undefined)).toBe(false);
  expect(canDiscardUnboundChat(cloud, undefined)).toBe(false);
});
