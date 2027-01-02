import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { editScope } from "../turn-reset-files";
import { BLANK, useSessionsStore } from "../sessions-store";
import { CHAT_NOTES } from "./helpers/chat-notes";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloudWorkspaceKey(target), cloudId = cloudScopedId(target, "chat");
const ast = ts.createSourceFile("agent-chat.tsx", readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let source = "";
(function collect(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "editAndResubmit" && node.initializer && ts.isCallExpression(node.initializer))
    source = node.initializer.arguments[0]!.getText(ast);
  ts.forEachChild(node, collect);
})(ast);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function harness(cwd = folder, selection: unknown = null, cloudSelection?: () => Promise<unknown[]>, elsewhere = false) {
  const chatId = isCloudWorkspace(cwd) ? cloudId : "local-chat";
  const messages = [{ id: "old", kind: "text" as const, role: "user" as const, text: "old", createdAt: 1 }];
  useSessionsStore.getState().setSession(chatId, { ...BLANK, cwd, messages });
  const undo = vi.fn(async () => ({ transcriptRestored: true })), hydrateChat = vi.fn(async () => {});
  const offerEditUndo = vi.fn(), triggerGitRefresh = vi.fn();
  const dispatch = vi.fn();
  const send = vi.fn(async (...args: unknown[]) => {
    const id = await (args[10] as () => Promise<string>)();
    dispatch(id);
    (args[5] as (sequence?: string) => void)(isCloudWorkspace(cwd) ? "42" : undefined);
  }), truncate = vi.fn(async (_args: unknown) => {}), toast = { error: vi.fn(), warning: vi.fn() };
  const encodeAttachments = vi.fn(async () => ({ blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [] }));
  const resend = vi.fn(async () => true);
  let current = true;
  const dispose = vi.fn();
  const context = { chatId, chatThread: { folder: cwd }, transcriptReadOnly: elsewhere, rewindable: elsewhere ? new Set(["old"]) : null, resendRemoteMessage: resend, useSessionsStore, isCloudWorkspace,
    crypto: { randomUUID: () => "replacement" }, ...CHAT_NOTES, warnResetFiles: vi.fn(), turnUndoReset: undo, session: { hydrateChat, cwd, agentId: "codex", status: "ready", sendPrompt: send }, encodeAttachments, toast,
    trackCloudChatMutation: () => ({ isCurrent: () => current, dispose }),
    triggerGitRefresh, recordWorkspaceActivity: vi.fn(), reportSkippedAttachments: vi.fn(), toMessageSegments: () => [],
    turnReset: async (args: unknown) => {
      await truncate(args);
      return { truncated: 1, resetId: "reset", replacementId: "replacement", skipped: [], conflicts: [], applied: [{ path: "file.ts", result: "restored" }] };
    }, setEditingMessageId: vi.fn(), editScope, offerEditUndo, invalidateTurnRows: vi.fn(), pendingSendScrollCountRef: { current: 0 },
    cloudFrameCaptureRef: { current: () => cloudSelection },
    designFrameCaptureRef: { current: () => selection }, capabilitiesBridgeRef: { current: {} },
    prepareDesignFrameAttachments: vi.fn(async () => [{ id: "att-design-context-now", name: "design-now.md", mimeType: "text/markdown", kind: "text" }]) };
  const edit = vm.runInNewContext(ts.transpileModule(`(${source})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context) as (id: string, text: string, attachments: unknown[], segments?: unknown[], reset?: boolean) => Promise<unknown>;
  return { chatId, dispatch, undo, hydrateChat, offerEditUndo, triggerGitRefresh, edit: (text = "edited", attachments: unknown[] = [], reset?: boolean) => edit("old", text, attachments, undefined, reset), resend, send, truncate, toast, encodeAttachments, dispose, prepare: context.prepareDesignFrameAttachments,
    retire: () => { current = false; }, rows: () => useSessionsStore.getState().sessions[chatId]?.messages, messages };
}
beforeEach(() => useSessionsStore.getState().clearAll());

it.each(["CLOUD_V2_UNSUPPORTED", "bridge closed", "request timed out"])("retains the cloud transcript and never sends after an uncertain/refused truncate: %s", async reason => {
  const h = harness(); h.truncate.mockRejectedValueOnce(new Error(reason));
  await h.edit();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.rows()).toEqual(h.messages);
  expect(h.toast.error).toHaveBeenCalled();
});

it.each([folder, "/personal/repo", "/organization/repo"])("sends once only after confirmed history truncation in %s", async cwd => {
  const h = harness(cwd), held = deferred<void>();
  h.truncate.mockImplementationOnce(() => held.promise);
  const edit = h.edit(); await vi.waitFor(() => expect(h.truncate).toHaveBeenCalledOnce());
  expect(h.dispatch).not.toHaveBeenCalled();
  held.resolve(); await edit;
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.rows()?.map(row => row.id)).toEqual(["replacement"]);
});

it.each(["attachments", "truncate"])("does not send or mutate a replacement owner after a held %s boundary", async boundary => {
  const h = harness(), held = deferred<void>(), ready = deferred<void>();
  if (boundary === "attachments") h.encodeAttachments.mockImplementationOnce(async () => {
    ready.resolve(); await held.promise; return { blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [] };
  });
  else h.truncate.mockImplementationOnce(async () => { ready.resolve(); await held.promise; });
  const edit = h.edit(); await ready.promise; h.retire(); held.resolve(); await edit;
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.rows()).toEqual(h.messages);
  if (boundary === "attachments") expect(h.truncate).not.toHaveBeenCalled();
});

it.each([["/personal/repo", 1], [folder, 0]] as const)("takes Design context from the canvas visible at edit submission in %s", async (cwd, attached) => {
  const h = harness(cwd, { workspaceId: "w", directoryId: "d", frame: "start/now.html", intent: "design" });
  await h.edit();
  expect(h.prepare).toHaveBeenCalledTimes(attached);
  expect((h.encodeAttachments.mock.calls[0] as unknown[] | undefined)?.[0]).toHaveLength(attached);
});

it("binds a Cloud resubmission to the selected VM context before truncation", async () => {
  const attachment = { id: "att-design-context-now", name: "design-selection.md", mimeType: "text/plain", kind: "text" };
  const h = harness(folder, null, async () => [attachment]);
  await h.edit();
  expect(h.prepare).not.toHaveBeenCalled();
  expect(h.encodeAttachments).toHaveBeenCalledWith([attachment], expect.objectContaining({ cwd: folder }));
  expect(h.send).toHaveBeenCalledOnce();
});

it("sends an edit in a chat on another computer to that computer alone, and keeps the chat until it took it", async () => {
  const h = harness("/another/computer", null, undefined, true);
  expect(await h.edit("  ")).toBe(false);
  expect(h.resend).not.toHaveBeenCalled();
  h.resend.mockRejectedValueOnce(new Error("gone"));
  await expect(h.edit()).rejects.toThrow("gone");
  // One of its files can't go.
  h.resend.mockResolvedValueOnce(false);
  expect(await h.edit()).toBe(false);
  expect(h.rows()).toEqual(h.messages);
  // A file can go without a word.
  const files = [{ id: "file" }];
  await h.edit("  ", files);
  expect(h.resend).toHaveBeenLastCalledWith("local-chat", "old", "", files);
  await h.edit(" edited ");
  expect(h.resend).toHaveBeenLastCalledWith("local-chat", "old", "edited", []);
  expect([h.rows(), h.truncate.mock.calls.length, h.send.mock.calls.length]).toEqual([[], 0, 0]);
});

it.each(["/personal/repo", folder])("uses a confirmed transcript reset for a last-message edit in %s", async cwd => {
  const h = harness(cwd);
  await h.edit();
  expect(h.truncate).toHaveBeenCalledWith(expect.objectContaining({ mode: cwd === folder ? "prepareEdit" : "transcriptOnly", turnId: "old", lastMsgId: "old" }));
  expect(h.send).toHaveBeenCalledOnce();
});

it("retains the local edit when the engine cannot confirm the cut", async () => {
  const h = harness("/personal/repo");
  h.truncate.mockRejectedValueOnce(new Error("offline"));
  expect(await h.edit()).toBe(false);
  expect(h.rows()).toEqual(h.messages);
  expect(h.dispatch).not.toHaveBeenCalled();
});

it.each([false, true])("offers Undo only after acceptance and respects the file choice (%s)", async reset => {
  const h = harness();
  useSessionsStore.getState().patchSession(h.chatId, { messages: [...h.messages, { ...h.messages[0], id: "later" }] });
  await h.edit("new", [], reset);
  expect(h.truncate).toHaveBeenCalledWith(expect.objectContaining({ mode: "prepareEdit", files: reset, lastMsgId: "later" }));
  expect(h.dispatch).toHaveBeenCalledWith("replacement");
  if (reset) expect(h.triggerGitRefresh).toHaveBeenCalledExactlyOnceWith(folder);
  else expect(h.triggerGitRefresh).not.toHaveBeenCalled();
  expect(h.offerEditUndo).toHaveBeenCalledWith(h.chatId, folder, "reset", "replacement", 1, expect.any(Function), "42");
});

it.each([folder, "/personal/repo"])("leaves history intact when sending fails before admission in %s", async cwd => {
  const h = harness(cwd);
  h.send.mockRejectedValueOnce(new Error("refused"));
  expect(await h.edit()).toBe(false);
  expect(h.truncate).not.toHaveBeenCalled();
  expect(h.undo).not.toHaveBeenCalled();
  expect(h.rows()).toEqual(h.messages);
  expect(h.toast.error).toHaveBeenCalled();
});

it("leaves a refused cloud submission and waiting messages in place", async () => {
  const h = harness();
  const rows = [...h.messages, { ...h.messages[0], id: "waiting", queued: true }];
  useSessionsStore.getState().patchSession(h.chatId, { messages: rows });
  h.send.mockImplementationOnce(async (...args) => { await (args[10] as () => Promise<string>)(); });
  expect(await h.edit()).toBe(false);
  expect(h.rows()).toEqual(rows);
  expect(h.undo).not.toHaveBeenCalled();
});

it("reports a failed file rollback with the existing Undo error", async () => {
  const h = harness("/personal/repo");
  h.truncate.mockRejectedValueOnce(new Error("Couldn’t undo the reset"));
  expect(await h.edit()).toBe(false);
  expect(h.toast.error).toHaveBeenCalledWith("Couldn’t undo the reset");
});

it("keeps waiting messages when accepting an edit", async () => {
  const h = harness("/personal/repo");
  useSessionsStore.getState().patchSession(h.chatId, { messages: [...h.messages, { ...h.messages[0], id: "waiting", queued: true }] });
  await h.edit();
  expect(h.rows()?.map(row => row.id)).toEqual(["replacement", "waiting"]);
});
