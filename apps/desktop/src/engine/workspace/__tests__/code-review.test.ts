import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodeReviewThread, CodeReviewListResult } from "@zeros/protocol/code-review";
import { WorkspaceService, LOCAL_MAIN_WORKSPACE_ID } from "../service";
import { closeState, setStateRootForTesting } from "../../git";
import { insertWorkspace, setWorkspaceRemoteRestricted } from "../../git/state";
import type { Workspace } from "../../git/types";
import { closeZerosDb } from "../../db/database";
import { upsertRepoByRoot } from "../../db/projects";
import { CodeReviewAgentTools } from "../../agents/code-review-tools";
import { codeReviewHumanActor } from "../../code-review/actors";
import { codeReviewStore } from "../../db/code-review";
import { dbChangedIncludesOriginator, dbChangedKinds } from "../change-events";

const anchor = { path: "example.ts", side: "file" as const, startLine: 1, endLine: 1, revision: "sha256:original" };
const humanIdentity = { userId: "11111111-1111-4111-8111-111111111111", deviceId: "22222222-2222-4222-8222-222222222222" };
describe("workspace code review routes and trusted attribution", () => {
  let directory: string;
  let root: string;
  let service: WorkspaceService;
  let template: Workspace;
  beforeEach(async () => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-code-review-routes-")));
    root = path.join(directory, "repo");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "example.ts"), "original\n");
    setStateRootForTesting(path.join(directory, "state"));
    service = new WorkspaceService(root);
    const result = await service.handle("workspace.list") as { workspaces: Workspace[] };
    template = result.workspaces.find((workspace) => workspace.id === LOCAL_MAIN_WORKSPACE_ID)!;
  });
  afterEach(() => { closeState(); setStateRootForTesting(null); fs.rmSync(directory, { recursive: true, force: true }); });
  const create = (workspaceId = LOCAL_MAIN_WORKSPACE_ID) => ({ workspaceId, anchor, body: "Review this line" });

  it("stores durable local human identity and source-neutral threads including Design anchors", async () => {
    const thread = await service.handle("codeReview.create", create()) as CodeReviewThread;
    const actor = codeReviewHumanActor();
    expect(thread.comments[0]!.author).toEqual(actor);
    expect(actor).toMatchObject({ kind: "human" });
    expect(actor.name).toMatch(/^Local reviewer [A-F0-9]{8}$/);
    fs.mkdirSync(path.join(root, "design"));
    fs.writeFileSync(path.join(root, "design", "design.toml"), '[design]\nname="Example"\n');
    fs.writeFileSync(path.join(root, "design", "page.html"), "<p>original</p>\n");
    const design = await service.handle("codeReview.create", { ...create(), anchor: { ...anchor, path: "design/page.html" } }) as CodeReviewThread;
    expect(design.comments[0]!.author).toEqual(actor);
    closeZerosDb();
    service = new WorkspaceService(root);
    const result = await service.handle("codeReview.list", { workspaceId: LOCAL_MAIN_WORKSPACE_ID }) as CodeReviewListResult;
    expect(result.threads.map((entry) => entry.id)).toContain(thread.id);
    expect(codeReviewHumanActor()).toEqual(actor);
    expect(fs.readFileSync(path.join(root, "example.ts"), "utf8")).toBe("original\n");
    expect(fs.readFileSync(path.join(root, "design", "page.html"), "utf8")).toBe("<p>original</p>\n");
    expect(fs.existsSync(path.join(root, "design", "canvas.json"))).toBe(false);
  });

  it("rejects spoofed authors and unauthenticated remote writes", async () => {
    const options = { remote: true, reviewUserId: humanIdentity.userId };
    const target = path.join(root, "managed"); fs.mkdirSync(target);
    insertWorkspace({ ...template, id: "managed", path: target, repoRoot: root });
    for (const field of ["actor", "author", "userId", "reviewUserId"]) {
      await expect(service.handle("codeReview.create", { ...create("managed"), [field]: "forged" }, options)).rejects.toMatchObject({ code: "CODE_REVIEW_INVALID" });
    }
    await expect(service.handle("codeReview.create", create("managed"), { remote: true })).rejects.toMatchObject({ code: "CODE_REVIEW_AUTHORITY_REJECTED" });
  });

  it("uses trusted display names, distinct stable human fallbacks and exact viewer attribution", async () => {
    const first = await service.handle("codeReview.create", create(), { reviewUserId: "first-account", reviewUserName: "Ada Reviewer" }) as CodeReviewThread;
    expect(first.comments[0]!.author).toEqual({ id: "human:first-account", name: "Ada Reviewer", kind: "human" });
    const second = await service.handle("codeReview.reply", { workspaceId: LOCAL_MAIN_WORKSPACE_ID, threadId: first.id, body: "Second human" }, { reviewUserId: "second-account" }) as CodeReviewThread;
    const third = await service.handle("codeReview.reply", { workspaceId: LOCAL_MAIN_WORKSPACE_ID, threadId: first.id, body: "Third human" }, { reviewUserId: "third-account" }) as CodeReviewThread;
    expect(second.comments[1]!.author.name).not.toBe(third.comments[2]!.author.name);
    expect(second.comments[1]!.author.name).not.toContain("second-account");
    const read = await service.handle("codeReview.list", { workspaceId: LOCAL_MAIN_WORKSPACE_ID }, { reviewUserId: "second-account" }) as CodeReviewListResult;
    expect(read.viewerActorId).toBe(second.comments[1]!.author.id);
    expect(read.threads[0]!.comments[0]!.author.name).toBe("Ada Reviewer");
    expect(codeReviewHumanActor("second-account")).toEqual(second.comments[1]!.author);
    await expect(service.handle("codeReview.create", { ...create(), reviewUserName: "Forged" })).rejects.toMatchObject({ code: "CODE_REVIEW_INVALID" });
  });

  it("identifies this Mac's existing offline comments after sign-in without rewriting their authors", async () => {
    const offline = await service.handle("codeReview.create", create()) as CodeReviewThread;
    const result = await service.handle("codeReview.list", { workspaceId: LOCAL_MAIN_WORKSPACE_ID, deletionAware: true }, { reviewUserId: "signed-in-account" });
    expect(result).toMatchObject({
      viewerActorId: "human:signed-in-account",
      localViewerActorId: offline.comments[0]!.author.id,
      threads: [offline],
    });
  });

  it("removes an offline comment for every viewer but preserves someone else's reply", async () => {
    const offline = await service.handle("codeReview.create", create()) as CodeReviewThread;
    const other = { reviewUserId: "other-account", reviewUserName: "Other reviewer" };
    const input = { workspaceId: LOCAL_MAIN_WORKSPACE_ID, threadId: offline.id, commentId: offline.comments[0]!.id };
    const withReply = await service.handle("codeReview.reply", { workspaceId: input.workspaceId, threadId: input.threadId, body: "Keep this reply" }, other) as CodeReviewThread;
    await expect(service.handle("codeReview.deleteComment", { ...input, commentId: withReply.comments[1]!.id }, { reviewUserId: "signed-in-account" }))
      .rejects.toMatchObject({ code: "CODE_REVIEW_AUTHORITY_REJECTED" });
    await expect(service.handle("codeReview.deleteComment", { ...input, author: offline.comments[0]!.author }, other)).rejects.toMatchObject({ code: "CODE_REVIEW_INVALID" });
    await service.handle("codeReview.deleteComment", input, { reviewUserId: "signed-in-account" });
    const read = await service.handle("codeReview.list", { workspaceId: input.workspaceId }, other) as CodeReviewListResult;
    expect(read.threads).toHaveLength(1);
    expect(read.threads[0]).not.toHaveProperty("deletionVersion");
    expect(read.threads[0]!.comments).toEqual([withReply.comments[1]]);
    const current = await service.handle("codeReview.list", { workspaceId: input.workspaceId, deletionAware: true }, other) as CodeReviewListResult;
    expect(current.threads[0]).toMatchObject({
      deletionVersion: 1, comments: [{ id: withReply.comments[1]!.id, sequence: 2, position: 1 }],
    });
    const signal = new AbortController().signal;
    const scope = service.codeReviewAgentScope({ cwd: root, signal })!;
    const agent = new CodeReviewAgentTools(scope, { resolveReadCwd: () => root, ownerRoots: () => [root] },
      { id: "agent:fixture", name: "Fixture agent", kind: "agent" });
    const listing = await agent.callTool("code_review_list", {}, signal);
    const agentRead = JSON.parse(listing.content[0]!.text) as CodeReviewListResult;
    expect(agentRead.threads[0]!.comments).toEqual(read.threads[0]!.comments);
  });

  it("isolates every mutation by exact registered workspace and honors remote restriction", async () => {
    const thread = await service.handle("codeReview.create", create()) as CodeReviewThread;
    const sibling = path.join(directory, "sibling"); fs.mkdirSync(sibling);
    insertWorkspace({ ...template, id: "sibling", path: sibling, repoRoot: root });
    expect(await service.handle("codeReview.list", { workspaceId: "sibling" })).toMatchObject({ threads: [] });
    await expect(service.handle("codeReview.reply", { workspaceId: "sibling", threadId: thread.id, body: "Crossed owner" })).rejects.toMatchObject({ code: "CODE_REVIEW_NOT_FOUND" });
    await expect(service.handle("codeReview.setResolved", { workspaceId: "sibling", threadId: thread.id, resolved: true, expectedVersion: 1 })).rejects.toMatchObject({ code: "CODE_REVIEW_NOT_FOUND" });
    await expect(service.handle("codeReview.list", { workspaceId: "unknown" })).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
    setWorkspaceRemoteRestricted("sibling", true);
    await expect(service.handle("codeReview.list", { workspaceId: "sibling" }, { remote: true })).rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
  });

  it("keeps an existing list cursor usable after deleting and replacing a tail reply", async () => {
    const workspaceId = LOCAL_MAIN_WORKSPACE_ID;
    await service.handle("codeReview.create", create());
    await service.handle("codeReview.create", create());
    const listing = await service.handle("codeReview.list", { workspaceId }) as CodeReviewListResult;
    const threadId = listing.threads[0]!.id;
    const withTail = await service.handle("codeReview.reply", { workspaceId, threadId, body: "Old tail" }) as CodeReviewThread;
    const firstPage = await service.handle("codeReview.list", { workspaceId, limit: 1 }) as CodeReviewListResult;
    expect(firstPage.threads[0]?.id).toBe(threadId);
    expect(firstPage.nextCursor).toBeTypeOf("string");
    await service.handle("codeReview.deleteComment", { workspaceId, threadId, commentId: withTail.comments[1]!.id });
    const withReplacement = await service.handle("codeReview.reply", { workspaceId, threadId, body: "Replacement" }) as CodeReviewThread;
    const continuation = await service.handle("codeReview.list", { workspaceId, cursor: firstPage.nextCursor }) as CodeReviewListResult;
    expect(continuation.threads[0]).toMatchObject({ id: threadId, comments: [withReplacement.comments[1]] });
  });

  it("rejects escape paths, symlinks, directories, private metadata and nested owners", async () => {
    fs.symlinkSync(directory, path.join(root, "outside"));
    fs.mkdirSync(path.join(root, "nested"));
    insertWorkspace({ ...template, id: "nested", path: path.join(root, "nested"), repoRoot: root });
    for (const filePath of ["../outside.ts", "/outside.ts", ".git/config", "outside/state/zeros.db", ".zeros/private.ts", "nested/file.ts", "nested"]) {
      await expect(service.handle("codeReview.create", { ...create(), anchor: { ...anchor, path: filePath } })).rejects.toThrow();
    }
    expect(await service.handle("codeReview.list", { workspaceId: LOCAL_MAIN_WORKSPACE_ID })).toMatchObject({ threads: [] });
    const deleted = await service.handle("codeReview.create", { ...create(), anchor: { ...anchor, path: "deleted.ts", side: "old" } }) as CodeReviewThread;
    expect(deleted.anchor.side).toBe("old");
  });

  it("preserves old threads but removes visibility across a newly registered nested owner", async () => {
    fs.mkdirSync(path.join(root, "nested"));
    const thread = await service.handle("codeReview.create", { ...create(), anchor: { ...anchor, path: "nested/deleted.ts", side: "old" } }) as CodeReviewThread;
    insertWorkspace({ ...template, id: "nested", path: path.join(root, "nested"), repoRoot: root });
    expect(await service.handle("codeReview.list", { workspaceId: LOCAL_MAIN_WORKSPACE_ID })).toMatchObject({ threads: [] });
    await expect(service.handle("codeReview.reply", { workspaceId: LOCAL_MAIN_WORKSPACE_ID, threadId: thread.id, body: "Late reply" })).rejects.toMatchObject({ code: "CODE_REVIEW_PATH_DENIED" });
  });

  it("does not export alias-to-sensitive-file context or admit remote alias creates/replies/resolution", async () => {
    const target = path.join(root, "managed"); fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, ".env"), "EXAMPLE=synthetic-placeholder\n");
    fs.symlinkSync(".env", path.join(target, "public-alias.txt"));
    insertWorkspace({ ...template, id: "managed", path: target, repoRoot: root });
    const input = { ...create("managed"), anchor: { ...anchor, path: "public-alias.txt", context: "EXAMPLE=synthetic-placeholder" } };
    // Seed a pre-policy thread to exercise read/reply protection as well as
    // creation. All context/source bytes are synthetic fixtures.
    const thread = codeReviewStore.create(input, codeReviewHumanActor());
    const options = { remote: true, reviewUserId: humanIdentity.userId };
    expect(await service.handle("codeReview.list", { workspaceId: "managed" }, options)).toMatchObject({ threads: [] });
    await expect(service.handle("codeReview.list", { workspaceId: "managed", path: "public-alias.txt" }, options)).rejects.toMatchObject({ code: "CODE_REVIEW_PATH_DENIED" });
    await expect(service.handle("codeReview.create", input, options)).rejects.toMatchObject({ code: "CODE_REVIEW_PATH_DENIED" });
    await expect(service.handle("codeReview.create", input)).rejects.toMatchObject({ code: "CODE_REVIEW_PATH_DENIED" });
    await expect(service.handle("codeReview.reply", { workspaceId: "managed", threadId: thread.id, body: "Remote reply" }, options)).rejects.toMatchObject({ code: "CODE_REVIEW_PATH_DENIED" });
    await expect(service.handle("codeReview.setResolved", { workspaceId: "managed", threadId: thread.id, resolved: true, expectedVersion: 1 }, options)).rejects.toMatchObject({ code: "CODE_REVIEW_PATH_DENIED" });
    const retained = codeReviewStore.get("managed", thread.id);
    expect(retained.comments).toHaveLength(1);
    expect(retained.anchor).toEqual(input.anchor);
  });

  it("binds agent tools to registered rowless roots and revokes on nested-owner or path changes", () => {
    const other = path.join(directory, "other-repo"); fs.mkdirSync(other);
    upsertRepoByRoot({ repoRoot: other, name: "Other repository" });
    const signal = new AbortController().signal;
    const scope = service.codeReviewAgentScope({ cwd: other, signal })!;
    expect(scope.workspaceId).toBe(other);
    scope.assertCurrent();
    const nested = path.join(other, "nested"); fs.mkdirSync(nested);
    const original = service.codeReviewAgentScope({ cwd: nested, signal })!;
    insertWorkspace({ ...template, id: "new-owner", path: nested, repoRoot: other });
    expect(() => original.assertCurrent()).toThrow(/changed/i);
    expect(service.codeReviewAgentScope({ cwd: nested, workspaceId: LOCAL_MAIN_WORKSPACE_ID, signal })).toBeNull();
  });

  it("gives edit times and whole-file discussions only to clients that ask, and agents", async () => {
    const own = await service.handle("codeReview.create", create()) as CodeReviewThread;
    const fileAnchor = { ...anchor, side: "new" as const, scope: "file" as const };
    await expect(service.handle("codeReview.create", { ...create(), anchor: fileAnchor })).rejects.toMatchObject({ code: "CODE_REVIEW_INVALID" });
    const whole = await service.handle("codeReview.create", { ...create(), anchor: fileAnchor, fileEditAware: true }) as CodeReviewThread;
    expect(whole.anchor.scope).toBe("file");
    const target = { workspaceId: LOCAL_MAIN_WORKSPACE_ID, threadId: own.id, commentId: own.comments[0]!.id };
    const edited = await service.handle("codeReview.editComment", { ...target, body: "Edited", fileEditAware: true }) as CodeReviewThread;
    expect(edited.comments[0]).toMatchObject({ body: "Edited", editedAt: expect.any(Number) });
    const reply = await service.handle("codeReview.reply", { workspaceId: target.workspaceId, threadId: own.id, body: "Not yours" }, { reviewUserId: "other-account" }) as CodeReviewThread;
    await expect(service.handle("codeReview.editComment", { ...target, commentId: reply.comments[1]!.id, body: "Rewritten", fileEditAware: true }))
      .rejects.toMatchObject({ code: "CODE_REVIEW_AUTHORITY_REJECTED" });
    const legacy = await service.handle("codeReview.list", { workspaceId: LOCAL_MAIN_WORKSPACE_ID }) as CodeReviewListResult;
    expect(legacy.threads.map((thread) => thread.id)).toEqual([own.id]);
    expect(legacy.threads[0]!.comments[0]).toMatchObject({ body: "Edited" });
    expect(legacy.threads[0]!.comments[0]).not.toHaveProperty("editedAt");
    const current = await service.handle("codeReview.list", { workspaceId: LOCAL_MAIN_WORKSPACE_ID, fileEditAware: true }) as CodeReviewListResult;
    expect(current.threads.map((thread) => thread.id).sort()).toEqual([own.id, whole.id].sort());
    const scope = service.codeReviewAgentScope({ cwd: root, signal: new AbortController().signal })!;
    const agent = new CodeReviewAgentTools(scope, { resolveReadCwd: () => root, ownerRoots: () => [root] },
      { id: "agent:fixture", name: "Fixture agent", kind: "agent" });
    const listed = JSON.parse((await agent.callTool("code_review_list", {}, new AbortController().signal)).content[0]!.text) as CodeReviewListResult;
    expect(listed.threads.find((thread) => thread.id === whole.id)?.anchor.scope).toBe("file");
    expect(listed.threads.find((thread) => thread.id === own.id)?.comments[0]?.editedAt).toEqual(expect.any(Number));
  });

  it("classifies narrow review operations and emits exact-key invalidation including the originator", () => {
    expect(service.remoteReadable("codeReview.list")).toBe(true);
    for (const op of ["codeReview.create", "codeReview.reply", "codeReview.setResolved", "codeReview.deleteComment", "codeReview.editComment"]) {
      expect(service.isWriteOp(op)).toBe(true);
      expect(service.isRemoteAllowed(op)).toBe(true);
      expect(service.lifecycleMutationWorkspaceId(op, { workspaceId: LOCAL_MAIN_WORKSPACE_ID })).toBeNull();
      expect(dbChangedKinds(op)).toEqual(["codeReview"]);
      expect(dbChangedIncludesOriginator(op)).toBe(true);
    }
    expect(service.isRemoteAllowed("codeReview.delete")).toBe(false);
    expect(dbChangedKinds("codeReview.list")).toBeNull();
  });
});
