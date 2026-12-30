import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { contextAttachmentPath } from "@zeros/protocol/attachment-policy";
import { RemoteCheckoutPathSchema } from "@zeros/protocol/remote-operation-catalog";
import { answersAttachment, attachmentFileName, ATTACHMENT_CHANGES, ATTACHMENT_LIMITS, ATTACHMENT_READS, AttachmentIdsSchema } from "../../../../shared/remote-attachment-contract";

const file = (change: Record<string, unknown> = {}) => ({
  attachmentId: randomUUID(), name: "plan.png", mimeType: "image/png", size: 3, digest: "a".repeat(64), offset: 0, encoding: "base64", base64: "AAAA", ...change,
});
const attach = (change?: Record<string, unknown>) => ATTACHMENT_CHANGES["chats.attach"].params.safeParse(file(change)).success;

describe("files for a chat on another computer", () => {
  it("takes a file in pieces that stay inside its size, and asks for room with none", () => {
    expect(attach()).toBe(true);
    expect(attach({ base64: "" })).toBe(true);
    expect(attach({ size: 0, base64: "" })).toBe(true);
    expect(attach({ offset: 1 })).toBe(false);
    expect(attach({ size: 2 })).toBe(false);
    expect(attach({ size: 10, offset: 7 })).toBe(true);
    expect(attach({ size: 10, offset: 8 })).toBe(false);
    expect(attach({ base64: "AAB" })).toBe(false);
    expect(attach({ size: ATTACHMENT_LIMITS.fileBytes })).toBe(true);
    expect(attach({ size: ATTACHMENT_LIMITS.fileBytes + 1 })).toBe(false);
  });

  it.each([
    "", "a/b.png", "a\\b.png", "a\u0000.png", "a\nb.png", "a\u007f.png", "in\u202egnp.exe.txt", "\ud800.png", "x".repeat(256), ".", "..",
  ])("refuses %j as the name it shows", name => { expect(attach({ name })).toBe(false); });

  it.each(["Übersicht 2026.pdf", "日本語.png", "a:b.txt", "con.txt", ".env.example", "x".repeat(255)])("shows %j as it is", name => {
    expect(attach({ name })).toBe(true);
  });

  it("refuses what Local refuses to attach", () => {
    expect(attach({ name: "tool.exe", mimeType: "application/octet-stream" })).toBe(false);
    expect(attach({ name: "all.zip", mimeType: "application/zip" })).toBe(false);
    expect(attach({ mimeType: "image/png; x=1" })).toBe(false);
    expect(attach({ mimeType: "png" })).toBe(false);
  });

  it.each([
    ["plan.png", "plan.png"], ["Übersicht 2026.pdf", "_bersicht_2026.pdf"], ["a:b.txt", "a_b.txt"],
    ["con.txt", "_con.txt"], ["LPT1", "_LPT1"], ["aux", "_aux"], ["nul.tar.md", "_nul.tar.md"],
    ["notes. . .", "notes._._"], ["name...", "name"], [".git", "_.git"], [".zeros", "_.zeros"], [".gitignore", "_.gitignore"], [".GitIgnore", "_.GitIgnore"], ["my.gitignore", "my.gitignore"], ["...", "attachment"],
  ])("keeps %j on the disk as %j", (name, kept) => { expect(attachmentFileName(name)).toBe(kept); });

  it("gives every name a path that each computer takes", () => {
    const id = randomUUID();
    for (const name of ["x".repeat(255), "日本語.png", "\u{1F600}.txt", "a".repeat(90) + ".jpeg", "COM9.x.y", "git~1", "e\u0301.md", " ", "-rf", "$(id).txt", "'\".txt"]) {
      const kept = attachmentFileName(name);
      expect(RemoteCheckoutPathSchema.safeParse(contextAttachmentPath(id, kept)).success, name).toBe(true);
      expect(kept, name).toMatch(/^[A-Za-z0-9._-]{1,81}$/);
    }
  });

  it("names a message's files once each", () => {
    const [one, two] = [randomUUID(), randomUUID()];
    // None at all: a waiting message that had some is to go without them.
    for (const ids of [[], [one, two]]) expect(AttachmentIdsSchema.safeParse(ids).success).toBe(true);
    for (const ids of [[one, one], [one.toUpperCase()], Array.from({ length: ATTACHMENT_LIMITS.perMessage + 1 }, () => randomUUID())])
      expect(AttachmentIdsSchema.safeParse(ids).success).toBe(false);
  });

  it("knows an answer that belongs to another question", () => {
    const { attachmentId, ...rest } = file({ size: 10, offset: 3 }), piece = { attachmentId, ...rest }, other = randomUUID();
    const taken = (answer: object) => answersAttachment.piece(piece, { attachmentId, ...answer });
    expect([taken({ state: "receiving", received: 6 }), taken({ state: "receiving", received: 9 }), taken({ state: "restart" }), taken({ state: "attached" })]).toEqual([true, true, true, true]);
    expect([taken({ state: "receiving", received: 5 }), taken({ state: "receiving", received: 10 }), taken({ state: "attached", attachmentId: other })]).toEqual([false, false, false]);
    const [one, two] = [randomUUID(), randomUUID()], listed = (...ids: string[]) => answersAttachment.files({ operationIds: [one, two] }, { messages: ids.map(operationId => ({ operationId, files: [] })) });
    expect([listed(), listed(two), listed(one, two), listed(one, one), listed(other)]).toEqual([true, true, true, false, false]);
    const read = (change: object) => answersAttachment.read({ attachmentId, offset: 2, maxBytes: 3 }, { attachmentId, offset: 2, size: 9, base64: "AAAA", ...change });
    expect([read({}), read({ size: 5 }), read({ size: 2, base64: "" })]).toEqual([true, true, true]);
    expect([read({ base64: "AAA=" }), read({ size: 4 }), read({ offset: 3 }), read({ attachmentId: other }), read({ size: 1, base64: "" })]).toEqual([false, false, false, false, false]);
  });

  it("answers a read with no host path", () => {
    const operationId = randomUUID(), { attachmentId, name, mimeType, size } = file();
    const files = [{ attachmentId, name, mimeType, size }];
    const result = ATTACHMENT_READS["chats.attachments"].result;
    expect(result.safeParse({ messages: [{ operationId, files }] }).success).toBe(true);
    expect(result.safeParse({ messages: [{ operationId, files: [{ ...files[0], path: "/home/x" }] }] }).success).toBe(false);
  });
});
