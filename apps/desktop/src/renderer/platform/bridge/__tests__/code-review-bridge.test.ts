import { afterEach, describe, expect, it, vi } from "vitest";
import { CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY } from "@zeros/protocol/code-review";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { setActiveBridge } from "../active-bridge";
import { createCodeReviewThread, deleteCodeReviewComment, editCodeReviewComment, listCodeReviewThreads, replyCodeReviewThread, setCodeReviewThreadResolved } from "../code-review-bridge";
import type { RuntimeClient } from "../ws-client";
import { cloudScopedId, cloudWorkspaceKey } from "../cloud-workspace-key";
import { WorkspaceRuntimeClient } from "../workspace-runtime-client";
import type { CodeReviewThread } from "@zeros/protocol/code-review";
import { codeReviewAvailable } from "../code-review-availability";

const thread: CodeReviewThread = {
  id: "thread-one", workspaceId: "A",
  anchor: { path: "example.ts", side: "new", startLine: 2, endLine: 3, revision: "original" },
  comments: [{ id: "comment-one", author: { id: "human:reviewer", name: "Reviewer", kind: "human" }, body: "Please review", createdAt: 1 }],
  resolved: false, version: 1, createdAt: 1, updatedAt: 1,
};
function bridgeFixture(result: unknown = thread) {
  const request = vi.fn(async (message: { op: string }) => ({
    type: "WORKSPACE_RESPONSE", op: message.op,
    result: message.op === "workspace.list" ? { workspaces: [{ id: "A", path: "/workspace/A", repoRoot: "/workspace/A" }] } : message.op === "codeReview.list" ? { workspaceId: "A", threads: [result] } : result,
  }));
  const bridge = { request, executionIdentity: { kind: "local", sidecar: "active" } } as unknown as RuntimeClient;
  setActiveBridge(bridge);
  return { request, bridge };
}
afterEach(() => setActiveBridge(null));
describe("review bridge exact-workspace contract", () => {
  it("requires the deletion capability on Local and rejects an acknowledgement for another discussion", async () => {
    const input = { workspaceId: "A", threadId: thread.id, commentId: thread.comments[0]!.id };
    const { bridge, request } = bridgeFixture({ ...input, threadId: "other", path: thread.anchor.path, thread: null });
    await expect(deleteCodeReviewComment(input)).rejects.toThrow(/unavailable/);
    expect(request).not.toHaveBeenCalled();
    bridge.supportsEngineCapability = capability => capability === "code-review-delete-v1";
    await expect(deleteCodeReviewComment(input)).rejects.toThrow(/another discussion/);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      op: "codeReview.deleteComment", params: { ...input, deletionAware: true },
    }), expect.anything());
  });
  it("asks for whole-file and edit support before editing or commenting on a whole file", async () => {
    const input = { workspaceId: "A", threadId: thread.id, commentId: thread.comments[0]!.id, body: "Edited" };
    const { bridge, request } = bridgeFixture({ ...thread, comments: [{ ...thread.comments[0]!, body: "Edited", editedAt: 2 }] });
    await expect(editCodeReviewComment(input)).rejects.toThrow(/unavailable/);
    await expect(createCodeReviewThread({ workspaceId: "A", anchor: { ...thread.anchor, scope: "file" }, body: "Whole file" })).rejects.toThrow(/unavailable/);
    expect(request).not.toHaveBeenCalled();
    bridge.supportsEngineCapability = capability => capability === "code-review-file-edit-v1";
    expect((await editCodeReviewComment(input)).comments[0]).toMatchObject({ body: "Edited", editedAt: 2 });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      op: "codeReview.editComment", params: { ...input, fileEditAware: true },
    }), expect.anything());
  });
  it("uses only the connected exact cloud peer after it advertises private review support", async () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const key = cloudWorkspaceKey(target), cloudThread = { ...thread, workspaceId: key };
    const request = vi.fn(), requestConnected = vi.fn(async (message: { op: string }) => ({ type: "WORKSPACE_RESPONSE", op: message.op,
      result: message.op === "codeReview.list" ? { workspaceId: key, threads: [cloudThread] } : cloudThread }));
    const supportsEngineCapability = vi.fn((capability: string, workspace: string) => capability === "code-review-v1" && workspace === key);
    setActiveBridge({ request, requestConnected, supportsEngineCapability, executionIdentity: { kind: "local", sidecar: "active" } } as unknown as RuntimeClient);
    expect(codeReviewAvailable({ cwd: key, workspaceId: key })).toBe(true);
    expect(await listCodeReviewThreads({ cwd: key, workspaceId: key })).toEqual({ workspaceId: key, threads: [cloudThread] });
    expect(await createCodeReviewThread({ cwd: key, workspaceId: key, anchor: thread.anchor, body: "Comment" })).toEqual(cloudThread);
    expect(request).not.toHaveBeenCalled();
    expect(requestConnected.mock.calls.map(([message]) => message.op)).toEqual(["codeReview.list", "codeReview.create"]);
    supportsEngineCapability.mockReturnValue(false);
    await expect(listCodeReviewThreads({ cwd: key, workspaceId: key })).rejects.toThrow(/unavailable|Open/);
    expect(requestConnected).toHaveBeenCalledTimes(2);
  });

  it("does not accept another cloud owner or a Local-looking identity beside a capable cloud folder", () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const key = cloudWorkspaceKey(target), other = cloudWorkspaceKey({ ...target, workspaceId: "33333333-3333-4333-8333-333333333333" });
    setActiveBridge({ supportsEngineCapability: () => true } as unknown as RuntimeClient);
    expect(codeReviewAvailable({ cwd: key, workspaceId: other })).toBe(false);
    expect(codeReviewAvailable({ cwd: key, workspaceId: "Local-owner" })).toBe(false);
    expect(codeReviewAvailable({ cwd: "/Local", workspaceId: key })).toBe(false);
  });

  it("has no private comments for a workspace on another computer, which keeps none", () => {
    const target = { hostId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" }, key = remoteWorkspaceKey(target);
    setActiveBridge({ supportsEngineCapability: () => true } as unknown as RuntimeClient);
    for (const capability of [undefined, CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY])
      for (const context of [{ cwd: key, workspaceId: key }, { cwd: key }, { workspaceId: key }, { cwd: `${key}/src` }])
        expect(codeReviewAvailable(context, capability), JSON.stringify([context, capability])).toBe(false);
    expect(codeReviewAvailable({ cwd: "/Local", workspaceId: "A" })).toBe(true);
  });

  it.each(["/personal/A", "/organization/A"])("keeps renderer placement context out of strict Local wires (%s)", async cwd => {
    const { request } = bridgeFixture();
    await listCodeReviewThreads({ cwd, workspaceId: "A" });
    await createCodeReviewThread({ cwd, workspaceId: "A", anchor: thread.anchor, body: "Comment" });
    await replyCodeReviewThread({ cwd, workspaceId: "A", threadId: thread.id, body: "Reply" });
    await setCodeReviewThreadResolved({ cwd, workspaceId: "A", threadId: thread.id, resolved: true, expectedVersion: 1 });
    expect(request.mock.calls.filter(([message]) => message.op.startsWith("codeReview."))).toHaveLength(4);
    for (const [message] of request.mock.calls) expect(message).not.toHaveProperty("params.cwd");
  });
  it("resolves cwd to the registered owner for list/create/reply/state requests", async () => {
    const { request } = bridgeFixture();
    expect((await listCodeReviewThreads({ workspaceId: "/workspace/A" })).threads).toEqual([thread]);
    expect(await createCodeReviewThread({ workspaceId: "/workspace/A", anchor: thread.anchor, body: "Please review", requestId: "request-one" })).toEqual(thread);
    await replyCodeReviewThread({ workspaceId: "A", threadId: thread.id, body: "Reply", requestId: "reply-one" });
    await setCodeReviewThreadResolved({ workspaceId: "A", threadId: thread.id, resolved: true, expectedVersion: 1, requestId: "resolve-one" });
    const calls = request.mock.calls.map(([message]) => message);
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ op: "codeReview.list", params: { workspaceId: "A" } }),
      expect.objectContaining({ op: "codeReview.create", params: { workspaceId: "A", anchor: thread.anchor, body: "Please review", requestId: "request-one" } }),
      expect.objectContaining({ op: "codeReview.reply", params: { workspaceId: "A", threadId: thread.id, body: "Reply", requestId: "reply-one" } }),
      expect.objectContaining({ op: "codeReview.setResolved", params: { workspaceId: "A", threadId: thread.id, resolved: true, expectedVersion: 1, requestId: "resolve-one" } }),
    ]));
  });
  it("rejects malformed or wrong-owner responses instead of confirming an empty/different snapshot", async () => {
    bridgeFixture({ ...thread, workspaceId: "B" });
    await expect(listCodeReviewThreads({ workspaceId: "A" })).rejects.toThrow(/another workspace/);
    await expect(createCodeReviewThread({ workspaceId: "A", anchor: thread.anchor, body: "Comment" })).rejects.toThrow(/another workspace/);
    bridgeFixture({});
    await expect(listCodeReviewThreads({ workspaceId: "A" })).rejects.toThrow();
  });
  it("preserves structured stale errors and refuses a mutation after a bridge replacement during resolution", async () => {
    const { bridge, request } = bridgeFixture();
    request.mockImplementationOnce(async () => {
      setActiveBridge(null);
      return { type: "WORKSPACE_RESPONSE", op: "workspace.list", result: { workspaces: [{ id: "A", path: "/workspace/A", repoRoot: "/workspace/A" }] } };
    });
    await expect(createCodeReviewThread({ workspaceId: "/workspace/A", anchor: thread.anchor, body: "Comment" })).rejects.toThrow(/connection changed/);
    expect(request).toHaveBeenCalledTimes(1);
    setActiveBridge(bridge);
    request.mockImplementationOnce(async () => ({ type: "WORKSPACE_ERROR", op: "codeReview.setResolved", code: "CODE_REVIEW_STALE", message: "Refresh the review thread" }) as never);
    await expect(setCodeReviewThreadResolved({ workspaceId: "A", threadId: thread.id, resolved: true, expectedVersion: 1 })).rejects.toMatchObject({ code: "CODE_REVIEW_STALE" });
  });
  it.each(["folder", "scoped id"])("rejects cloud %s before any workspace lookup or review request", async kind => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const workspaceId = kind === "folder" ? cloudWorkspaceKey(target) : cloudScopedId(target, "workspace");
    const { request } = bridgeFixture();
    await Promise.allSettled([
      listCodeReviewThreads({ workspaceId }), createCodeReviewThread({ workspaceId, anchor: thread.anchor, body: "Comment" }),
      replyCodeReviewThread({ workspaceId, threadId: thread.id, body: "Reply" }),
      setCodeReviewThreadResolved({ workspaceId, threadId: thread.id, resolved: true, expectedVersion: 1 }),
    ]);
    expect(request).not.toHaveBeenCalled();
  });
  it.each(["stopped", "connected"])("opens no cloud connection or timer for review while %s", async status => {
    vi.useFakeTimers();
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const open = vi.fn(async () => { throw new Error("Fixture must not open a peer"); });
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [{ id: cloudWorkspaceKey(target), status }], canAccess: () => true });
    setActiveBridge(client);
    try {
      await expect(listCodeReviewThreads({ workspaceId: cloudWorkspaceKey(target) })).rejects.toThrow();
      expect(open).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    } finally { client.dispose(); vi.useRealTimers(); }
  });
  it.each(["cloud://invalid", "cloud:invalid", "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:%xx"])("rejects cloud cwd %s even beside a Local-looking workspace id", async cwd => {
    const { request } = bridgeFixture();
    await expect(listCodeReviewThreads({ cwd, workspaceId: "A" })).rejects.toThrow(/unavailable/);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("review comments on one repository of a workspace of several", () => {
  it("keep each repository's threads apart: the project-folder path goes out, the repository's path comes back", async () => {
    const { publishCloudRepositoryLayouts } = await import("../cloud-repository-routing");
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const key = cloudWorkspaceKey(target), web = `${key}/web`, api = `${key}/api`;
    publishCloudRepositoryLayouts(new Map([[key, { repositories: [{ repository: "withso/api", folder: "api" }, { repository: "withso/web", folder: "web" }] }]]));
    const stored = (path: string, id: string) => ({ ...thread, id, workspaceId: key, anchor: { ...thread.anchor, path } });
    const requestConnected = vi.fn(async (message: { op: string; params: { anchor?: { path: string } } }) => ({ type: "WORKSPACE_RESPONSE", op: message.op,
      result: message.op === "codeReview.list" ? { workspaceId: key, threads: [stored("api/src/a.ts", "t-api"), stored("web/src/a.ts", "t-web")] }
        : stored(message.params.anchor?.path ?? "web/src/a.ts", "t-web") }));
    setActiveBridge({ request: vi.fn(), requestConnected, supportsEngineCapability: () => true, executionIdentity: { kind: "local", sidecar: "active" } } as unknown as RuntimeClient);
    const listed = await listCodeReviewThreads({ cwd: key, workspaceId: web });
    expect(listed.threads.map(row => [row.id, row.anchor.path])).toEqual([["t-web", "src/a.ts"]]);
    expect((await listCodeReviewThreads({ cwd: key, workspaceId: api })).threads.map(row => row.id)).toEqual(["t-api"]);
    const created = await createCodeReviewThread({ cwd: key, workspaceId: web, anchor: { ...thread.anchor, path: "src/a.ts" }, body: "Comment" });
    expect(created.anchor.path).toBe("src/a.ts");
    await listCodeReviewThreads({ cwd: key, workspaceId: web, path: "src/a.ts" });
    expect(requestConnected.mock.calls.map(([message]) => message.params)).toEqual([
      { workspaceId: key, deletionAware: true, fileEditAware: true }, { workspaceId: key, deletionAware: true, fileEditAware: true },
      { workspaceId: key, deletionAware: true, fileEditAware: true, anchor: { ...thread.anchor, path: "web/src/a.ts" }, body: "Comment" },
      { workspaceId: key, deletionAware: true, fileEditAware: true, path: "web/src/a.ts" },
    ]);
    // A thread from another repository is never answered as this one's.
    requestConnected.mockImplementationOnce(async message => ({ type: "WORKSPACE_RESPONSE", op: message.op, result: stored("api/src/a.ts", "t-api") }));
    await expect(replyCodeReviewThread({ cwd: key, workspaceId: web, threadId: "t-api", body: "Reply" })).rejects.toThrow(/another repository/);
    await expect(listCodeReviewThreads({ cwd: key, workspaceId: `${key}/docs` })).rejects.toThrow(/not one of the workspace's repositories/);
    publishCloudRepositoryLayouts(new Map());
  });
});
