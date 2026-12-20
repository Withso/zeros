import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpControlClient, MCP_CONTROL_MAX_BYTES, mcpResolveFeatures } from "../mcp-control-client";
import { GithubAccessError } from "../cloud-github-client";

const organizationId = "11111111-1111-4111-8111-111111111111";
const runtimeId = "22222222-2222-4222-8222-222222222222";
const serverId = "33333333-3333-4333-8333-333333333333";
const request = () => ({ type: "mcp.request", requestId: randomUUID(), action: "resolve", organizationId, repository: "fixture/repo", runtimeId });
const session = { provider: "workos" as const, sub: "fixture-sub", accountId: "fixture-account", sessionId: "fixture-session", accessToken: "fixture-zeros-bearer" };
const server = { id: serverId, name: "fixture", transport: "stdio", command: "tool", env: { MCP_KEY: "fixture-mcp-secret" } };
const clients: McpControlClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.useRealTimers(); });
function fixture(admitRepository?: (input: { organizationId: string; repository: string }) => Promise<void>, baseUrl = "https://api.example.test",
  resolveFeatures?: () => readonly string[]) {
  let current = true, identity: typeof session | null = session, changed: (() => void) | undefined;
  const output: Array<Record<string, any>> = [];
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ servers: [server] }));
  const client = new McpControlClient({ session: async () => identity, baseUrl: () => baseUrl, fetch: fetcher,
    current: () => current, write: line => { output.push(JSON.parse(line)); return true; },
    onSessionChanged: listener => { changed = listener; return () => { changed = undefined; }; },
    ...(admitRepository ? { admitRepository } : {}),
    ...(resolveFeatures ? { resolveFeatures } : {}),
  });
  clients.push(client);
  return { client, output, fetcher, replaceChild: () => { current = false; }, account: (next: typeof session | null) => { identity = next; changed?.(); } };
}
function gate() { let release!: () => void; return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() }; }

describe("main private MCP control courier", () => {
  it("resolves through the selected native account and delivers only the exact child response", async () => {
    const f = fixture(), value = request();
    expect(await f.client.receive(value)).toBe(true);
    expect(f.fetcher).toHaveBeenCalledWith(`https://api.example.test/v1/organizations/${organizationId}/extensions/mcp/resolve`, expect.objectContaining({
      method: "POST", redirect: "error", headers: expect.objectContaining({ authorization: "Bearer fixture-zeros-bearer" }),
      body: JSON.stringify({ repository: "fixture/repo", runtime: { kind: "local", id: runtimeId, admitted: true } }),
    }));
    expect(f.output).toEqual([{ type: "host.mcp.response", requestId: value.requestId, data: { accountId: session.accountId, servers: [server] } }]);
    expect(JSON.stringify(f.output)).not.toContain(session.accessToken);
  });

  it("asks for both run on resolve and authorization only in the channels that ship it", async () => {
    expect(mcpResolveFeatures("dev")).toEqual(["both-run-v1", "both-run-local-v1", "tool-permissions-v1", "mcp-labels-v1", "member-tool-rules-v1", "member-choices-v1", "mcp-owners-v1", "mcp-editable-v1", "mcp-tool-account-v1"]);
    expect(mcpResolveFeatures("alpha")).toEqual(["both-run-v1", "both-run-local-v1", "tool-permissions-v1", "mcp-labels-v1", "member-tool-rules-v1", "member-choices-v1", "mcp-owners-v1", "mcp-editable-v1", "mcp-tool-account-v1"]);
    // Every channel's gateway asks before a tool set to Ask runs (B16), shows labels (D21), applies a member's own rules (U9)
    // and shows Off for this repository (U6).
    expect(mcpResolveFeatures("stable")).toEqual(["tool-permissions-v1", "mcp-labels-v1", "member-tool-rules-v1", "member-choices-v1", "mcp-owners-v1", "mcp-editable-v1", "mcp-tool-account-v1"]);
    const released = fixture();
    await released.client.receive(request());
    expect(Object.keys(released.fetcher.mock.calls[0]![1]!.headers as object)).toEqual(["authorization", "content-type"]);
    const f = fixture(undefined, undefined, () => mcpResolveFeatures("dev"));
    await f.client.receive(request());
    f.fetcher.mockImplementation(async () => Response.json({ headers: {} }));
    await f.client.receive({ ...request(), action: "authorization", serverId, accountId: session.accountId });
    expect(f.fetcher.mock.calls.map(call => (call[1]!.headers as Record<string, string>)["x-zeros-mcp-features"]))
      .toEqual(Array.from({ length: 2 }, () => "both-run-v1,both-run-local-v1,tool-permissions-v1,mcp-labels-v1,member-tool-rules-v1,member-choices-v1,mcp-owners-v1,mcp-editable-v1,mcp-tool-account-v1"));
    expect(f.output.map(message => message.error)).toEqual([undefined, undefined]);
  });

  it("passes on that both run applied only when the control plane says so (D49)", async () => {
    const f = fixture(undefined, undefined, () => mcpResolveFeatures("dev"));
    f.fetcher.mockImplementation(async () => Response.json({ servers: [server], bothRun: true }));
    const value = request();
    await f.client.receive(value);
    expect(f.output).toEqual([{ type: "host.mcp.response", requestId: value.requestId, data: { accountId: session.accountId, servers: [server], bothRun: true } }]);
    f.fetcher.mockImplementation(async () => Response.json({ servers: [server], bothRun: false }));
    await f.client.receive({ ...request(), requestId: randomUUID() });
    expect(f.output[1]).toHaveProperty("error");
  });

  it("passes on the servers the person's choices left out of the repository (U6)", async () => {
    const f = fixture(undefined, undefined, () => mcpResolveFeatures("stable"));
    const omitted = [{ id: "44444444-4444-4444-8444-444444444444", name: "Notion", reason: "excluded" }];
    f.fetcher.mockImplementation(async () => Response.json({ servers: [server], omitted }));
    const value = request();
    await f.client.receive(value);
    expect(f.output).toEqual([{ type: "host.mcp.response", requestId: value.requestId, data: { accountId: session.accountId, servers: [server], omitted } }]);
    f.fetcher.mockImplementation(async () => Response.json({ servers: [server], omitted: [{ id: "not-a-server", name: "Notion", reason: "excluded" }] }));
    await f.client.receive({ ...request(), requestId: randomUUID() });
    expect(f.output[1]).toHaveProperty("error");
  });

  it("passes on the control plane's labels for servers it renamed (D21)", async () => {
    const f = fixture(undefined, undefined, () => mcpResolveFeatures("dev"));
    const labels = { [server.id]: "Linear · Acme" };
    f.fetcher.mockImplementation(async () => Response.json({ servers: [server], bothRun: true, labels }));
    const value = request();
    await f.client.receive(value);
    expect(f.output).toEqual([{ type: "host.mcp.response", requestId: value.requestId, data: { accountId: session.accountId, servers: [server], bothRun: true, labels } }]);
    f.fetcher.mockImplementation(async () => Response.json({ servers: [server], labels: { "not-a-server": "x" } }));
    await f.client.receive({ ...request(), requestId: randomUUID() });
    expect(f.output[1]).toHaveProperty("error");
  });

  it("requires the expected account for authorization and fences A to B to A during I/O", async () => {
    const f = fixture(), value = { ...request(), action: "authorization", serverId };
    await f.client.receive(value);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.output[0]).toHaveProperty("error");
    const held = gate();
    f.fetcher.mockImplementation(async () => { await held.promise; return Response.json({ headers: { Authorization: "Bearer fixture-service-token" } }); });
    const pending = f.client.receive({ ...value, requestId: randomUUID(), accountId: session.accountId });
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    f.account({ ...session, accountId: "other" }); f.account(session); held.release(); await pending;
    expect(f.output.slice(1)).toEqual([{ type: "host.mcp.accountChanged" }, { type: "host.mcp.accountChanged" }]);
    expect(JSON.stringify(f.output)).not.toContain("fixture-service-token");
  });

  it("does not deliver to a replacement child and suppresses provider error content", async () => {
    const f = fixture(), held = gate();
    f.fetcher.mockImplementation(async () => { await held.promise; return Response.json({ servers: [server] }); });
    const pending = f.client.receive(request());
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    f.replaceChild(); held.release(); await pending; expect(f.output).toEqual([]);
    const denied = fixture();
    denied.fetcher.mockResolvedValue(new Response("fixture-secret-error", { status: 401 }));
    await denied.client.receive(request());
    expect(denied.output[0]).toMatchObject({ error: "MCP request could not complete." });
    expect(JSON.stringify(denied.output)).not.toContain("fixture-secret-error");
  });

  it("bounds concurrency, input shape, response bytes and deadline", async () => {
    const f = fixture(), held = gate();
    f.fetcher.mockImplementation(async () => { await held.promise; return Response.json({ servers: [] }); });
    const pending = Array.from({ length: 8 }, () => f.client.receive(request()));
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(8));
    await f.client.receive(request()); expect(f.output[0]).toHaveProperty("error");
    held.release(); await Promise.all(pending);
    await f.client.receive({ ...request(), repository: "/local/repo" });
    expect(f.fetcher).toHaveBeenCalledTimes(8);
    f.fetcher.mockResolvedValue(new Response(" ".repeat(MCP_CONTROL_MAX_BYTES + 1)));
    await f.client.receive(request()); expect(f.output.at(-1)).toHaveProperty("error");
    vi.useFakeTimers();
    f.fetcher.mockImplementation(() => new Promise(() => {}));
    const timed = f.client.receive(request());
    await vi.advanceTimersByTimeAsync(27_001); await timed;
    expect(f.output.at(-1)).toHaveProperty("error");
  });

  it("delivers bounded header projection without any account bearer or upstream extras", async () => {
    const f = fixture(), value = { ...request(), action: "authorization", serverId, accountId: session.accountId, force: true };
    f.fetcher.mockResolvedValue(Response.json({ headers: { Authorization: "Bearer fixture-service-token" }, expiresAt: 9_999_999_999_999, accessToken: "must-strip" }));
    await f.client.receive(value);
    expect(f.output[0]?.data).toEqual({ accountId: session.accountId, headers: { Authorization: "Bearer fixture-service-token" }, expiresAt: 9_999_999_999_999 });
    expect(JSON.parse(String(f.fetcher.mock.calls[0]?.[1]?.body))).toEqual({ repository: "fixture/repo", runtime: { kind: "local", id: runtimeId, admitted: true }, force: true });
    expect(JSON.stringify(f.output)).not.toMatch(/fixture-zeros-bearer|must-strip/);
  });

  it("admits repository access natively once per bounded scope and renews only on demand", async () => {
    vi.useFakeTimers();
    const admit = vi.fn(async () => {}), f = fixture(admit);
    await f.client.receive(request()); await f.client.receive(request());
    expect(admit).toHaveBeenCalledExactlyOnceWith({ organizationId, repository: "fixture/repo" });
    await vi.advanceTimersByTimeAsync(120_001);
    expect(admit).toHaveBeenCalledOnce();
    await f.client.receive(request()); expect(admit).toHaveBeenCalledTimes(2);
    await f.client.receive({ ...request(), repository: "fixture/other" }); expect(admit).toHaveBeenCalledTimes(3);
    await f.client.receive({ ...request(), runtimeId: randomUUID() }); expect(admit).toHaveBeenCalledTimes(4);
    f.account(session); await f.client.receive(request()); expect(admit).toHaveBeenCalledTimes(5);
  });

  it("names a repository GitHub couldn't confirm access to, and hides every other admission failure (B11)", async () => {
    const admit = vi.fn<(input: { organizationId: string; repository: string }) => Promise<void>>()
      .mockRejectedValueOnce(new GithubAccessError("Connect your GitHub account to choose cloud repositories."))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    const f = fixture(admit);
    await f.client.receive(request());
    await f.client.receive(request());
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.output.map(message => [message.error, message.code])).toEqual([
      ["MCP request could not complete.", "github_access"], ["MCP request could not complete.", undefined]]);
    expect(JSON.stringify(f.output)).not.toContain("Connect your GitHub");
  });

  it("fences account replacement while native repository admission is pending", async () => {
    const held = gate(), admit = vi.fn(async () => { await held.promise; }), f = fixture(admit);
    const pending = f.client.receive(request());
    await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
    f.account({ ...session, accountId: "other" }); f.account(session);
    held.release(); await pending;
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.output).toEqual([{ type: "host.mcp.accountChanged" }, { type: "host.mcp.accountChanged" }]);
    await f.client.receive(request()); expect(admit).toHaveBeenCalledTimes(2);
  });

  it("keeps a Zeros Dev preview's router path and refuses any other path", async () => {
    const preview = "https://dev-api.zeros.build/p/zd-2/0123456789ab";
    const f = fixture(undefined, preview);
    await f.client.receive(request());
    expect(f.fetcher).toHaveBeenCalledWith(`${preview}/v1/organizations/${organizationId}/extensions/mcp/resolve`, expect.anything());
    for (const base of [`${preview}/v1`, "https://dev-api.example.test/p/zd-2/0123456789ab", "https://api.example.test/prefix"]) {
      const refused = fixture(undefined, base);
      await refused.client.receive(request());
      expect(refused.fetcher).not.toHaveBeenCalled();
      expect(refused.output[0]).toHaveProperty("error");
    }
  });

  it("creates a Myself server with its secret values and answers only its id and revision", async () => {
    const admit = vi.fn(async () => {}), f = fixture(admit);
    const config = { name: "fixture", transport: "http", url: "https://mcp.example.test/mcp", oauth_client_mode: "metadata", auth: "oauth" };
    const value = { type: "mcp.request", requestId: randomUUID(), action: "put", organizationId, serverId, config, secrets: { headers: { "X-Key": "fixture-mcp-secret" } } };
    f.fetcher.mockResolvedValue(Response.json({ extension: { id: serverId, revision: 1, config, secrets: { env: [], headers: ["X-Key"], oauthClientSecret: false } } }));
    await f.client.receive(value);
    expect(admit).not.toHaveBeenCalled();
    expect(f.fetcher).toHaveBeenCalledWith(`https://api.example.test/v1/organizations/${organizationId}/extensions/${serverId}`, expect.objectContaining({
      method: "PUT", redirect: "error", headers: expect.objectContaining({ authorization: "Bearer fixture-zeros-bearer" }),
    }));
    expect(JSON.parse(String(f.fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      kind: "mcp", owner: "user", repository: null, expectedRevision: null,
      config: { ...config, oauth_client_id: "https://api.example.test/.well-known/mcp-client.json" }, secrets: { headers: { "X-Key": "fixture-mcp-secret" } },
    });
    expect(f.output).toEqual([{ type: "host.mcp.response", requestId: value.requestId, data: { accountId: session.accountId, id: serverId, revision: 1 } }]);
    expect(JSON.stringify(f.output)).not.toMatch(/fixture-mcp-secret|fixture-zeros-bearer/);
  });

  it("passes on the servers the person may change, and saves Always allow as the expected account only", async () => {
    const f = fixture(undefined, undefined, () => mcpResolveFeatures("stable"));
    f.fetcher.mockImplementation(async () => Response.json({ servers: [server], editable: [serverId] }));
    const value = request();
    await f.client.receive(value);
    expect(f.output[0]).toEqual({ type: "host.mcp.response", requestId: value.requestId, data: { accountId: session.accountId, servers: [server], editable: [serverId] } });
    const allow = (patch: object = {}) => ({ type: "mcp.request", requestId: randomUUID(), action: "allow", organizationId, serverId,
      accountId: session.accountId, tool: "create_issue", readOnly: false, ...patch });
    f.fetcher.mockImplementation(async () => Response.json({ revision: 2, toolPermissions: { v: 1 } }));
    const allowed = allow();
    await f.client.receive(allowed);
    expect(f.fetcher).toHaveBeenLastCalledWith(`https://api.example.test/v1/organizations/${organizationId}/extensions/${serverId}/mcp/always-allow`, expect.objectContaining({
      method: "POST", redirect: "error", headers: expect.objectContaining({ authorization: "Bearer fixture-zeros-bearer" }),
      body: JSON.stringify({ tool: "create_issue", readOnly: false }) }));
    expect(f.output[1]).toEqual({ type: "host.mcp.response", requestId: allowed.requestId, data: { accountId: session.accountId, ok: true } });
    // Another account, a refusal (a member on an organization server) or a bad request never reports success.
    const calls = f.fetcher.mock.calls.length;
    await f.client.receive(allow({ accountId: "other-account" }));
    await f.client.receive(allow({ tool: "" }));
    expect(f.fetcher.mock.calls).toHaveLength(calls);
    f.fetcher.mockImplementation(async () => Response.json({ error: { code: "forbidden", message: "fixture-detail" } }, { status: 403 }));
    await f.client.receive(allow());
    expect(f.output.slice(2).map(message => [message.error, message.code])).toEqual(Array.from({ length: 3 }, () => ["MCP request could not complete.", undefined]));
    expect(JSON.stringify(f.output)).not.toMatch(/fixture-detail|fixture-zeros-bearer/);
  });

  it("names a name conflict, hides every other refusal, and removes by revision", async () => {
    const f = fixture();
    const put = () => ({ type: "mcp.request", requestId: randomUUID(), action: "put", organizationId, serverId, config: { name: "x" }, secrets: {} });
    f.fetcher.mockResolvedValueOnce(Response.json({ error: { code: "mcp_name_conflict", message: "fixture-detail" } }, { status: 409 }));
    await f.client.receive(put());
    expect(f.output[0]).toMatchObject({ error: "MCP request could not complete.", code: "mcp_name_conflict" });
    f.fetcher.mockResolvedValueOnce(Response.json({ error: { code: "internal", message: "fixture-detail" } }, { status: 500 }));
    await f.client.receive(put());
    expect(f.output[1]).not.toHaveProperty("code");
    expect(JSON.stringify(f.output)).not.toContain("fixture-detail");
    f.fetcher.mockResolvedValueOnce(Response.json({ ok: true }));
    const removal = { type: "mcp.request", requestId: randomUUID(), action: "delete", organizationId, serverId, expectedRevision: 2 };
    await f.client.receive(removal);
    expect(f.fetcher.mock.calls[2]?.[1]).toMatchObject({ method: "DELETE", body: JSON.stringify({ expectedRevision: 2 }) });
    expect(f.output[2]).toEqual({ type: "host.mcp.response", requestId: removal.requestId, data: { accountId: session.accountId, ok: true } });
  });
});
