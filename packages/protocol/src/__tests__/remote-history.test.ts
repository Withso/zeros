import { describe, expect, it } from "vitest";
import { remoteOperationCapability } from "../remote-host";
import { REMOTE_BASE_OPERATIONS, REMOTE_OPERATION_REVISIONS } from "../remote-operation-catalog";
import {
  answersHistoryPage, REMOTE_HISTORY_MAX_BYTES, REMOTE_HISTORY_READS, RemoteHistoryEventSchema, RemoteHistoryResultSchema,
  RemoteHistoryChangesResultSchema, RemoteHistoryRowSchema,
} from "../remote-history";

const chatId = "67ec66cc-c784-4f18-b629-5179c6d62004";
const cursor = "B".repeat(32);
const first = { msgId: "message-1", createdAt: 1, ord: 0, message: { kind: "text", role: "user", text: "Hello" } } as const;
const tool = { msgId: "tool-1", createdAt: 2, ord: 1, message: { kind: "tool", toolCallId: "call-1", title: "Plan",
  status: "completed", updatedAt: 3, turnId: first.msgId, todos: [{ content: "Check", status: "completed" }],
  questionStamp: { outcome: "answered", answers: [{ prompt: "Where?", value: "Here" }] } } };

describe("Local history served to another computer", () => {
  it("requires read and an advertised operation at revision one, never a new session capability", () => {
    for (const name of ["chats.history", "chats.historyChanges"]) {
      expect(remoteOperationCapability(name)).toBe("read");
      expect(REMOTE_BASE_OPERATIONS).not.toContain(name);
      expect(REMOTE_OPERATION_REVISIONS[name] ?? 1).toBe(1);
    }
    const page = REMOTE_HISTORY_READS["chats.history"];
    expect(page.safeParse({ chatId, beforeMsgId: first.msgId, limit: 200 }).success).toBe(true);
    for (const extra of [{ limit: 0 }, { limit: 201 }, { beforeMsgId: "" }, { path: "/tmp" }, { revision: 1 }])
      expect(page.safeParse({ chatId, limit: 20, ...extra }).success).toBe(false);
    expect(REMOTE_HISTORY_READS["chats.historyChanges"].safeParse({ chatId, since: cursor }).success).toBe(true);
    expect(REMOTE_HISTORY_READS["chats.historyChanges"].safeParse({ chatId, since: 5294 }).success).toBe(false);
  });

  it("allows only the panel's display fields, with no raw inputs, output, paths or attachment URLs", () => {
    expect(RemoteHistoryRowSchema.parse(tool)).toEqual(tool);
    for (const field of ["rawInput", "rawOutput", "diskPath", "thumbnailUri", "attachments", "rawPayload", "revision"])
      expect(RemoteHistoryRowSchema.safeParse({ ...tool, message: { ...tool.message, [field]: "private" } }).success).toBe(false);
    expect(RemoteHistoryRowSchema.safeParse({ ...tool, message: { ...tool.message, todos: [{ ...tool.message.todos[0], path: "private" }] } }).success).toBe(false);
    expect(RemoteHistoryRowSchema.safeParse({ ...tool, message: { kind: "omitted", turnId: first.msgId } }).success).toBe(true);
  });

  it("keeps a distinct earlier turn opening and a strictly ordered byte-bounded page", () => {
    const page = { chatId, rows: [tool], turnOpening: first, cursor, hasOlder: true };
    expect(RemoteHistoryResultSchema.parse(page)).toEqual(page);
    for (const extra of [{ rows: [tool, first] }, { rows: [tool, tool] }, { rows: [first] }, { rows: [] }, { revision: 19 }])
      expect(RemoteHistoryResultSchema.safeParse({ ...page, ...extra }).success).toBe(false);
    const rows = Array.from({ length: Math.ceil(REMOTE_HISTORY_MAX_BYTES / 90000) + 1 }, (_, i) => ({
      ...first, msgId: String(i), ord: i, message: { ...first.message, text: "界".repeat(30000) },
    }));
    expect(RemoteHistoryResultSchema.safeParse({ chatId, cursor, rows, hasOlder: false }).success).toBe(false);
  });

  it("accepts replacements in change order and a separate reset without disclosing global counters", () => {
    const change = { chatId, rows: [tool, first], cursor, more: true };
    expect(RemoteHistoryChangesResultSchema.parse(change)).toEqual(change);
    expect(RemoteHistoryChangesResultSchema.safeParse({ ...change, rows: [] }).success).toBe(false);
    expect(RemoteHistoryChangesResultSchema.safeParse({ chatId, reset: true }).success).toBe(true);
    expect(RemoteHistoryChangesResultSchema.safeParse({ chatId, reset: true, cursor }).success).toBe(false);
    const event = { kind: "history", workspaceId: chatId, chatId, cursor };
    expect(RemoteHistoryEventSchema.parse(event)).toEqual(event);
    expect(RemoteHistoryEventSchema.safeParse({ ...event, rev: 91 }).success).toBe(false);
  });
});

it("carries a relative file and edit, rejecting absolute, home and escaping locations", () => {
  const edit = { ...tool.message, locations: [{ path: "src/app.ts", line: 2 }],
    content: [{ type: "diff", path: "src/app.ts", oldText: "one", newText: "two" }] };
  const accepts = (fields: object) => RemoteHistoryRowSchema.safeParse({ ...tool, message: { ...edit, ...fields } }).success;
  expect(accepts({})).toBe(true);
  for (const path of ["../hidden", "/Users/test/private", "~/private", "file:///private", "C:\\private"]) {
    expect(accepts({ locations: [{ path }] })).toBe(false);
    expect(accepts({ content: [{ type: "diff", path, newText: "x" }] })).toBe(false);
  }
});

it("shows a screenshot by name and kind alone and accepts provider ids as opaque strings", () => {
  const id = "op/1\\two\n" + "x".repeat(1015);
  const attachment = { name: "screen.png", kind: "image" };
  const input = { ...first, msgId: id, message: { ...first.message, turnId: id, text: "", attachments: [attachment] } };
  expect(RemoteHistoryRowSchema.safeParse(input).success).toBe(true);
  expect(RemoteHistoryRowSchema.safeParse({ ...input, msgId: id + "x" }).success).toBe(false);
  for (const extra of [{ thumbnailUri: "file:///private" }, { content: "data" }, { diskPath: "x" }, { name: "/tmp/photo" }])
    expect(RemoteHistoryRowSchema.safeParse({ ...input, message: { ...input.message, attachments: [{ ...attachment, ...extra }] } }).success).toBe(false);
});

it("does not advance a reader on an older page and resets a missing page anchor", () => {
  const older = { chatId, rows: [first], hasOlder: false };
  expect(RemoteHistoryResultSchema.parse(older)).toEqual(older);
  const tail = { chatId, limit: 100 }, previous = { ...tail, beforeMsgId: "earlier" };
  expect(answersHistoryPage(tail, older)).toBe(false);
  expect(answersHistoryPage(previous, { ...older, cursor })).toBe(false);
  expect(answersHistoryPage(previous, older)).toBe(true);
  expect(answersHistoryPage(previous, { chatId, reset: true })).toBe(true);
  expect(answersHistoryPage(tail, { chatId, reset: true })).toBe(false);
  expect(RemoteHistoryResultSchema.parse({ chatId, reset: true })).toEqual({ chatId, reset: true });
});
