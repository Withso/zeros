import { crossBoundary, schedulePlan } from "../../test-organization-plan.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoadBudgetProbe, scenarioTotals } from "../../test-support/load-budget.js";
import { CloudV2ControlFrameSchema } from "../contract.js";
import { CLOUD_V2_BRIDGE_PROTOCOL } from "../relay.js";
import { sealPortToken } from "../worker-port-token.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("activated relay authority through real sockets, routes and PostgreSQL", () => {
  let pool: pg.Pool, probe: LoadBudgetProbe, f: ExecutionFixture, server: Server, worker: WebSocketServer, url: string;
  let frames: any[], apps: WebSocket[];
  beforeEach(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 4000 });
    probe = new LoadBudgetProbe(pool);
    frames = []; apps = [];
    f = await executionFixture(pool, { relay: true });
    await f.login(); await f.login(f.viewer); await f.activate(); expect((await f.hello()).status).toBe(200);
    worker = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: () => "zeros.cloud.v2.worker" });
    worker.on("headers", headers => headers.push(`X-Zeros-Worker-Features: ${f.features}`));
    worker.on("connection", (ws, request) => {
      expect(request.url).toBe("/v2/worker/bridge");
      expect(request.headers.cookie).toBe("_port_auth=synthetic-port-token");
      expect(request.headers["x-zeros-worker-auth"]).toBeTypeOf("string");
      ws.on("message", raw => frames.push(CloudV2ControlFrameSchema.parse(JSON.parse(String(raw)))));
    });
    await new Promise<void>(resolve => worker.once("listening", resolve));
    await pool.query("UPDATE cloud_v2_workspaces SET worker_route_url=$2,worker_port_token=$3 WHERE id=$1", [f.workspace.id,
      `http://127.0.0.1:${(worker.address() as AddressInfo).port}`, sealPortToken("synthetic-port-token", f.workspace.id, f.keys)]);
    server = createServer();
    server.on("upgrade", (request, socket, head) => { if (!f.cp.relay!.handleUpgrade(request, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/cloud/workspaces/${f.workspace.id}/bridge`;
  });
  afterEach(async () => {
    for (const ws of apps ?? []) ws.terminate();
    await f?.close();
    for (const ws of worker?.clients ?? []) ws.terminate();
    if (worker) await new Promise<void>(resolve => worker.close(() => resolve()));
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    probe.close(); await pool.end();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  const connect = async (user = f.viewer) => {
    const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/connect`, "POST", { wake: false }, user, { "X-Zeros-Team-Sharing": "1" });
    expect(response.status).toBe(200);
    const { protocols } = await response.json();
    expect(protocols[0]).toBe(CLOUD_V2_BRIDGE_PROTOCOL);
    const count = frames.filter(value => value.t === "open").length;
    const ws = new WebSocket(url, protocols); apps.push(ws);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); ws.once("unexpected-response", (_request, reply) => reject(new Error(`Bridge refused ${reply.statusCode}`))); });
    await expect.poll(() => frames.filter(value => value.t === "open").length).toBe(count + 1);
    return { ws, open: frames.filter(value => value.t === "open").at(-1) };
  };
  const closed = (ws: WebSocket) => new Promise<{ code: number; reason: string }>(resolve => ws.once("close", (code, reason) => resolve({ code, reason: String(reason) })));

  it("reloads an open room on a plan notice and both clock edges without the app cache", async () => {
    const { ws } = await connect();
    const snapshot = vi.spyOn(f.cp.store, "appAccessSnapshot");
    const read = async (id: string) => {
      ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, op: "file.read", params: { path: "fixture" } }));
      await expect.poll(() => frames.some(frame => frame.t === "frame" && frame.frame.id === id)).toBe(true);
    };
    await read("warm");
    snapshot.mockClear();
    await read("repeat");
    expect(snapshot).not.toHaveBeenCalled();
    const edges = await schedulePlan(pool, f);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledOnce(), { timeout: 5_000 });
    for (const edge of edges) {
      await read("before-" + edge.getTime());
      expect(snapshot).toHaveBeenCalledOnce();
      await crossBoundary(edge);
      snapshot.mockClear();
      await read("after-" + edge.getTime());
      expect(snapshot).toHaveBeenCalledOnce();
    }
  }, 30_000);

  it("authors member identity, fences forwarded mutations and refuses legacy sends", async () => {
    const { ws, open } = await connect();
    expect(open).toMatchObject({ userId: f.viewer.id, contextId: expect.any(String) });
    expect(frames.find(value => value.t === "config")).toMatchObject({ actingUser: 1, notifyUser: 1, agents: {} });
    const request = { type: "WORKSPACE_REQUEST", id: "change", op: "file.write", params: { path: "fixture", content: "fixture" }, userId: f.creator.id };
    ws.send(JSON.stringify(request));
    await expect.poll(() => frames.some(value => value.t === "frame" && value.frame.id === request.id)).toBe(true);
    const lease = await f.worker("client-lease", { clientId: open.clientId, requestId: request.id, operation: request.op });
    expect(lease.status).toBe(200); expect(await lease.json()).toMatchObject({ userId: f.viewer.id });
    const reply = new Promise<any>(resolve => ws.once("message", raw => resolve(JSON.parse(String(raw)))));
    ws.send(JSON.stringify({ type: "AGENT_PROMPT", id: "legacy", sessionId: "native" }));
    expect(await reply).toMatchObject({ type: "AGENT_ERROR", requestId: "legacy", code: "client_update_required" });
    expect(frames.some(value => value.t === "frame" && value.frame.id === "legacy")).toBe(false);
  });

  it("keeps the same socket usable without repository authority", async () => {
    const { ws } = await connect(), onClose = vi.fn(); ws.on("close", onClose);
    f.unavailable.add(f.viewer.id); f.denied.add(`${f.viewer.id}:42`);
    await pool.query("DELETE FROM cloud_github_selections WHERE owner_user_id=$1", [f.viewer.id]);
    f.cp.relay!.revalidateSources({ ownerUserId: f.viewer.id });
    ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "after-github-loss", op: "messages.windowOlder" }));
    await expect.poll(() => frames.some(value => value.t === "frame" && value.frame.id === "after-github-loss")).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("bounds read admission after a committed member removal even when its notice is lost", async () => {
    await f.cp.loginChanges.stop();
    let now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now);
    const { ws } = await connect();
    const read = async (id: string) => {
      ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, op: "file.read", params: { path: "fixture" } }));
      await expect.poll(() => frames.some(frame => frame.t === "frame" && frame.frame.id === id)).toBe(true);
    };
    await read("before-removal");
    const removed = await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    expect(removed.rowCount).toBe(1);
    now += 29_999;
    await read("before-deadline");
    const ending = closed(ws);
    now += 1;
    ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "at-deadline", op: "file.read", params: { path: "fixture" } }));
    expect(await ending).toEqual({ code: 4001, reason: "access_revoked" });
    expect(frames.some(frame => frame.t === "frame" && frame.frame.id === "at-deadline")).toBe(false);
  });

  it("does no read work at five seconds and prices the actual expiry refresh", async () => {
    await f.cp.loginChanges.stop();
    let now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now);
    const { ws, open } = await connect();
    const read = async (id: string) => {
      ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, op: "file.read", params: { path: "fixture" } }));
      await expect.poll(() => frames.some(frame => frame.t === "frame" && frame.frame.id === id)).toBe(true);
    };
    await read("warm");
    now += 6_000;
    const warm = scenarioTotals((await probe.measure("read-inside-proof", () => read("after-five"), { locks: true })).cost);
    expect(warm).toMatchObject({ queries: 0, statements: 0, transactions: 0, workspaceUpdateLocks: 0, failures: 0, inFlight: 0 });
    now += 18_000;
    expect((await f.worker("execution-leases/renew", { contextIds: [open.contextId] })).status).toBe(200);
    now += 6_000;
    const expired = scenarioTotals((await probe.measure("read-expiry-refresh", () => read("after-expiry"), { locks: true })).cost);
    expect(expired).toMatchObject({ queries: 16, statements: 26, transactions: 5, workspaceUpdateLocks: 0, failures: 0, inFlight: 0 });
  });

  it("refuses a mutation immediately after committed removal while the read proof is still fresh", async () => {
    await f.cp.loginChanges.stop();
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now);
    const { ws } = await connect();
    ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "warm-read", op: "file.read", params: { path: "fixture" } }));
    await expect.poll(() => frames.some(frame => frame.t === "frame" && frame.frame.id === "warm-read")).toBe(true);
    const removed = await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    expect(removed.rowCount).toBe(1);
    const refused = new Promise<{ type: string; requestId: string }>(resolve => ws.once("message", raw => resolve(JSON.parse(String(raw)))));
    ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "write-after-removal", op: "file.write", params: { path: "fixture", content: "changed" } }));
    expect(await refused).toMatchObject({ type: "WORKSPACE_ERROR", requestId: "write-after-removal" });
    expect(frames.some(frame => frame.t === "frame" && frame.frame.id === "write-after-removal")).toBe(false);
  });

  it("uses a retryable close when the control plane shuts down", async () => {
    const { ws } = await connect(), ending = closed(ws);
    f.cp.relay!.close();
    expect(await ending).toEqual({ code: 1013, reason: "relay_restarting" });
  });

  it.each(["expired", "actor_changed", "worker_changed", "client_closed", "cancelled", "completed"] as const)(
    "does not call a %s context a person revocation", async reason => {
      const { ws, open } = await connect(), ending = closed(ws);
      await f.cp.relay!.revokeContexts(f.workspace.id, [{ contextId: open.contextId, bootId: f.boot, reason }]);
      expect(await ending).toEqual({ code: 1013, reason: "execution_context_unavailable" });
    });

  it("uses a retryable close when a live person's handle expires between frames", async () => {
    const { ws, open } = await connect(), ending = closed(ws);
    await pool.query("UPDATE cloud_v2_execution_contexts SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [open.contextId]);
    f.cp.relay!.revalidateSources({ ownerUserId: f.viewer.id });
    expect(await ending).toEqual({ code: 1013, reason: "workspace_verification_unavailable" });
  });

  it("ends an unrenewed desktop connection retryably at token end and keeps its terminal for the same person", async () => {
    const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now);
    f.viewer.authentication.tokenExpiresAt = Math.floor(now / 1000) + 29;
    const tokenEnd = f.viewer.authentication.tokenExpiresAt * 1000;
    let tokenDeadline: { end: () => void; at: number } | undefined;
    const timeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms: number, ...args: unknown[]) => {
      if (ms === tokenEnd - now) tokenDeadline = { end: callback, at: now + ms };
      return timeout(callback, ms, ...args);
    }) as typeof setTimeout);
    const { ws, open } = await connect(), ending = closed(ws);
    ws.send(JSON.stringify({ type: "PTY_CREATE", id: "terminal-open", sessionId: "terminal" }));
    await expect.poll(() => frames.some(value => value.t === "frame" && value.frame.id === "terminal-open")).toBe(true);
    const result = await f.worker("terminal-lease", { clientId: open.clientId, requestId: "terminal-open", terminalId: "terminal" });
    expect(result.status).toBe(200); const terminal = await result.json();
    expect(tokenDeadline).toBeDefined();
    clock.mockReturnValue(tokenDeadline!.at);
    tokenDeadline!.end();
    expect(await ending).toEqual({ code: 1013, reason: "token_expired" });
    f.viewer.authentication.tokenExpiresAt += 300;
    const next = await connect();
    next.ws.send(JSON.stringify({ type: "PTY_CREATE", id: "terminal-reattach", sessionId: "terminal" }));
    await expect.poll(() => frames.some(value => value.t === "frame" && value.frame.id === "terminal-reattach")).toBe(true);
    const reattached = await f.worker("terminal-lease", { clientId: next.open.clientId, requestId: "terminal-reattach", terminalId: "terminal" });
    expect(reattached.status).toBe(200); expect((await reattached.json()).contextId).toBe(terminal.contextId);
  });

  it("pushes person revocation without a desktop room, credentials or a wake", async () => {
    const turn = await f.dispatch(f.prompt(), f.viewer);
    const before = (await pool.query("SELECT active_at,state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    await expect.poll(() => frames.some(value => value.t === "revoke-context" && value.contextId === turn.begun.contextId), { timeout: 5000 }).toBe(true);
    expect(frames).toContainEqual({ t: "revoke-context", contextId: turn.begun.contextId, reason: "access_revoked" });
    expect(frames.some(value => value.t === "config" || value.t === "open")).toBe(false);
    expect((await pool.query("SELECT active_at,state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0]).toEqual(before);
  });

  it("pushes revocation past a full page of older cleanup barriers", async () => {
    await pool.query(`INSERT INTO cloud_v2_execution_contexts(id,workspace_id,org_id,user_id,kind,client_id,
      access_epoch,stop_generation,worker_boot_id,worker_token_hash,authority,source_fingerprint,expires_at,state,reason)
      SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,w.id,w.org_id,$2,'client',gen_random_uuid(),
        w.access_epoch,w.stop_generation,w.worker_boot_id,w.worker_token_hash,'{}',repeat('a',64),now(),'revoked','client_closed'
      FROM cloud_v2_workspaces w CROSS JOIN generate_series(1,129) n WHERE w.id=$1`, [f.workspace.id, f.viewer.id]);
    const turn = await f.dispatch(f.prompt(), f.viewer);
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_execution_contexts WHERE workspace_id=$1 AND state='revoked' AND id<$2",
      [f.workspace.id, turn.begun.contextId])).rows[0].n).toBe(129);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    await expect.poll(() => frames.some(value => value.t === "revoke-context" && value.contextId === turn.begun.contextId), { timeout: 2000 }).toBe(true);
  });

  it("revokes only the signed-out person's live client and terminal", async () => {
    const member = await connect(), owner = await connect(f.creator), ending = closed(member.ws);
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE provider_session_id=$1", [f.viewer.authentication.sessionId]);
    f.cp.relay!.revalidateSources({ ownerUserId: f.viewer.id });
    expect(await ending).toEqual({ code: 4001, reason: "access_revoked" });
    owner.ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "owner-read", op: "chats.list" }));
    await expect.poll(() => frames.some(value => value.t === "frame" && value.frame.id === "owner-read")).toBe(true);
    expect(owner.ws.readyState).toBe(WebSocket.OPEN);
  });
});
