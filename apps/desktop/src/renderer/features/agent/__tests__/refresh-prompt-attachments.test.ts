import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTextMessageAttachment } from "@zeros/protocol/agent-messages";
const write = vi.hoisted(() => vi.fn());
vi.mock("../agent-history-client", () => ({
  createContextAttachmentWriter: () => write,
}));
import {
  fileAttachmentReference,
  resetFileAttachmentTransfersForTests,
} from "../file-attachment-transfer";
import {
  refreshPromptAttachments,
  replaceAutomaticDesignFrameAttachments,
  type PromptAttachments,
} from "../refresh-prompt-attachments";

const cwd = "/repo";
const original = (
  id: string,
  kind: "image" | "file",
): AgentTextMessageAttachment => ({
  name: kind === "image" ? "photo.png" : "notes.pdf",
  kind,
  mimeType: kind === "image" ? "image/png" : "application/pdf",
  attachmentId: id,
  delivery: "reference",
  size: 10,
  diskPath: `.context/local/attachments/${id}/${kind === "image" ? "photo.png" : "notes.pdf"}`,
});
const block = (a: AgentTextMessageAttachment) => ({
  type: "text" as const,
  text: fileAttachmentReference(a.name, {
    absolutePath: `${cwd}/${a.diskPath}`,
    relativePath: a.diskPath!,
    mimeType: a.mimeType,
    bytes: a.size!,
  }),
});
const context = { cwd, chatId: "chat", supportsImage: false };

beforeEach(() => {
  resetFileAttachmentTransfersForTests();
  write.mockReset().mockImplementation(async (args) => ({
    relativePath: args.diskPath.replace("/local/", "/shared/"),
    absolutePath: `${cwd}/${args.diskPath.replace("/local/", "/shared/")}`,
    mimeType: args.mimeType,
    bytes: 12,
    skipped: true,
  }));
});

describe("attachment references at dispatch", () => {
  it("replaces automatic Design context while preserving files and hidden context", () => {
    const file = original("file", "file");
    const oldFrame = original("att-design-context-old", "file");
    const newFrame = original("att-design-context-new", "file");
    const extra = { type: "text" as const, text: "Additional context" };
    const result = replaceAutomaticDesignFrameAttachments({
      attachments: [block(oldFrame), extra, block(file)],
      bubbleAttachments: [oldFrame, file],
      segments: [{ type: "attachment", ...oldFrame }, { type: "attachment", ...file }],
    }, { attachments: [block(newFrame)], bubbleAttachments: [newFrame], segments: [{ type: "attachment", ...newFrame }] });
    expect(result.attachments).toEqual([extra, block(file), block(newFrame)]);
    expect(result.bubbleAttachments).toEqual([file, newFrame]);
    expect(result.segments).toEqual([{ type: "attachment", ...file }, { type: "attachment", ...newFrame }]);
    const inactive = replaceAutomaticDesignFrameAttachments(result, {});
    expect(inactive.bubbleAttachments).toEqual([file]);
    expect(inactive.attachments).toEqual([extra, block(file)]);
  });
  it("keeps a queued message's own text when Send now adds Design context to a payload without segments", () => {
    const frame = original("att-design-context-new", "file");
    const result = replaceAutomaticDesignFrameAttachments(
      { attachments: [{ type: "text", text: "Create a PR" }] },
      { attachments: [block(frame)], bubbleAttachments: [frame], segments: [{ type: "attachment", ...frame }] },
    );
    // Without segments the bubble renders its display text and the flat attachment list.
    expect(result.segments).toBeUndefined();
    expect(result.bubbleAttachments).toEqual([frame]);
    expect(result.attachments).toEqual([{ type: "text", text: "Create a PR" }, block(frame)]);
  });
  it("retains the Design destination when re-encoding a queued reference", async () => {
    const designFrame = { workspaceId: "w", directoryId: "d", pageId: "start", frameId: "welcome",
      frame: "start/welcome.html", nodeId: "heading", label: "Welcome / Heading", pageTitle: "Start here" };
    const file = { ...original("att-design-context-1", "file"), designFrame };
    const refreshed = await refreshPromptAttachments({ attachments: [block(file)], bubbleAttachments: [file],
      segments: [{ type: "attachment", ...file }] }, context);
    expect(refreshed.segments?.[0]).toMatchObject({ designFrame });
    expect(refreshed.bubbleAttachments?.[0]).toMatchObject({ designFrame });
  });
  it("refreshes image and file paths plus segment metadata while retaining other context blocks", async () => {
    const a = original("one", "image");
    const b = original("two", "file");
    const extra = { type: "text" as const, text: "Additional context" };
    const payload: PromptAttachments = {
      attachments: [block(a), extra, block(b)],
      bubbleAttachments: [a, b],
      segments: [
        { type: "text", text: "Look" },
        { type: "attachment", ...a },
        { type: "attachment", ...b },
      ],
    };
    const result = await refreshPromptAttachments(payload, context);
    expect(
      write.mock.calls.every(
        ([args]) => args.resolve === true && args.base64 === "",
      ),
    ).toBe(true);
    expect(write.mock.calls.map(([args]) => args.diskPath)).toEqual([
      a.diskPath,
      b.diskPath,
    ]);
    expect(result.attachments?.[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("/shared/attachments/one/photo.png"),
    });
    expect(result.attachments?.[2]).toMatchObject({
      type: "text",
      text: expect.stringContaining("/shared/attachments/two/notes.pdf"),
    });
    expect(result.attachments?.[1]).toBe(extra);
    expect(result.bubbleAttachments?.[0]).toMatchObject({
      diskPath: a.diskPath!.replace("/local/", "/shared/"),
      size: 12,
    });
    expect(result.segments?.[1]).toMatchObject({
      type: "attachment",
      diskPath: a.diskPath!.replace("/local/", "/shared/"),
      size: 12,
    });
    expect(payload.attachments?.[0]).toEqual(block(a));
  });
  it("rejects a missing file without returning a partial payload", async () => {
    const a = original("one", "file");
    write.mockRejectedValue(new Error("The saved attachment is not available"));
    await expect(
      refreshPromptAttachments(
        { attachments: [block(a)], bubbleAttachments: [a] },
        context,
      ),
    ).rejects.toThrow(/not available/);
  });
  it("leaves messages without file references untouched", async () => {
    const payload = {
      attachments: [{ type: "text" as const, text: "context" }],
    };
    expect(await refreshPromptAttachments(payload, context)).toBe(payload);
    expect(write).not.toHaveBeenCalled();
  });
  it("rejects mismatched wire blocks instead of silently dropping an attachment", async () => {
    await expect(
      refreshPromptAttachments(
        { attachments: [], bubbleAttachments: [original("one", "file")] },
        context,
      ),
    ).rejects.toThrow(/incomplete/);
  });
});
