import { describe, it, expect, vi } from "vitest";
import type { ChangesHistory } from "@zeros/protocol/changes-history";
import { DESIGN_COMPONENT_BINDINGS_CAPABILITY, DESIGN_COMPONENT_BINDINGS_PARAM, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_PARAM } from "@zeros/protocol/design-catalog";
import {
  requestWorkspaceList,
  bridgeFileTree,
  bridgeWorkspaceFileListing,
  bridgeGitStatus,
  bridgeGitChangeCounts,
  bridgeGitChangeLineCounts,
  bridgeGitDiff,
  bridgeGitFetch,
  bridgeGitLog,
  bridgeGitBranches,
  bridgeGitCommit,
  bridgeGitPull,
  bridgeGitPush,
  bridgeGitRebase,
  bridgeGitShow,
  bridgeGitBlame,
  bridgeGitStage,
  bridgeGhPrCreate,
  bridgeGhBranchList,
  bridgeGhPrMarkReady,
  bridgeGhPrRerunFailed,
  bridgeGhPrMerge,
  bridgeGhPrSync,
  bridgeWorkspaceArchive,
  bridgeWorkspaceAdoptExisting,
  bridgeWorkspaceCreateFromBranch,
  bridgeWorkspaceCreateFromBranchStatus,
  bridgeChatDeleteUnused,
  bridgeProjectRemove,
  bridgeWorkspaceDelete,
  bridgeWorkspaceRename,
  bridgeWorkspaceReassignLocalOrganization,
  bridgeWorkspaceLifecycleStatus,
  bridgeWorkspaceRestore,
  bridgeWorkspaceRecover,
  bridgeWorkspaceDeleteSnapshot,
  bridgeWorkspaceSetMode,
  bridgeAttachmentWrite,
  bridgeContextGraphScaffold,
  bridgeMessageWindow,
  bridgeMessageWindowOlder,
  bridgeChatSnapshot,
  bridgeChatDelete,
} from "../workspace-bridge";
import type { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient } from "../workspace-runtime-client";
import { clearTeamStore } from "../../../features/team/team-store";
import { subscribeCloudPromptErasure } from "../../cloud-prompt-erasure";
import { cloudScopedId, cloudWorkspaceKey } from "../cloud-workspace-key";

function fakeBridge(resp: unknown, seen: { op?: string; type?: string } = {}) {
  return {
    request: async (msg: { type: string; op?: string }) => {
      seen.type = msg.type;
      seen.op = msg.op;
      return resp;
    },
  } as unknown as RuntimeClient;
}

function localRuntimeClient(methods: Record<string, unknown>): WorkspaceRuntimeClient {
  const bridge = Object.create(WorkspaceRuntimeClient.prototype) as WorkspaceRuntimeClient;
  Object.defineProperty(bridge, "executionIdentity", { value: { kind: "local", sidecar: "active" } });
  return Object.assign(bridge, methods);
}

it("never sends more than 200 UTF-16 units to an older Local engine", async () => {
  const request = vi.fn(async (message: { params: { title: string } }) => ({ type: "WORKSPACE_RESPONSE", result: { title: message.params.title } }));
  const title = "🧪".repeat(101);
  const bridge = localRuntimeClient({ request, requestConnected: request, supportsEngineCapability: () => false });
  await expect(bridgeWorkspaceRename(bridge, "workspace-a", title)).rejects.toThrow(/this engine/);
  expect(request).not.toHaveBeenCalled();
});

it.each([[100, false], [101, true]] as const)("sends a title of %s astral characters with the matching engine limit", async (count, capable) => {
  const request = vi.fn(async (message: { params: { title: string } }) => ({ type: "WORKSPACE_RESPONSE", result: { title: message.params.title } }));
  const title = "🧪".repeat(count);
  const bridge = localRuntimeClient({ request, requestConnected: request, supportsEngineCapability: () => capable });
  await expect(bridgeWorkspaceRename(bridge, "workspace-a", title)).resolves.toBe(title);
  expect(request).toHaveBeenCalledExactlyOnceWith({
    type: "WORKSPACE_REQUEST", op: "workspace.rename", params: { workspaceId: "workspace-a", title },
  }, expect.any(Number));
});

describe("chat snapshot authority", () => {
  it("does not erase a later account from a held chat-deletion response", async () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const erased = vi.fn(), unsub = subscribeCloudPromptErasure(erased);
    let reply!: (value: unknown) => void;
    const bridge = { request: () => new Promise(resolve => { reply = resolve; }) } as unknown as RuntimeClient;
    try {
      const deleting = bridgeChatDelete(bridge, cloudScopedId(target, "chat"));
      clearTeamStore(); reply({ type: "WORKSPACE_RESPONSE", result: {} }); await deleting;
      expect(erased).not.toHaveBeenCalled();
    } finally { unsub(); }
  });
  it("erases private prompt retries only after confirmed cloud chat deletion, with exact owner identity", async () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const id = cloudScopedId(target, "conversation"), erased = vi.fn(), unsub = subscribeCloudPromptErasure(erased);
    try {
      const rejected = { request: async () => { throw new Error("offline"); } } as unknown as RuntimeClient;
      await expect(bridgeChatDelete(rejected, id)).rejects.toThrow("offline"); expect(erased).not.toHaveBeenCalled();
      await bridgeChatDelete(fakeBridge({ type: "WORKSPACE_RESPONSE", result: {} }), "personal-chat"); expect(erased).not.toHaveBeenCalled();
      await bridgeChatDelete(fakeBridge({ type: "WORKSPACE_RESPONSE", result: {} }), id);
      expect(erased).toHaveBeenCalledExactlyOnceWith({ ...target, chatId: "conversation" });
    } finally { unsub(); }
  });
  it.each([undefined, {}, { chats: null }, { chats: "invalid" }])("rejects malformed history instead of confirming an empty Local workspace (%j)", async result => {
    await expect(bridgeChatSnapshot(fakeBridge({ type: "WORKSPACE_RESPONSE", result }))).rejects.toThrow(/conversation list/);
  });
  it("accepts an explicitly empty conversation list", async () => {
    expect(await bridgeChatSnapshot(fakeBridge({ type: "WORKSPACE_RESPONSE", result: { chats: [] } }))).toEqual({ chats: [], chatDeletions: [], confirmedCloudWorkspaces: [] });
  });
});

describe("requestWorkspaceList", () => {
  it("binds snapshot disposal to the reviewed archive and routes recovery separately", async () => {
    const calls: unknown[] = [];
    const bridge = {
      request: async (message: { op: string }) => {
        calls.push(message);
        return { type: "WORKSPACE_RESPONSE", op: message.op, result: {} };
      },
    } as unknown as RuntimeClient;
    const args = {
      workspaceId: "workspace-a",
      archiveSnapshot: "a".repeat(40),
      archivedAt: 123,
    };
    await bridgeWorkspaceDeleteSnapshot(bridge, args);
    await bridgeWorkspaceRecover(bridge, { workspaceId: "workspace-a" });
    expect(calls).toMatchObject([
      { op: "workspace.deleteSnapshot", params: args },
      { op: "workspace.recover", params: { workspaceId: "workspace-a" } },
    ]);
  });
  it("sends explicit null when detaching a legacy Personal owner", async () => {
    let captured: unknown;
    const bridge = {
      request: async (message: unknown) => {
        captured = message;
        return {
          type: "WORKSPACE_RESPONSE",
          op: "workspace.reassignLocalOrganization",
          result: { changes: 1, repoSlugs: ["example"] },
        };
      },
    } as unknown as RuntimeClient;
    await bridgeWorkspaceReassignLocalOrganization(bridge, {
      fromOrganizationId: "personal_old",
      toOrganizationId: null,
    });
    expect(captured).toMatchObject({
      op: "workspace.reassignLocalOrganization",
      params: { fromOrganizationId: "personal_old", toOrganizationId: null },
    });
  });
  it("sends a workspace.list WORKSPACE_REQUEST and returns the workspaces", async () => {
    const seen: { op?: string; type?: string } = {};
    const workspaces = [
      { id: "a", path: "/root/.zeros/worktrees/repo/a" },
      { id: "b", path: "/root/.zeros/worktrees/repo/b" },
    ];
    const out = await requestWorkspaceList(
      fakeBridge(
        {
          type: "WORKSPACE_RESPONSE",
          op: "workspace.list",
          result: { workspaces },
        },
        seen,
      ),
    );
    expect(seen.type).toBe("WORKSPACE_REQUEST");
    expect(seen.op).toBe("workspace.list");
    expect(out).toEqual(workspaces);
  });

  it("waits for Local rows when a confirmed cloud catalog answers first", async () => {
    // Relaunch: the cloud catalog is warm, so the aggregate list publishes
    // before the Local engine's rows arrive. A restored attachment pill then
    // resolved its Local folder against cloud rows only and sent the raw path
    // as the workspace id, which the engine rejected as not found.
    const local = { id: "ws_local", path: "/Users/me/zeros/workspaces/repo/Ochre" };
    const cloud = { id: "cloud:org:ws", path: "cloud://org/ws" };
    const bridge = localRuntimeClient({
      request: async () => ({
        type: "WORKSPACE_RESPONSE",
        op: "workspace.list",
        result: { workspaces: [cloud], confirmedLocalWorkspaces: false, confirmedCloudWorkspaces: true },
      }),
      requestLocalMetadata: vi.fn(async () => ({
        type: "WORKSPACE_RESPONSE",
        op: "workspace.list",
        result: { workspaces: [local] },
      })),
    });
    expect(await requestWorkspaceList(bridge)).toEqual([local, cloud]);
    expect(bridge.requestLocalMetadata).toHaveBeenCalledWith("workspace.list");
  });

  it("keeps the unconfirmed rows when the Local engine cannot answer", async () => {
    const cloud = { id: "cloud:org:ws", path: "cloud://org/ws" };
    const bridge = localRuntimeClient({
      request: async () => ({
        type: "WORKSPACE_RESPONSE",
        op: "workspace.list",
        result: { workspaces: [cloud], confirmedLocalWorkspaces: false },
      }),
      requestLocalMetadata: async () => { throw new Error("Local engine is starting"); },
    });
    expect(await requestWorkspaceList(bridge)).toEqual([cloud]);
  });

  it("keeps the same workspace resolvable by Code agents in either visible mode", async () => {
    const code = {
      id: "code",
      kind: "code" as const,
      path: "/root/zeros/workspaces/repo/code",
    };
    const design = {
      id: "design",
      kind: "design" as const,
      path: "/root/zeros/design workspaces/repo/design",
    };
    const out = await requestWorkspaceList(
      fakeBridge({
        type: "WORKSPACE_RESPONSE",
        op: "workspace.list",
        result: { workspaces: [code, design] },
      }),
    );
    expect(out).toEqual([code, design]);
  });

  it("returns [] when the result carries no workspaces array", async () => {
    const out = await requestWorkspaceList(
      fakeBridge({
        type: "WORKSPACE_RESPONSE",
        op: "workspace.list",
        result: {},
      }),
    );
    expect(out).toEqual([]);
  });

  it("throws with the engine message on a WORKSPACE_ERROR", async () => {
    await expect(
      requestWorkspaceList(
        fakeBridge({
          type: "WORKSPACE_ERROR",
          op: "workspace.list",
          code: "WORKSPACE_OP_FAILED",
          message: "engine exploded",
        }),
      ),
    ).rejects.toThrow("engine exploded");
  });
});

describe("context-graph transition queue budgets", () => {
  it("preserves actionable scaffold failures from the engine", async () => {
    const bridge = {
      request: async (message: { op?: string }) => ({
        type: "WORKSPACE_RESPONSE",
        op: message.op,
        result: {
          ok: false,
          created: false,
          error: "context migration conflict",
        },
      }),
    } as unknown as RuntimeClient;
    expect(await bridgeContextGraphScaffold(bridge, "ws1")).toEqual({
      ok: false,
      created: false,
      error: "context migration conflict",
    });
  });

  it.each([
    [
      "attachment.write",
      (bridge: RuntimeClient) =>
        bridgeAttachmentWrite(bridge, "ws1", {
          attachmentId: "att-1",
          base64: "aGVsbG8=",
          mimeType: "text/plain",
          filename: "pasted-text.txt",
        }),
    ],
    [
      "messages.window",
      (bridge: RuntimeClient) => bridgeMessageWindow(bridge, "chat-1", 100),
    ],
    [
      "messages.windowOlder",
      (bridge: RuntimeClient) =>
        bridgeMessageWindowOlder(bridge, "chat-1", 100, "msg-1"),
    ],
    [
      "context.graph.scaffold",
      (bridge: RuntimeClient) => bridgeContextGraphScaffold(bridge, "ws1"),
    ],
  ])("gives %s the workspace-create timeout", async (op, run) => {
    const seen: { op?: string; timeoutMs?: number } = {};
    const bridge = {
      request: async (msg: { op?: string }, timeoutMs?: number) => {
        seen.op = msg.op;
        seen.timeoutMs = timeoutMs;
        return { type: "WORKSPACE_RESPONSE", op, result: {} };
      },
    } as unknown as RuntimeClient;
    await run(bridge);

    expect(seen.op).toBe(op);
    expect(seen.timeoutMs).toBe(60_000);
  });
});

describe("workspace mode transition budget", () => {
  it("uses the lifecycle budget so the engine's own error surfaces first", async () => {
    const seen: { op?: string; timeoutMs?: number } = {};
    const bridge = {
      request: async (msg: { op?: string }, timeoutMs?: number) => {
        seen.op = msg.op;
        seen.timeoutMs = timeoutMs;
        return {
          type: "WORKSPACE_RESPONSE",
          op: "workspace.setMode",
          result: { ok: true, mode: "design" },
        };
      },
    } as unknown as RuntimeClient;

    await bridgeWorkspaceSetMode(bridge, {
      workspaceId: "ws1",
      mode: "design",
    });

    expect(seen.op).toBe("workspace.setMode");
    expect(seen.timeoutMs).toBe(60_000);
  });

  it("asks a Local engine that negotiated it to say which entry-snapshot frames show nothing", async () => {
    const sent: unknown[] = [];
    const bridge = (capable: boolean) => ({
      supportsEngineCapability: (capability: string) => capable && capability === DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY,
      request: async (msg: { params?: unknown }) => {
        sent.push(msg.params);
        return { type: "WORKSPACE_RESPONSE", op: "workspace.setMode", result: { ok: true, mode: "design" } };
      },
    }) as unknown as RuntimeClient;
    await bridgeWorkspaceSetMode(bridge(true), { workspaceId: "ws1", mode: "design" });
    await bridgeWorkspaceSetMode(bridge(false), { workspaceId: "ws1", mode: "design" });
    const cloud = cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" });
    await bridgeWorkspaceSetMode(bridge(true), { workspaceId: cloud, mode: "design" });
    expect(sent).toEqual([
      { workspaceId: "ws1", mode: "design", [DESIGN_OPTIONS_SHOW_NOTHING_PARAM]: true },
      { workspaceId: "ws1", mode: "design" },
      { workspaceId: cloud, mode: "design" },
    ]);
  });
});

describe("which controls each main layer reads", () => {
  it("is asked for only from a Local engine that advertises it", async () => {
    const sent: unknown[] = [];
    const bridge = (capable: boolean) => ({
      supportsEngineCapability: (capability: string) => capable && capability === DESIGN_COMPONENT_BINDINGS_CAPABILITY,
      request: async (msg: { params?: unknown }) => {
        sent.push(msg.params);
        return { type: "WORKSPACE_RESPONSE", op: "workspace.setMode", result: { ok: true, mode: "design" } };
      },
    }) as unknown as RuntimeClient;
    await bridgeWorkspaceSetMode(bridge(true), { workspaceId: "ws1", mode: "design" });
    await bridgeWorkspaceSetMode(bridge(false), { workspaceId: "ws1", mode: "design" });
    const cloud = cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" });
    await bridgeWorkspaceSetMode(bridge(true), { workspaceId: cloud, mode: "design" });
    expect(sent).toEqual([
      { workspaceId: "ws1", mode: "design", [DESIGN_COMPONENT_BINDINGS_PARAM]: true },
      { workspaceId: "ws1", mode: "design" },
      { workspaceId: cloud, mode: "design" },
    ]);
  });
});

describe("workspace-bridge read ops", () => {
  it("requests files and validated Design roots together without changing the legacy file-tree API", async () => {
    let params: unknown;
    const listing = {
      files: ["Brand/design.toml"],
      designDirectories: ["Brand"],
    };
    const bridge = {
      request: async (message: { params: unknown }) => {
        params = message.params;
        return { type: "WORKSPACE_RESPONSE", result: listing };
      },
    } as unknown as RuntimeClient;
    expect(await bridgeWorkspaceFileListing(bridge, "ws1", 100)).toEqual(
      listing,
    );
    expect(params).toEqual({
      workspaceId: "ws1",
      limit: 100,
      includeDesignDirectories: true,
    });
  });

  it("bridgeFileTree sends file.tree and unwraps { files }", async () => {
    const seen: { op?: string } = {};
    const out = await bridgeFileTree(
      fakeBridge(
        {
          type: "WORKSPACE_RESPONSE",
          op: "file.tree",
          result: { files: ["a", "b"] },
        },
        seen,
      ),
      "ws1",
      100,
    );
    expect(seen.op).toBe("file.tree");
    expect(out).toEqual(["a", "b"]);
  });

  it("bridgeGitStatus sends git.status and returns the result", async () => {
    const seen: { op?: string } = {};
    const status = {
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      conflictState: null,
    };
    const out = await bridgeGitStatus(
      fakeBridge(
        { type: "WORKSPACE_RESPONSE", op: "git.status", result: status },
        seen,
      ),
      "ws1",
    );
    expect(seen.op).toBe("git.status");
    expect(out).toEqual(status);
  });

  it.each([false, true, undefined])("only requests Cloud first-push authority when needed (%s)", async firstPushProbeNeeded => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const result = { staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null };
    const firstPush = firstPushProbeNeeded === false ? null : { branch: "trunk", committed: false };
    const request = vi.fn(async (message: { params: Record<string, unknown> }) => ({
      type: "WORKSPACE_RESPONSE", op: "git.status",
      result: message.params.includeFirstPush ? { ...result, firstPush } : { ...result, firstPushProbeNeeded },
    }));
    const bridge = { request } as unknown as RuntimeClient;
    expect(await bridgeGitStatus(bridge, cloudWorkspaceKey(target), { includeFirstPush: true })).toMatchObject({ firstPush });
    expect(request.mock.calls.map(([message]) => Boolean(message.params.includeFirstPush))).toEqual(
      firstPushProbeNeeded === false ? [false] : [false, true],
    );
  });

  it("bridgeGitChangeCounts sends git.changeCounts and returns all four totals", async () => {
    const seen: { op?: string } = {};
    const counts = { all: 7, uncommitted: 7, staged: 5, unstaged: 5 };
    const out = await bridgeGitChangeCounts(
      fakeBridge(
        {
          type: "WORKSPACE_RESPONSE",
          op: "git.changeCounts",
          result: counts,
        },
        seen,
      ),
      "ws1",
    );
    expect(seen.op).toBe("git.changeCounts");
    expect(out).toEqual(counts);
  });

  it("bridgeGitChangeLineCounts sends git.changeLineCounts and returns the pair", async () => {
    const seen: { op?: string } = {};
    const out = await bridgeGitChangeLineCounts(
      fakeBridge(
        {
          type: "WORKSPACE_RESPONSE",
          op: "git.changeLineCounts",
          result: { additions: 1500, deletions: 240 },
        },
        seen,
      ),
      "ws1",
    );
    expect(seen.op).toBe("git.changeLineCounts");
    expect(out).toEqual({ additions: 1500, deletions: 240 });
  });

  it("reads an engine that predates git.changeLineCounts as no changes", async () => {
    // An older engine answers the unknown op with an empty result rather than
    // an error; that must not reach a tab as "+NaN".
    const out = await bridgeGitChangeLineCounts(
      fakeBridge({
        type: "WORKSPACE_RESPONSE",
        op: "git.changeLineCounts",
        result: {},
      }),
      "ws1",
    );
    expect(out).toEqual({ additions: 0, deletions: 0 });
  });

  it("bridgeGitDiff sends git.diff and returns hunks", async () => {
    const res = { hunks: [{ filePath: "a" }], patch: "p" };
    const out = await bridgeGitDiff(
      fakeBridge({ type: "WORKSPACE_RESPONSE", op: "git.diff", result: res }),
      { workspaceId: "ws1", filePath: "a", against: "HEAD" },
    );
    expect(out).toEqual(res);
  });

  it.each<ChangesHistory>([
    { kind: "last-turn" },
    { kind: "turns" },
    {
      kind: "turn-range",
      from: { chatId: "chat", turnId: "first" },
      to: { chatId: "chat", turnId: "last" },
    },
    { kind: "commits" },
    { kind: "commit-range", from: "a".repeat(40), to: "b".repeat(40) },
  ])(
    "forwards the $kind comparison to the engine instead of falling back to unstaged",
    async (history) => {
      let sent: unknown;
      const bridge = {
        request: async (message: unknown) => {
          sent = message;
          return {
            type: "WORKSPACE_RESPONSE",
            op: "git.diff",
            result: { hunks: [] },
          };
        },
      } as unknown as RuntimeClient;
      await bridgeGitDiff(bridge, {
        workspaceId: "workspace",
        filePath: "cities/example.md",
        history,
        rawPatch: true,
        fullContext: true,
        summaryLimit: 1000,
      });
      expect(sent).toMatchObject({
        type: "WORKSPACE_REQUEST",
        op: "git.diff",
        params: {
          workspaceId: "workspace",
          filePath: "cities/example.md",
          history,
          rawPatch: true,
          fullContext: true,
          summaryLimit: 1000,
        },
      });
    },
  );

  it("bridgeGitCommit sends git.commit (a WRITE op) and returns the result", async () => {
    const seen: { op?: string } = {};
    const out = await bridgeGitCommit(
      fakeBridge(
        {
          type: "WORKSPACE_RESPONSE",
          op: "git.commit",
          result: { sha: "abc", branch: "main" },
        },
        seen,
      ),
      { workspaceId: "ws1", message: "hi" },
    );
    expect(seen.op).toBe("git.commit");
    expect(out).toEqual({ sha: "abc", branch: "main" });
  });

  it("bridgeGitShow sends git.show and returns { files, patch }", async () => {
    const seen: { op?: string } = {};
    const res = { files: [{ path: "a" }], patch: "diff --git a/a b/a\n" };
    const out = await bridgeGitShow(
      fakeBridge(
        { type: "WORKSPACE_RESPONSE", op: "git.show", result: res },
        seen,
      ),
      { workspaceId: "ws1", sha: "deadbeef" },
    );
    expect(seen.op).toBe("git.show");
    expect(out).toEqual(res);
  });

  it("bridgeGitBlame sends git.blame for one file and returns its commits and ranges", async () => {
    const seen: { op?: string; params?: Record<string, unknown> } = {};
    const res = {
      commits: { abc: { author: "Ada", authorTime: 1, summary: "First" } },
      ranges: [{ sha: "abc", start: 1, count: 2 }],
      lines: 2,
    };
    const out = await bridgeGitBlame(
      fakeBridge(
        { type: "WORKSPACE_RESPONSE", op: "git.blame", result: res },
        seen,
      ),
      { workspaceId: "ws1", filePath: "src/a.ts" },
    );
    expect(seen.op).toBe("git.blame");
    expect(out).toEqual(res);
  });

  it("a WORKSPACE_ERROR (e.g. APPROVAL_DENIED) on a write rejects", async () => {
    await expect(
      bridgeGitCommit(
        fakeBridge({
          type: "WORKSPACE_ERROR",
          op: "git.commit",
          code: "APPROVAL_DENIED",
          message: "host denied",
        }),
        { workspaceId: "ws1", message: "x" },
      ),
    ).rejects.toThrow("host denied");
  });

  it("preserves a WORKSPACE_ERROR code and remediation", async () => {
    const failure = bridgeGitCommit(
      fakeBridge({
        type: "WORKSPACE_ERROR",
        op: "git.commit",
        code: "GIT_COMMAND_FAILED",
        message: "commit failed",
        remediation: "Resolve the index conflict first.",
      }),
      { workspaceId: "ws1", message: "x" },
    );
    await expect(failure).rejects.toMatchObject({
      code: "GIT_COMMAND_FAILED",
      remediation: "Resolve the index conflict first.",
    });
  });

  it("bridgeGitLog unwraps { commits }; bridgeGitBranches unwraps { branches }", async () => {
    const log = await bridgeGitLog(
      fakeBridge({
        type: "WORKSPACE_RESPONSE",
        op: "git.log",
        result: { commits: [{ sha: "a" }] },
      }),
      { workspaceId: "ws1", limit: 10 },
    );
    expect(log).toEqual([{ sha: "a" }]);
    const branches = await bridgeGitBranches(
      fakeBridge({
        type: "WORKSPACE_RESPONSE",
        op: "git.branches",
        result: { branches: [{ name: "main" }] },
      }),
      "ws1",
    );
    expect(branches).toEqual([{ name: "main" }]);
  });
});

describe("workspace archive / restore bridge", () => {
  it("never sends an unrestricted deletion when removing a repository", async () => {
    const request = vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { ok: true } }));
    await bridgeWorkspaceDelete({ request } as unknown as RuntimeClient, {
      workspaceId: "ws1", includeBranch: false, expectedRepoRoot: "/code/one", expectedUncommitted: 2,
    });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      op: "workspace.deleteFromRepository", params: { workspaceId: "ws1", expectedRepoRoot: "/code/one", expectedUncommitted: 2 },
    }), 60_000);
  });

  it("asks for deleted chats only when they belong to the removal", async () => {
    const request = vi.fn(async (message: { op: string }) => ({ type: "WORKSPACE_RESPONSE", op: message.op, result: { ok: true } }));
    const bridge = { request } as unknown as RuntimeClient;
    await bridgeProjectRemove(bridge, "/code/one");
    await bridgeProjectRemove(bridge, "/code/one", { folder: "/link", keep: ["shown"] });
    await bridgeChatDeleteUnused(bridge, "chat-1", true);
    expect(request.mock.calls.map(([message]) => (message as unknown as { params: unknown }).params)).toEqual([
      { repoRoot: "/code/one" },
      { repoRoot: "/code/one", deleteChats: true, chatFolder: "/link", keepChats: ["shown"] },
      { id: "chat-1", ifUnused: true, draft: true },
    ]);
  });

  it("uses a separate RPC for missing-only deletion so older engines fail closed", async () => {
    const request = vi.fn(async () => ({
      type: "WORKSPACE_RESPONSE",
      op: "workspace.deleteMissing",
      result: { ok: true },
    }));
    await bridgeWorkspaceDelete({ request } as unknown as RuntimeClient, {
      workspaceId: "ws1",
      includeBranch: false,
      missingOnly: true,
    });
    expect(request.mock.calls[0]).toEqual([
      expect.objectContaining({ op: "workspace.deleteMissing", params: { workspaceId: "ws1" } }),
      60_000,
    ]);
  });

  it("gives permanent deletion the long lifecycle timeout", async () => {
    let timeoutMs: number | undefined;
    const bridge = {
      request: async (
        _msg: { type: string; op?: string },
        timeout?: number,
      ) => {
        timeoutMs = timeout;
        return {
          type: "WORKSPACE_RESPONSE",
          op: "workspace.delete",
          result: { ok: true },
        };
      },
    } as unknown as RuntimeClient;
    await bridgeWorkspaceDelete(bridge, {
      workspaceId: "ws1",
      includeBranch: false,
    });
    expect(timeoutMs).toBe(60_000);
  });

  it("bridgeWorkspaceLifecycleStatus sends the exact local recovery probe", async () => {
    const seen: { op?: string; type?: string } = {};
    const result = {
      active: true,
      operation: "archive" as const,
      phase: "prepared",
      startedAt: 123,
    };
    await expect(
      bridgeWorkspaceLifecycleStatus(
        fakeBridge(
          {
            type: "WORKSPACE_RESPONSE",
            op: "workspace.lifecycleStatus",
            result,
          },
          seen,
        ),
        "ws1",
      ),
    ).resolves.toEqual(result);
    expect(seen).toEqual({
      type: "WORKSPACE_REQUEST",
      op: "workspace.lifecycleStatus",
    });
  });

  it("bridgeWorkspaceCreateFromBranchStatus sends the exact repo+branch recovery probe", async () => {
    const seen: { op?: string; type?: string } = {};
    const result = {
      active: true,
      operation: "create" as const,
      phase: null,
      startedAt: 123,
      workspace: null,
    };
    await expect(
      bridgeWorkspaceCreateFromBranchStatus(
        fakeBridge(
          {
            type: "WORKSPACE_RESPONSE",
            op: "workspace.createFromBranchStatus",
            result,
          },
          seen,
        ),
        {
          repoRoot: "/repo",
          repoSlug: "owner/repo",
          branchName: "feature/a",
        },
      ),
    ).resolves.toEqual(result);
    expect(seen).toEqual({
      type: "WORKSPACE_REQUEST",
      op: "workspace.createFromBranchStatus",
    });
  });

  it("carries the intent-time organization through branch and adoption requests", async () => {
    const fromBranch: { params?: Record<string, unknown> } = {};
    await bridgeWorkspaceCreateFromBranch(
      {
        request: async (message: { params?: Record<string, unknown> }) => {
          fromBranch.params = message.params;
          return {
            type: "WORKSPACE_RESPONSE",
            op: "workspace.createFromBranch",
            result: { workspaceId: "ws1", branch: "feature/a", path: "/wt/a" },
          };
        },
      } as unknown as RuntimeClient,
      {
        repoRoot: "/repo",
        branchName: "feature/a",
        organizationId: "org_active",
      },
    );
    expect(fromBranch.params).toMatchObject({
      organizationId: "org_active",
    });

    const adopted: { params?: Record<string, unknown> } = {};
    await bridgeWorkspaceAdoptExisting(
      {
        request: async (message: { params?: Record<string, unknown> }) => {
          adopted.params = message.params;
          return {
            type: "WORKSPACE_RESPONSE",
            op: "workspace.adoptExisting",
            result: {
              workspaceId: "ws2",
              branch: "feature/b",
              path: "/wt/b",
            },
          };
        },
      } as unknown as RuntimeClient,
      {
        repoRoot: "/repo",
        worktreePath: "/wt/b",
        branchName: "feature/b",
        organizationId: "org_active",
      },
    );
    expect(adopted.params).toMatchObject({
      organizationId: "org_active",
    });
  });

  it("bridgeWorkspaceArchive sends workspace.archive with the args + returns the result", async () => {
    const seen: { op?: string; type?: string } = {};
    const out = await bridgeWorkspaceArchive(
      fakeBridge(
        {
          type: "WORKSPACE_RESPONSE",
          op: "workspace.archive",
          result: { archivedAt: 123, stashRef: "deadbeef" },
        },
        seen,
      ),
      { workspaceId: "ws1", stashUncommitted: true },
    );
    expect(seen.type).toBe("WORKSPACE_REQUEST");
    expect(seen.op).toBe("workspace.archive");
    expect(out).toEqual({ archivedAt: 123, stashRef: "deadbeef" });
  });

  it("bridgeWorkspaceRestore sends workspace.restore + returns adaptations/conflicts", async () => {
    const seen: { op?: string; type?: string } = {};
    const result = {
      restoredAt: 456,
      conflicts: ["a.txt"],
      path: "/wt/ws1-2",
      branch: "zeros/foo-restored",
      adaptations: [
        'The original folder was in use, so the workspace was restored to "ws1-2".',
      ],
    };
    const out = await bridgeWorkspaceRestore(
      fakeBridge(
        { type: "WORKSPACE_RESPONSE", op: "workspace.restore", result },
        seen,
      ),
      { workspaceId: "ws1" },
    );
    expect(seen.op).toBe("workspace.restore");
    expect(out).toEqual(result);
  });

  it.each([{ archiveInUse: true }, { unpushedHead: "a".repeat(40) }, { unsavedSubmodules: ["vendor/lib"] },
    { unsavedSubmodules: ["backend"], archiveLoss: { files: 2, commits: 1, unchecked: 0, unreadable: 0 } }])(
    "preserves archive retry and confirmation fields (%j)", async (context) => {
      await expect(bridgeWorkspaceArchive(fakeBridge({
        type: "WORKSPACE_ERROR", op: "workspace.archive", code: "VALIDATION_FAILED", message: "Archive deferred", context,
      }), { workspaceId: "ws1" })).rejects.toMatchObject({ code: "VALIDATION_FAILED", context });
    },
  );

  it("propagates a WORKSPACE_ERROR from archive", async () => {
    await expect(
      bridgeWorkspaceArchive(
        fakeBridge({
          type: "WORKSPACE_ERROR",
          op: "workspace.archive",
          code: "VALIDATION_FAILED",
          message: "adopted worktree can't be archived",
        }),
        { workspaceId: "ws1" },
      ),
    ).rejects.toThrow("adopted worktree can't be archived");
  });
});

describe("git/gh write timeouts", () => {
  function timeoutBridge(
    op: string,
    result: unknown,
    seen: { timeoutMs?: number },
  ): RuntimeClient {
    return {
      request: async (
        _msg: { type: string; op?: string },
        timeout?: number,
      ) => {
        seen.timeoutMs = timeout;
        return { type: "WORKSPACE_RESPONSE", op, result };
      },
    } as unknown as RuntimeClient;
  }

  // A network timeout can hide a successful mutation, so these writes use a separate budget.
  it.each([
    [
      "git.push",
      (b: RuntimeClient) => bridgeGitPush(b, { workspaceId: "ws1" }),
    ],
    [
      "git.pull",
      (b: RuntimeClient) =>
        bridgeGitPull(b, { workspaceId: "ws1", strategy: "rebase" }),
    ],
    [
      "git.fetch",
      (b: RuntimeClient) => bridgeGitFetch(b, { workspaceId: "ws1" }),
    ],
    [
      "git.rebase",
      (b: RuntimeClient) =>
        bridgeGitRebase(b, { workspaceId: "ws1", ontoBranch: "main" }),
    ],
    [
      "gh.prCreate",
      (b: RuntimeClient) =>
        bridgeGhPrCreate(b, { workspaceId: "ws1", title: "t", body: "b" }),
    ],
    [
      "gh.prMarkReady",
      (b: RuntimeClient) =>
        bridgeGhPrMarkReady(b, { workspaceId: "ws1", prNumber: 7 }),
    ],
    [
      "gh.prMerge",
      (b: RuntimeClient) =>
        bridgeGhPrMerge(b, {
          workspaceId: "ws1",
          prNumber: 7,
          method: "squash",
        }),
    ],
    [
      "gh.prRerunFailed",
      (b: RuntimeClient) =>
        bridgeGhPrRerunFailed(b, { workspaceId: "ws1", prNumber: 7, headSha: "a".repeat(40) }),
    ],
    [
      "gh.prSync",
      (b: RuntimeClient) => bridgeGhPrSync(b, "ws1"),
    ],
  ] as const)("network-bound %s gets the 60s budget", async (op, run) => {
    const seen: { timeoutMs?: number } = {};
    await run(timeoutBridge(op, {}, seen));
    expect(seen.timeoutMs).toBe(60_000);
  });

  // Large checkouts or local hooks can exceed the ordinary request budget without touching the network.
  it.each([
    [
      "git.commit",
      (b: RuntimeClient) =>
        bridgeGitCommit(b, { workspaceId: "ws1", message: "m" }),
    ],
    [
      "git.stage",
      (b: RuntimeClient) =>
        bridgeGitStage(b, { workspaceId: "ws1", paths: [] }),
    ],
  ] as const)("local %s gets the 30s budget", async (op, run) => {
    const seen: { timeoutMs?: number } = {};
    await run(timeoutBridge(op, { sha: "s", branch: "b" }, seen));
    expect(seen.timeoutMs).toBe(30_000);
  });
});

describe("checkout-free GitHub branch listing", () => {
  it("passes owner/repo on the existing workspace bridge and returns the branch shape", async () => {
    const request = vi.fn().mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: [{ name: "main", isDefault: true }] });
    const rows = await bridgeGhBranchList({ request } as unknown as RuntimeClient, { owner: "example", repo: "project" });
    expect(rows).toEqual([{ name: "main", isDefault: true }]);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: "WORKSPACE_REQUEST", op: "gh.branchList", params: { owner: "example", repo: "project" } }), expect.anything());
  });
  it("preserves the engine's closed GitHub read error code", async () => {
    const request = vi.fn().mockResolvedValue({ type: "WORKSPACE_ERROR", op: "gh.branchList", code: "NOT_AUTHENTICATED", message: "Connect GitHub to list branches." });
    await expect(bridgeGhBranchList({ request } as unknown as RuntimeClient, { owner: "example", repo: "project" }))
      .rejects.toMatchObject({ code: "NOT_AUTHENTICATED", message: "Connect GitHub to list branches." });
  });
});
