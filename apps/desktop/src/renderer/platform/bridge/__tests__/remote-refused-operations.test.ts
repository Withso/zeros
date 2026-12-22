import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { codeReviewCacheKey } from "../../../features/code-review/review-cache";
import { loadCodeReview } from "../../../features/code-review/use-code-review";
import { dbDeleteChat } from "../../../features/agent/agent-history-client";
import { WorkbenchStatusSources } from "../../../shell/workbench/tab-status-model";
import { setActiveBridge } from "../active-bridge";
import * as review from "../code-review-bridge";
import { RemoteHostBridge } from "../remote-host-bridge";
import { setRemoteRouter } from "../remote-router";
import * as bridge from "../workspace-bridge";
import { WorkspaceRuntimeClient } from "../workspace-runtime-client";
import { RuntimeClient } from "../ws-client";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WS = "22222222-2222-4222-8222-222222222222", TURN = "44444444-4444-4444-8444-444444444444";
const KEY = remoteWorkspaceKey({ hostId: HOST, workspaceId: WS }), CHAT = remoteScopedId({ hostId: HOST, workspaceId: WS }, TURN);
const REASON = "This isn't available in a workspace on another computer yet.";
const at = { workspaceId: KEY, cwd: KEY }, comment = { ...at, threadId: TURN, commentId: TURN };
const anchor = { scope: "line", path: "a.ts", side: "additions", startLine: 1, endLine: 1, lineText: "x" };

let client: WorkspaceRuntimeClient;
/** Nothing here may reach this Mac's engine or its native commands, even beside a Local workspace with the same id. */
const local = { request: vi.fn(), send: vi.fn(), native: vi.fn(async () => ({})), host: vi.fn(async () => ({ ok: true })) };
beforeEach(() => {
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(local.request);
  vi.spyOn(RuntimeClient.prototype, "requestConnected").mockImplementation(local.request);
  vi.spyOn(RuntimeClient.prototype, "send").mockImplementation(local.send);
  vi.stubGlobal("window", { __ZEROS_NATIVE__: { invoke: local.native, on: () => () => {} } });
  client = new WorkspaceRuntimeClient({ open: async () => { throw new Error("no Cloud"); }, workspaces: () => [{ id: WS, path: "/repo", repoRoot: "/repo" }] as never });
  setActiveBridge(client);
});
afterEach(() => { setActiveBridge(null); setRemoteRouter(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const spy of Object.values(local)) spy.mockClear(); });

const OPERATIONS: Array<[string, () => Promise<unknown>]> = [
  ["turns.list", () => bridge.bridgeTurnsList(client, KEY)],
  ["turns.commits", () => bridge.bridgeTurnsCommits(client, KEY, ["a".repeat(40)])],
  ["turns.get", () => bridge.bridgeTurnsGet(client, CHAT, TURN)],
  ["turns.diff", () => bridge.bridgeTurnsDiff(client, { chatId: CHAT, turnId: TURN })],
  ["turns.reset", () => bridge.bridgeTurnsReset(client, { chatId: CHAT, turnId: TURN })],
  ["turns.undoReset", () => bridge.bridgeTurnsUndoReset(client, { resetId: CHAT })],
  ["codeReview.list", () => review.listCodeReviewThreads(at as never)],
  ["codeReview.list, as the panel loads it", () => loadCodeReview(codeReviewCacheKey(KEY, KEY))],
  ["codeReview.create", () => review.createCodeReviewThread({ ...at, anchor, body: "x" } as never)],
  ["codeReview.reply", () => review.replyCodeReviewThread({ ...comment, body: "x" } as never)],
  ["codeReview.setResolved", () => review.setCodeReviewThreadResolved({ ...comment, resolved: true } as never)],
  ["codeReview.editComment", () => review.editCodeReviewComment({ ...comment, body: "x" } as never)],
  ["codeReview.deleteComment", () => review.deleteCodeReviewComment(comment as never)],
  ["chats.delete", () => dbDeleteChat(CHAT)],
  ["workspace.delete", () => bridge.bridgeWorkspaceDelete(client, { workspaceId: KEY, includeBranch: true })],
  ["workspace.deleteMissing", () => bridge.bridgeWorkspaceDelete(client, { workspaceId: KEY, includeBranch: false, missingOnly: true })],
  ["workspace.deleteSnapshot", () => bridge.bridgeWorkspaceDeleteSnapshot(client, { workspaceId: KEY, archiveSnapshot: "s", archivedAt: 1 })],
  ["attachment.write", () => bridge.bridgeAttachmentWrite(client, KEY, { chatId: CHAT, attachmentId: TURN, base64: "eA==", mimeType: "image/png", filename: "a.png" })],
];

describe("what a workspace on another computer doesn't have yet", () => {
  it.each(OPERATIONS)("says so before anything is sent, on the other computer or this one: %s", async (_name, run) => {
    for (const connected of [true, false]) {
      const host = { hostId: HOST, connected, pairing: "p", grant: { repositories: { web: ["read", "edit", "run-agent"] } } };
      const remote = new RemoteHostBridge({ active: () => true, commands: new Proxy({}, { get: () => local.host }) as never });
      remote.apply({ kind: "hosts", enabled: true, hosts: [host as never] });
      setRemoteRouter(remote);
      await expect(run()).rejects.toMatchObject({ code: "REMOTE_UNSUPPORTED", message: REASON });
    }
    for (const spy of Object.values(local)) expect(spy).not.toHaveBeenCalled();
  });

  it.each(OPERATIONS)("still never reaches this Mac once the feature is off: %s", async (_name, run) => {
    await expect(run()).rejects.toThrow();
    for (const spy of [local.request, local.send, local.native]) expect(spy).not.toHaveBeenCalled();
  });

  it.each([Object.assign(new Error(REASON), { code: "REMOTE_UNSUPPORTED" }), REASON])("shows as a plain note in its own tab, with nothing to retry, and as nothing beside other content: %s", error => {
    const own = new WorkbenchStatusSources(), beside = new WorkbenchStatusSources();
    own.update("read", { primary: true, error } as never);
    expect(own.snapshot()).toMatchObject({ failure: null, notice: { tone: "neutral", message: REASON } });
    beside.update("files", { primary: true, hasContent: true } as never);
    beside.update("turns", { error } as never);
    expect(beside.snapshot()).toMatchObject({ failure: null, notice: null });
  });
});
