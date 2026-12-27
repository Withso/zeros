// Pasting a chip copied in one cloud workspace into another cloud workspace:
// the bytes live only in the source checkout, so the paste reads them from
// there and re-uploads them; the source path text is the fallback.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSchema, type Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Slice } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";

const files = vi.hoisted(() => ({
  read: vi.fn(),
  range: vi.fn(),
}));
vi.mock("@/renderer/platform/files", () => ({
  readWorkspaceFile: files.read,
  createWorkspaceMediaReader: () => files.range,
}));

import {
  clipboardPayload,
  placeCloudAttachmentTransfers,
  prepareClipboardPaste,
} from "../composer-editor/clipboard";
import { AttachmentNode } from "../composer-editor/nodes";
import { replacePastedPathWithAttachments } from "../composer-editor/use-composer-editor";
import { readCloudAttachmentFile } from "../cloud-attachment-copy";
import type { ComposerAttachment } from "../composer-attachments";

const ORG = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const source = { runtime: `cloud:${ORG}:${A}`, cwd: `cloud://${ORG}/${A}` };
const destination = { runtime: `cloud:${ORG}:${B}`, cwd: `cloud://${ORG}/${B}` };
const diskPath = ".context/attachments/record-1/shot.png";

const image: ComposerAttachment = {
  id: "att-1",
  contextAttachmentId: "record-1",
  name: "shot.png",
  mimeType: "image/png",
  kind: "image",
  size: 3,
  data: "",
  delivery: "reference",
  validation: { ok: true },
  diskPath,
  owner: source,
};
const slice = {
  content: [{
    type: "paragraph",
    content: [
      { type: "text", text: "see " },
      { type: "attachment", attrs: { attachmentId: "att-1", name: "shot.png", kind: "image" } },
      { type: "text", text: " now" },
    ],
  }],
  openStart: 1,
  openEnd: 1,
};
const pathText = `[${source.runtime}] ${source.cwd}/${diskPath}`;

beforeEach(() => {
  files.read.mockReset();
  files.range.mockReset();
});

describe("pasting into another cloud workspace", () => {
  it("pastes the source path and asks for a copy of the file", () => {
    const pasted = prepareClipboardPaste(clipboardPayload(slice, () => image, source), destination)!;
    expect(pasted.attachments).toEqual([]);
    expect(pasted.slice.content[0].content![1]).toEqual({ type: "text", text: pathText });
    expect(pasted.transfers).toEqual([
      { text: pathText, attachments: [expect.objectContaining({ contextAttachmentId: "record-1", diskPath, owner: source })] },
    ]);
  });

  it("keeps Local and same-workspace pastes unchanged", () => {
    const payload = clipboardPayload(slice, () => image, source);
    const local = prepareClipboardPaste(payload, { runtime: "local:host", cwd: "/repo" })!;
    expect(local.transfers).toEqual([]);
    expect(local.slice.content[0].content![1]).toEqual({ type: "text", text: pathText });
    const same = prepareClipboardPaste(payload, source)!;
    expect(same.transfers).toEqual([]);
    expect(same.attachments).toHaveLength(1);
    const fromLocal = prepareClipboardPaste(
      clipboardPayload(slice, () => ({ ...image, owner: undefined }), { runtime: "local:host", cwd: "/repo" }),
      destination,
    )!;
    expect(fromLocal.transfers).toEqual([]);
  });

  it("swaps the untouched path text for the copied chip, as its own step", () => {
    const schema = getSchema([Document, Paragraph, Text, AttachmentNode]);
    let state = EditorState.create({
      schema,
      doc: schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, [schema.text("hi ")])]),
    });
    state = state.apply(state.tr.setSelection(TextSelection.atEnd(state.doc)));
    const pasted = prepareClipboardPaste(clipboardPayload(slice, () => image, source), destination)!;
    const from = state.selection.from;
    const paste = state.tr.replaceSelection(Slice.fromJSON(schema, pasted.slice));
    state = state.apply(paste);
    const [placed] = placeCloudAttachmentTransfers(state.doc, paste.mapping.map(from, -1), pasted.transfers);
    expect(state.doc.textBetween(placed.from, placed.to)).toBe(pathText);

    const ed = {
      get state() { return state; },
      view: { dispatch: (tr: Transaction) => { state = state.apply(tr); } },
    } as unknown as Editor;
    const copy = { ...image, id: "att-copy", owner: undefined, diskPath: undefined };
    expect(replacePastedPathWithAttachments(ed, placed, [copy])).toBe(true);
    const nodes: string[] = [];
    state.doc.firstChild!.forEach(node => nodes.push(node.isText ? node.text! : `[${node.attrs.attachmentId}]`));
    expect(nodes).toEqual(["hi see ", "[att-copy]", " now"]);
    // Once the text has been edited, the copy no longer replaces it.
    expect(replacePastedPathWithAttachments(ed, placed, [copy])).toBe(false);
  });
});

describe("reading the source file", () => {
  const signal = new AbortController().signal;

  it("reads media through bounded range reads in the source workspace", async () => {
    files.read.mockResolvedValue({ kind: "image", path: diskPath, bytes: 3, media: { mimeType: "image/png", version: "v1" } });
    files.range.mockResolvedValue({ bytes: 3, base64: btoa("PNG") });
    const file = await readCloudAttachmentFile(image, signal);
    expect(files.read).toHaveBeenCalledWith(source.cwd, diskPath, { includeVideo: true, streamMedia: true });
    expect(files.range).toHaveBeenCalledWith({ path: diskPath, version: "v1", offset: 0, length: 3 });
    expect(file).toMatchObject({ name: "shot.png", type: "image/png", size: 3 });
    expect(await file.text()).toBe("PNG");
  });

  it("reads text content", async () => {
    files.read.mockResolvedValue({ kind: "text", path: "notes.md", bytes: 5, content: "hello" });
    const file = await readCloudAttachmentFile(
      { ...image, name: "notes.md", mimeType: "text/markdown", kind: "file", diskPath: ".context/attachments/record-1/notes.md" },
      signal,
    );
    expect(await file.text()).toBe("hello");
  });

  it("says why a file cannot be copied", async () => {
    files.read.mockRejectedValue(new Error("Cloud workspace access has not been confirmed for this account"));
    await expect(readCloudAttachmentFile(image, signal)).rejects.toThrow("access has not been confirmed");
    files.read.mockResolvedValue({ kind: "binary", path: diskPath, bytes: 9 });
    await expect(readCloudAttachmentFile(image, signal)).rejects.toThrow("can't be copied");
    files.read.mockResolvedValue({ kind: "error", path: diskPath, bytes: 0, error: "file no longer exists on disk" });
    await expect(readCloudAttachmentFile(image, signal)).rejects.toThrow("This file no longer exists on disk.");
  });

  it("never reads a forged path outside the attachment records", async () => {
    await expect(readCloudAttachmentFile({ ...image, diskPath: ".env" }, signal)).rejects.toThrow();
    expect(files.read).not.toHaveBeenCalled();
  });
});
