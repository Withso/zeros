import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const state = vi.hoisted(() => ({ generation: 0, session: vi.fn(), source: vi.fn() }));
vi.mock("../../features/auth/auth-store", () => ({ getSession: state.session }));
vi.mock("../../features/team/team-store", () => ({ getOrganizationStoreGeneration: () => state.generation }));
vi.mock("../cloud-github", () => ({ authorizeCloudGithubSource: state.source }));
vi.mock("../../features/team/control-plane", () => ({
  CONTROL_PLANE_URL: "https://api.example.test", ControlPlaneError: class extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  },
}));
import { editCloudV2Chat, getCloudV2BuildLog, listCloudV2Workspaces } from "../cloud-v2";
import { retryableCloudRequest } from "../cloud-request-retry";
import { CloudWorkspaceDocumentSchema, changeCloudWorkspaceLifecycle, cloudAccountRequest, createCloudWorkspaceDocument,
  getCloudWorkspaceDocument } from "../cloud-workspaces";

function v2Workspace(id: string, state: string) {
  return {
    id, organizationId: id, creatorUserId: id, name: "Workspace", repository: "sample/repo", branch: "zeros/workspace",
    baseBranch: "main", state, errorCode: null, createdAt: "2026-10-04T00:00:00.000Z", updatedAt: "2026-10-04T00:00:00.000Z",
    version: 2, capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] },
  };
}
const session = { access_token: "synthetic-session", user: { sub: "user_provider_subject_sentinel", accountId: "55555555-5555-4555-8555-555555555555" } };
beforeEach(() => { state.generation = 0; state.session.mockReset(); state.source.mockReset(); });
afterEach(() => vi.unstubAllGlobals());

describe("cloud request account boundaries", () => {
  it("takes a reply without content as done", async () => {
    state.session.mockResolvedValue(session);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await expect(cloudAccountRequest("/v1/test", z.unknown(), { body: {}, idempotencyKey: "removal", method: "DELETE" })).resolves.toBeNull();
    await expect(cloudAccountRequest("/v1/test", z.object({ ok: z.boolean() }))).rejects.toThrow();
  });

  it("retains retry classification when a successful Cloud response disconnects during the body", async () => {
    state.session.mockResolvedValue(session);
    const interrupted = new TypeError("terminated");
    let sentChunk = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sentChunk) controller.error(interrupted);
        else {
          sentChunk = true;
          controller.enqueue(new TextEncoder().encode('{"result":'));
        }
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    const error = await cloudAccountRequest("/v1/history", z.unknown()).catch((error: unknown) => error);
    expect(sentChunk).toBe(true);
    expect(retryableCloudRequest(error)).toBe(true);
  });

  it("does not classify a fully downloaded malformed body as a network failure", async () => {
    state.session.mockResolvedValue(session);
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"result":')));
    const error = await cloudAccountRequest("/v1/history", z.unknown()).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SyntaxError);
    expect(retryableCloudRequest(error)).toBe(false);
  });

  it.each([
    ["45", 45_000],
    [new Date(240_000).toUTCString(), 120_000],
  ])("keeps the retry delay on an HTTP 429 with a non-JSON gateway body (%s)", async (header, delay) => {
    state.session.mockResolvedValue(session);
    vi.spyOn(Date, "now").mockReturnValue(120_000);
    try {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("Too many requests", {
        status: 429, headers: { "Retry-After": header },
      })));
      await expect(cloudAccountRequest("/v1/test", z.unknown())).rejects.toMatchObject({ status: 429, retryAfterMs: delay });
    } finally { vi.restoreAllMocks(); }
  });

  it("reads a build log as plain text, while its refusal stays a structured error", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111";
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe(`https://api.example.test/v1/cloud-v2/organizations/${id}/computer/builds/${id}/log`);
      return new Response("step 1\n{\"not\": json", { headers: { "content-type": "text/plain" } });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(getCloudV2BuildLog(id, id)).resolves.toBe("step 1\n{\"not\": json");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "forbidden", message: "Admins only." } }, { status: 403 })));
    await expect(getCloudV2BuildLog(id, id)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("keeps the server's recovery details on its error, and nothing that is not an object", async () => {
    state.session.mockResolvedValue(session);
    const refusal = (details: unknown) => Response.json({ error: { code: "github_diff_unavailable", message: "No diff.", details } }, { status: 422 });
    vi.stubGlobal("fetch", vi.fn(async () => refusal({ reason: "too_large" })));
    await expect(cloudAccountRequest("/v1/test", z.unknown())).rejects.toMatchObject({ status: 422, code: "github_diff_unavailable",
      details: { reason: "too_large" } });
    vi.stubGlobal("fetch", vi.fn(async () => refusal("too_large")));
    const error = await cloudAccountRequest("/v1/test", z.unknown()).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "github_diff_unavailable" });
    expect(error).not.toHaveProperty("details");
  });

  it("negotiates and decodes titles of 200 code points in the catalog", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111";
    const title = "a" + "🙂".repeat(199);
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("x-zeros-client-features")).toBe("workspace-title-code-points");
      return Response.json({ workspaces: [{ ...v2Workspace(id, "running"), title }] });
    });
    vi.stubGlobal("fetch", fetch);
    const result = await listCloudV2Workspaces(id);
    expect(result.workspaces[0]?.title).toBe(title);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("starts, stops and deletes through the v2 lifecycle endpoints", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111";
    const fetch = vi.fn(async () => Response.json({ workspace: v2Workspace(id, "starting") })); vi.stubGlobal("fetch", fetch);
    const target = { organizationId: id, workspaceId: id };
    expect((await changeCloudWorkspaceLifecycle(target, "wake", "fixture-intent", "interaction")).status).toBe("waking");
    expect(fetch).toHaveBeenLastCalledWith(`https://api.example.test/v1/cloud-v2/workspaces/${id}/start`,
      expect.objectContaining({ method: "POST", body: "{}" }));
    // Archive is its own v2 operation: a plain stop would never become archived.
    await changeCloudWorkspaceLifecycle(target, "archive", "fixture-archive");
    expect(fetch).toHaveBeenLastCalledWith(`https://api.example.test/v1/cloud-v2/workspaces/${id}/archive`, expect.objectContaining({ method: "POST" }));
    await changeCloudWorkspaceLifecycle(target, "delete", "fixture-delete");
    expect(fetch).toHaveBeenLastCalledWith(`https://api.example.test/v1/cloud-v2/workspaces/${id}`, expect.objectContaining({ method: "DELETE" }));
  });
  it("restarts through its own v2 endpoint and surfaces a workspace that cannot restart yet", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111", target = { organizationId: id, workspaceId: id };
    const fetch = vi.fn(async () => Response.json({ workspace: v2Workspace(id, "stopping") }, { status: 202 })); vi.stubGlobal("fetch", fetch);
    expect((await changeCloudWorkspaceLifecycle(target, "restart", "fixture-restart")).status).toBe("stopping");
    expect(fetch).toHaveBeenLastCalledWith(`https://api.example.test/v1/cloud-v2/workspaces/${id}/restart`, expect.objectContaining({ method: "POST", body: "{}" }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "workspace_unavailable", message: "The workspace cannot restart yet." } }, { status: 409 })));
    await expect(changeCloudWorkspaceLifecycle(target, "restart", "fixture-restart-2")).rejects.toMatchObject({ status: 409, code: "workspace_unavailable" });
  });
  it("edits a chat through the control-plane route, which never needs the VM", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111", target = { organizationId: id, workspaceId: id };
    const fetch = vi.fn(async () => Response.json({ chat: { id: "chat/1", title: "Renamed", archived: false } })); vi.stubGlobal("fetch", fetch);
    await expect(editCloudV2Chat(target, "chat/1", { title: "Renamed" })).resolves.toEqual({ id: "chat/1", title: "Renamed", archived: false });
    expect(fetch).toHaveBeenLastCalledWith(`https://api.example.test/v1/cloud-v2/workspaces/${id}/chats/chat%2F1/edit`,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ title: "Renamed" }) }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ chat: { id: "other", title: "x", archived: true } })));
    await expect(editCloudV2Chat(target, "chat/1", { archived: true })).rejects.toThrow("identity");
  });

  it("enables take-back only when this workspace advertises it", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111", target = { organizationId: id, workspaceId: id };
    for (const promptTakeBack of [1, undefined, 2, "1"]) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ workspace: { ...v2Workspace(id, "stopped"), promptTakeBack } })));
      expect((await getCloudWorkspaceDocument(target, "events")).capabilities.promptTakeBack).toBe(promptTakeBack === 1 ? 1 : undefined);
    }
  });

  it("enables chat edits only from a top-level chatEdits: 1 on the workspace", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111", target = { organizationId: id, workspaceId: id };
    for (const [extra, expected] of [[{ chatEdits: 1 }, 1], [{}, undefined], [{ chatEdits: 2 }, undefined], [{ chatEdits: "1" }, undefined]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ workspace: { ...v2Workspace(id, "stopped"), ...extra } })));
      expect((await getCloudWorkspaceDocument(target, "events")).capabilities.chatEdits).toBe(expected);
    }
  });

  it("shows a stopped workspace with an archive mark as archived, and only then", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111", target = { organizationId: id, workspaceId: id };
    const archivedAt = "2026-10-05T00:00:00.000Z";
    for (const [state, mark, status] of [["stopped", archivedAt, "archived"], ["failed", archivedAt, "archived"], ["stopping", archivedAt, "stopping"],
      ["stopped", null, "stopped"], ["running", null, "ready"]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ workspace: { ...v2Workspace(id, state), archivedAt: mark } })));
      expect((await getCloudWorkspaceDocument(target, "events")).status).toBe(status);
    }
  });
  it("preserves optional server-derived edit access without inferring it from legacy write access", () => {
    const capabilities = { canWrite: true, canManage: false, canStart: false, startUnavailableReason: null };
    expect(CloudWorkspaceDocumentSchema.shape.capabilities.parse(capabilities).canEdit).toBeUndefined();
    for (const canEdit of [true, false]) expect(CloudWorkspaceDocumentSchema.shape.capabilities.parse({ ...capabilities, canEdit }).canEdit).toBe(canEdit);
  });
  it("preserves the outbox capability through the v2 and shared document boundaries", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111", row = v2Workspace(id, "running");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ workspace: { ...row, capabilities: { ...row.capabilities, promptOutbox: 1 } } })));
    expect(CloudWorkspaceDocumentSchema.parse(await getCloudWorkspaceDocument({ organizationId: id, workspaceId: id }, "events")).capabilities.promptOutbox).toBe(1);
    expect(CloudWorkspaceDocumentSchema.shape.capabilities.parse({ canWrite: true, canManage: true, canStart: false, startUnavailableReason: null }).promptOutbox).toBeUndefined();
  });
  it("maps a v2 workspace into the shared document and rejects a changed identity", async () => {
    state.session.mockResolvedValue(session);
    const id = "11111111-1111-4111-8111-111111111111";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ workspace: v2Workspace(id, "running") })));
    const document = await getCloudWorkspaceDocument({ organizationId: id, workspaceId: id }, "events");
    expect(CloudWorkspaceDocumentSchema.parse(document)).toMatchObject({
      status: "ready", placement: "cloud", repository: { owner: "sample", name: "repo", revision: "main" },
      capabilities: { canWrite: true, canEdit: true, canStart: false },
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ workspace: { ...v2Workspace(id, "running"), id: "22222222-2222-4222-8222-222222222222" } })));
    await expect(getCloudWorkspaceDocument({ organizationId: id, workspaceId: id }, "events")).rejects.toThrow("identity");
  });
  it("captures the account before its first asynchronous boundary", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    state.session.mockResolvedValue(session);
    const pending = cloudAccountRequest("/v1/test", z.object({ ok: z.boolean() }), {
      body: {}, idempotencyKey: "clicked-under-original-account",
    });
    state.generation++;
    await expect(pending).rejects.toThrow(/account changed/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not dispatch a mutation when the account changes during token refresh", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    state.session.mockImplementation(async () => { state.generation++; return session; });
    await expect(cloudAccountRequest("/v1/test", z.object({ ok: z.boolean() }), {
      body: {}, idempotencyKey: "test-operation",
    })).rejects.toThrow(/account changed/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not publish a response from a retired account", async () => {
    state.session.mockResolvedValue(session);
    vi.stubGlobal("fetch", vi.fn(async () => { state.generation++; return Response.json({ ok: true }); }));
    await expect(cloudAccountRequest("/v1/test", z.object({ ok: z.boolean() }))).rejects.toThrow(/account changed/i);
  });

  it("does not use desktop personal source proofs for v2 template creation", async () => {
    state.session.mockResolvedValue(session);
    const fetch = vi.fn(async () => Response.json({ error: {
      code: "github_cloud_source_authorization_required", message: "Refresh source access",
    } }, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await expect(createCloudWorkspaceDocument({
      organizationId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "workspace-intent",
      repository: { owner: "example", name: "repository" },
    })).rejects.toMatchObject({ code: "github_cloud_source_authorization_required" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(state.source).not.toHaveBeenCalled();
  });
});
