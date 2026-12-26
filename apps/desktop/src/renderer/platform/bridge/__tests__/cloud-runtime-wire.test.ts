import { describe, expect, it } from "vitest";
import { cloudWorkspaceKey, cloudScopedId } from "../cloud-workspace-key";
import {
  cloudIncoming,
  cloudOutgoing,
  cloudRequestTarget,
  type CloudRuntimeScope,
} from "../cloud-runtime-wire";
import { runSessionId } from "@zeros/protocol/run-actions";

const scope: CloudRuntimeScope = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  root: "/workspace/repo",
  engineWorkspaceId: "local-main",
};
const key = cloudWorkspaceKey(scope);

describe("cloud private review identities", () => {
  it("maps deletion owner paths in both directions and preserves the exact deletion IDs", () => {
    const op = "codeReview.deleteComment";
    const ids = { threadId: "thread", commentId: "comment" };
    const result = { ...ids, workspaceId: scope.engineWorkspaceId, path: "src/a.ts" };
    const thread = { id: ids.threadId, workspaceId: scope.engineWorkspaceId };
    expect(cloudOutgoing(scope, { type: "WORKSPACE_REQUEST", op, params: { ...ids, workspaceId: key } }).params)
      .toEqual({ ...ids, workspaceId: scope.engineWorkspaceId });
    for (const value of [thread, null]) {
      expect(cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op, result: { ...result, thread: value } }).result)
        .toEqual({ ...result, workspaceId: key, thread: value && { ...value, workspaceId: key } });
    }
    expect(() => cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op,
      result: { ...result, thread: { ...thread, workspaceId: "another-owner" } } })).toThrow(/review.*owner/);
    expect(cloudIncoming(scope, { type: "DB_CHANGED", workspaceIds: [scope.engineWorkspaceId], reviewDeletion: ids }).reviewDeletion).toEqual(ids);
  });
  it("maps only the exact worker owner, leaving comment ids and content opaque", () => {
    const thread = { workspaceId: scope.engineWorkspaceId, id: "thread", comments: [{ id: "comment", body: "cloud://not-a-route" }] };
    expect(cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "codeReview.list", result: { workspaceId: scope.engineWorkspaceId, threads: [thread] } }).result)
      .toEqual({ workspaceId: key, threads: [{ ...thread, workspaceId: key }] });
    expect(cloudOutgoing(scope, { type: "WORKSPACE_REQUEST", op: "codeReview.reply", params: { workspaceId: key, threadId: "thread", body: "cloud://not-a-route" } }).params)
      .toEqual({ workspaceId: scope.engineWorkspaceId, threadId: "thread", body: "cloud://not-a-route" });
  });
  it.each(["list", "create", "reply", "setResolved"])("does not mask a foreign native owner in codeReview.%s", operation => {
    const thread = { workspaceId: "foreign-native-owner" };
    expect(() => cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: `codeReview.${operation}`, result: thread })).toThrow(/review.*owner/);
    if (operation === "list") expect(() => cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "codeReview.list", result: { workspaceId: scope.engineWorkspaceId, threads: [thread] } }))
      .toThrow(/review.*owner/);
  });
});

describe("folders of the machine", () => {
  // Rooted at the first repository while nobody has said yet that there are several: the agent works one folder above it.
  const early: CloudRuntimeScope = { ...scope, root: "/home/user/two/api" };
  const everywhere = (value: string) => [
    cloudIncoming(early, { type: "AGENT_SESSION", cwd: value, session: { cwd: value }, request: { cwd: value }, response: { cwd: value }, notification: { cwd: value } }),
    cloudIncoming(early, { type: "PTY_LIST_RESULT", terminals: [{ sessionId: "one", cwd: value }] }),
    cloudIncoming(early, { type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats: [{ id: "chat", folder: value, repoRoot: value }], summaries: [{ id: "chat", folder: value }] } }),
    cloudIncoming(early, { type: "WORKSPACE_RESPONSE", op: "db.pull", result: { messages: [{ chatId: "chat", folder: value }] } }),
    cloudIncoming(early, { type: "WORKSPACE_RESPONSE", op: "chats.titleSeeds", result: { seeds: [{ chatId: "chat", folder: value }] } }),
  ];

  it.each(["/home/user/two", "/home/user/two/web", "/home/user", "/home/user/two/api-lookalike", "/tmp/build", "/", "~/two"])("%s never leaves as a folder of this Mac", folder => {
    for (const message of everywhere(folder)) {
      const folders = [...JSON.stringify(message).matchAll(/"(?:cwd|folder|repoRoot)":"([^"]*)"/g)].map(match => match[1]);
      expect(folders.length).toBeGreaterThan(0);
      expect(new Set(folders)).toEqual(new Set([key]));
    }
  });

  it("knows the project's own Run by the project folder, so it opens as Run and not as somebody's Terminal", () => {
    // The machine starts it in the first repository and names it after the project folder.
    const native = { sessionId: runSessionId("/home/user/two", "dev"), cwd: "/home/user/two/api" };
    const seen = (root: string) => (cloudIncoming({ ...scope, root }, { type: "PTY_LIST_RESULT", terminals: [native] }) as { terminals: { sessionId: string; cwd: string }[] }).terminals[0]!;
    expect(seen("/home/user/two")).toEqual({ sessionId: cloudScopedId(scope, runSessionId(key, "dev")), cwd: `${key}/api` });
  });

  it("keeps what is inside the root, what is scoped already and what is no path", () => {
    const folders = (value: string) => (cloudIncoming(early, { type: "X", cwd: value }) as { cwd: string }).cwd;
    expect(folders("/home/user/two/api")).toBe(key);
    expect(folders("/home/user/two/api/src")).toBe(`${key}/src`);
    expect(folders(`${key}/src`)).toBe(`${key}/src`);
    expect(folders("web")).toBe("web");
    expect(folders("")).toBe("");
  });
});

describe("cloud branch navigation identities", () => {
  it("scopes the checked out branch in a raw branch-list response", () => {
    const rows = [{ name: "work", worktreePath: scope.root, isCheckedOut: true },
      { name: "main", worktreePath: null, isCheckedOut: false }];
    expect(cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "git.listAllBranches", result: rows }).result)
      .toEqual([{ ...rows[0], worktreePath: key }, rows[1]]);
    expect(rows[0].worktreePath).toBe(scope.root);
  });

  it.each(["/workspace/other", `${scope.root}/child`, `${scope.root}-lookalike`,
    cloudWorkspaceKey({ ...scope, workspaceId: "33333333-3333-4333-8333-333333333333" }),
  ])("refuses foreign branch navigation to %s", worktreePath => {
    expect(() => cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "git.listAllBranches",
      result: [{ name: "foreign", worktreePath }] })).toThrow(/worktree/);
  });

  it("names a commit's chat with the UI's cloud chat key", () => {
    const sha = "a".repeat(40);
    expect(cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "turns.commits",
      result: { commits: [{ sha, chatId: "native-chat", turnId: "opening" }] } }).result)
      .toEqual({ commits: [{ sha, chatId: cloudScopedId(scope, "native-chat"), turnId: "opening" }] });
  });

  it("leaves unrelated file arrays opaque", () => {
    const rows = [{ worktreePath: "/arbitrary/file/content" }];
    expect(cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "file.list", result: rows }).result).toBe(rows);
  });
});

describe("cloud runtime wire routing", () => {
  it("scopes the preview response envelope", () => {
    const target = { executionId: "execution-native", portId: "A".repeat(32) };
    const response = cloudIncoming(scope, { type: "AGENT_BOUNDARY_PORT_OPENED",
      executionId: target.executionId, portId: target.portId,
      url: "http://localhost:5173/", admissionUrl: "http://localhost:5173/" });
    expect(response.executionId).toBe(cloudScopedId(scope, target.executionId));
    expect(cloudOutgoing(scope, { type: "AGENT_OPEN_BOUNDARY_PORT", executionId: response.executionId, portId: target.portId }))
      .toMatchObject({ executionId: target.executionId, portId: target.portId });
  });

  it("routes file operations by stable workspace identity and preserves relative file paths", () => {
    const message = {
      type: "WORKSPACE_REQUEST",
      op: "file.read",
      params: { workspaceId: key, path: "src/main.ts" },
    };
    expect(cloudRequestTarget(message)?.workspaceId).toBe(scope.workspaceId);
    expect(cloudOutgoing(scope, message).params).toEqual({
      workspaceId: "local-main",
      path: "src/main.ts",
    });
  });
  it("isolates live execution routing without rewriting provider identities or tool payloads", () => {
    const binding = {
      version: 1,
      providerId: "codex",
      resumeId: "provider-thread",
      legacySessionId: "native-id",
    };
    const update = {
      toolCallId: "same",
      content: "cloud://not/a/route",
      sessionId: "tool-owned",
    };
    const mapped = cloudIncoming(scope, {
      type: "AGENT_SESSION_UPDATE",
      sessionId: "run",
      executionId: "run",
      providerBinding: binding,
      update,
    });
    expect(mapped.sessionId).toBe(cloudScopedId(scope, "run"));
    expect(mapped.providerBinding).toBe(binding);
    expect(mapped.update).toBe(update);
    expect(
      cloudOutgoing(scope, { ...mapped, cwd: `${key}/src` }),
    ).toMatchObject({
      sessionId: "run",
      executionId: "run",
      cwd: "/workspace/repo/src",
      providerBinding: binding,
      update,
    });
  });
  it("keeps legacy chat resume handles opaque while scoping chat rows and tombstones", () => {
    const mapped = cloudIncoming(scope, {
      type: "WORKSPACE_RESPONSE",
      op: "chats.list",
      result: {
        chats: [
          { id: "chat", folder: scope.root, sessionId: "legacy-provider" },
        ],
        chatDeletions: ["deleted"],
      },
    });
    expect(mapped.result).toEqual({
      chats: [
        {
          id: cloudScopedId(scope, "chat"),
          folder: key,
          sessionId: "legacy-provider",
        },
      ],
      chatDeletions: [cloudScopedId(scope, "deleted")],
    });
  });
  it("gives a deleted chat the same scoped identity as its row", () => {
    const native = `${runSessionId(scope.root)}-chat`;
    const mapped = cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "chats.list",
      result: { chats: [{ id: native, folder: scope.root }], chatDeletions: [native], messageResets: [native] } });
    const result = mapped.result as { chats: Array<{ id: string }>; chatDeletions: string[]; messageResets: string[] };
    expect(result.chatDeletions).toEqual([result.chats[0]!.id]);
    expect(result.messageResets).toEqual([cloudScopedId(scope, native)]);
  });
  it("rejects mixed workspace requests before dispatch", () => {
    const other = {
      ...scope,
      workspaceId: "33333333-3333-4333-8333-333333333333",
    };
    expect(() =>
      cloudRequestTarget({
        workspaceId: key,
        chatId: cloudScopedId(other, "chat"),
      }),
    ).toThrow(/cross cloud/);
    expect(() =>
      cloudOutgoing(scope, { cwd: cloudWorkspaceKey(other) }),
    ).toThrow(/changed/);
  });
  it("does not interpret arbitrary content as routing authority", () => {
    expect(
      cloudRequestTarget({ type: "AGENT_PROMPT", prompt: [{ text: key }] }),
    ).toBeNull();
    const payload = JSON.stringify({ sessionId: "native", text: key });
    expect(
      cloudIncoming(scope, {
        type: "WORKSPACE_RESPONSE",
        op: "messages.window",
        result: { messages: [{ payload }] },
      }).result,
    ).toEqual({ messages: [{ payload }] });
  });
  it.each(["", "-chat"])("does not collapse chat IDs matching a run terminal%s", suffix => {
    const native = [runSessionId(key) + suffix, runSessionId(scope.root) + suffix];
    const ids = native.map(id => cloudScopedId(scope, id));
    const list = cloudIncoming(scope, {
      type: "WORKSPACE_RESPONSE", op: "chats.list",
      result: { chats: native.map(id => ({ id, folder: scope.root })), chatDeletions: native, messageResets: native },
    });
    expect(list.result).toEqual({ chats: ids.map(id => ({ id, folder: key })), chatDeletions: ids, messageResets: ids });
    for (const [index, chatId] of ids.entries()) {
      expect(cloudOutgoing(scope, { type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId } }).params)
        .toEqual({ chatId: native[index] });
      expect(cloudOutgoing(scope, { type: "WORKSPACE_REQUEST", op: "chats.delete", params: { id: chatId } }).params)
        .toEqual({ id: native[index] });
      expect(cloudIncoming(scope, { type: "DB_CHANGED", chatId: native[index] }).chatId).toBe(chatId);
    }
    expect(cloudOutgoing(scope, { type: "WORKSPACE_REQUEST", op: "chats.titleSeeds", params: { chatIds: ids } }).params)
      .toEqual({ chatIds: native });
  });

  it("maps notification and run-terminal envelopes while preserving their content", () => {
    const update = { sessionUpdate: "tool_call", toolCallId: "native" };
    expect(
      cloudIncoming(scope, {
        type: "AGENT_SESSION_UPDATE",
        notification: { sessionId: "execution", update },
      }),
    ).toMatchObject({
      notification: { sessionId: cloudScopedId(scope, "execution"), update },
    });
    const nativeRun = `${runSessionId(scope.root)}-dev`;
    const uiRun = cloudScopedId(scope, `${runSessionId(key)}-dev`);
    expect(
      cloudIncoming(scope, {
        type: "PTY_DATA",
        sessionId: nativeRun,
        data: "same bytes",
      }),
    ).toMatchObject({ sessionId: uiRun, data: "same bytes" });
    expect(
      cloudOutgoing(scope, {
        type: "PTY_WRITE",
        sessionId: uiRun,
        data: "same bytes",
        inputSource: "auto",
      }),
    ).toMatchObject({ sessionId: nativeRun, data: "same bytes", inputSource: "auto" });
    expect(
      cloudIncoming(scope, {
        type: "WORKSPACE_RESPONSE",
        op: "workspace.get",
        result: {
          id: "local-main",
          path: scope.root,
          repoRoot: scope.root,
          branch: "work",
        },
      }),
    ).toMatchObject({
      result: {
        id: key,
        path: key,
        repoRoot: key,
        branch: "work",
        placement: "cloud",
      },
    });
  });
});

it("scopes cloud workspace-change arrays for the shared Git/files invalidation consumer", () => {
  for (const workspaceIds of [undefined, ["local-main"]]) {
    expect(cloudIncoming(scope, { type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds }))
      .toMatchObject({ workspaceIds: [key], cloudWorkspace: key });
  }
});
it("rejects a foreign cloud owner embedded in a typed incoming turn row", () => {
  const other = { ...scope, workspaceId: "33333333-3333-4333-8333-333333333333" };
  for (const identity of [{ chatId: cloudScopedId(other, "chat") }, { workspaceId: cloudWorkspaceKey(other) }, { folder: cloudWorkspaceKey(other) }]) {
    expect(() => cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op: "turns.get", result: { turn: {
      chatId: "chat", turnId: "turn", workspaceId: scope.engineWorkspaceId, folder: scope.root, ...identity,
    } } })).toThrow(/changed/);
  }
});

describe("typed cloud search-hit ownership", () => {
  it.each(["chat",cloudScopedId(scope,"chat")])("maps %s without changing opaque message/provider data", chatId => {
    const other = { ...scope, workspaceId: "33333333-3333-4333-8333-333333333333" };
    const hit = { chatId, msgId: "native-message", createdAt: 1,
      payload: JSON.stringify({ chatId: cloudScopedId(other,"chat"), text: "same bytes", __proto__: null }),
      providerMetadata: { sessionId: "native-provider", executionId: cloudScopedId(other,"execution") } };
    expect(cloudIncoming(scope,{ type: "WORKSPACE_RESPONSE", op: "messages.search", result: { hits: [hit] } }).result)
      .toEqual({ hits: [{ ...hit, chatId: cloudScopedId(scope,"chat") }] });
    expect(hit.chatId).toBe(chatId);
  });
  it.each([
    cloudScopedId({ ...scope, workspaceId: "33333333-3333-4333-8333-333333333333" },"chat"),
    cloudScopedId({ ...scope, organizationId: "44444444-4444-4444-8444-444444444444" },"chat"),
    key,"cloud:invalid","",null,
  ])("refuses foreign or invalid typed search ownership %s", chatId => {
    expect(() => cloudIncoming(scope,{ type: "WORKSPACE_RESPONSE", op: "messages.search", result: { hits: [{ chatId,
      msgId: "native", payload: "opaque", createdAt: 1 }] } })).toThrow(/cloud|Cloud/);
  });
  it("leaves a provider-owned hits array outside messages.search opaque", () => {
    const hits = [{ chatId: "opaque", payload: "same bytes" }];
    expect(cloudIncoming(scope,{ type: "WORKSPACE_RESPONSE", op: "messages.window", result: { hits } }).result)
      .toEqual({ hits });
  });
});
