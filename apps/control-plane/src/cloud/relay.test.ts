import { readdirSync, readFileSync } from "node:fs";
import { z } from "zod";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { EventEmitter } from "node:events";
import { AsyncResource } from "node:async_hooks";
import type pg from "pg";
import { PostgresSecurityEventBroker } from "../security-events.js";
import { assertWorkOSProviderLockHeld, withHeldWorkOSProviderLock, WorkOSProviderLockLostError } from "../workos-provider-lock-context.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_V2_BRIDGE_PROTOCOL, CloudV2Relay, type CloudV2RelayDeps } from "./relay.js";
import { CloudLiveRecovery } from "./live-recovery.js";
import type { CloudV2Workspace } from "./store.js";
import { newCloudV2Token } from "./tokens.js";
import { HttpError } from "../authz.js";
import { APP_ACCESS_SAFETY_MS } from "./app-access-cache.js";
import { WorkerSessionCache } from "./worker-session-cache.js";
import { WorkerDialBackoff } from "./worker-dial-backoff.js";
import { DeployDrain } from "./deploy-drain.js";

const workspaceId = "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11";
const ticket = newCloudV2Token("connect").token;
const explicitWakeProtocol = "zeros.cloud.v2.explicit-wake";


function workspace(state: CloudV2Workspace["state"]): CloudV2Workspace {
  return {
    id: workspaceId, organizationId: workspaceId, creatorUserId: workspaceId, name: "w", repository: "o/r", branch: "main", baseBranch: "main",
    state, boatSandboxId: "bx_1", computerBuildId: null, errorCode: null, activeAt: null, archivedAt: null,
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  };
}

function nextMessage(ws: WebSocket): Promise<any> {
  return new Promise((resolve, reject) => {
    ws.once("message", data => resolve(JSON.parse(String(data))));
    ws.once("close", (code, reason) => reject(new Error(`closed ${code} ${reason}`)));
  });
}

function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); ws.once("unexpected-response", (_req, res) => reject(new Error(`http ${res.statusCode}`))); });
}

describe("cloud v2 relay", () => {
  let server: Server, workerServer: WebSocketServer;
  let workerUrl: string;
  let accessEpoch: string;
  const connectedWorkers: WebSocket[] = [];
  let relay: CloudV2Relay;
  let url: string;
  let state: CloudV2Workspace["state"];
  let deps: CloudV2RelayDeps;
  let authorized: boolean;
  let loginRevision: string;
  let ticketWake: boolean;
  let ticketSession: string;
  const revokedSessions = new Set<string>();
  let broker: PostgresSecurityEventBroker;
  let notification: EventEmitter;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    state = "running"; accessEpoch = "0"; ticketWake = true; ticketSession = "session-a"; revokedSessions.clear();
    workerServer = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: () => "zeros.cloud.v2.worker" });
    await new Promise<void>(resolve => workerServer.once("listening", resolve));
    workerUrl = `http://127.0.0.1:${(workerServer.address() as AddressInfo).port}`;
    connectedWorkers.length = 0;
    workerServer.on("connection", (ws, request) => {
      expect(request.url).toBe("/v2/worker/bridge");
      expect(request.headers.cookie).toBe("_port_auth=synthetic-port-token");
      expect(request.headers["x-zeros-worker-auth"]).toBe("synthetic-grant");
      connectedWorkers.push(ws);
    });
    authorized = true; loginRevision = "0";
    notification = Object.assign(new EventEmitter(), { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() });
    broker = new PostgresSecurityEventBroker({ connect: async () => notification } as unknown as pg.Pool);
    deps = {
      store: {
        consumeConnectTicket: vi.fn(async (value, id) => value === ticket && id === workspaceId ? { userId: workspaceId, accessEpoch, wake: ticketWake, sessionId: ticketSession } : null),
        get: vi.fn(async () => workspace(state)),
        accessEpoch: vi.fn(async () => authorized ? accessEpoch : null),
        appAccessSnapshot: vi.fn(async (_id, sessions) => authorized ? { accessEpoch, activeSessionIds: sessions.filter(id => !revokedSessions.has(id)) } : null),
        loginRevision: vi.fn(async () => loginRevision),
      },
      securityEvents: broker,
      config: vi.fn(async ws => ({
        t: "config" as const, loginRevision,
        workspace: { id: ws.id, organizationId: ws.organizationId, checkoutPath: "/home/user/o/r", repository: ws.repository, branch: ws.branch, baseBranch: "main" },
        agents: {},
      })),
      workerRoute: vi.fn(async () => authorized ? { workspace: workspace(state), accessEpoch, url: workerUrl, token: "synthetic-port-token", bootId: workspaceId } : null),
      mintWorkerToken: () => "synthetic-grant",
      retryBaseMs: 10, retryMaxMs: 20, idleMs: 40,
      wake: vi.fn(async () => {}),
      answerOffline: vi.fn(async () => null),
    };
    relay = new CloudV2Relay(deps);
    server = createServer();
    server.on("upgrade", (req, socket, head) => { if (!relay.handleUpgrade(req, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    relay.close();
    for (const socket of workerServer.clients) socket.terminate();
    await new Promise<void>(resolve => workerServer.close(() => resolve()));
    await broker.stop();
    await new Promise(resolve => server.close(resolve));
  });

  const worker = async () => {
    await app();
    await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    return connectedWorkers[0]!;
  };
  const app = async (explicit = false, features = "") => {
    const ws = new WebSocket(`${url}/v2/cloud/workspaces/${workspaceId}/bridge`, [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`, ...(explicit ? [explicitWakeProtocol] : [])],
      { headers: { "X-Zeros-Client-Features": features } });
    sockets.push(ws);
    await opened(ws);
    return ws;
  };

  it("holds the one connect flight for applied readiness and keeps gateway retries to two route reads", async () => {
    state = "starting";
    const held = Promise.withResolvers<void>();
    Object.assign(deps, { waitReady: vi.fn(() => held.promise) });
    let attempts = 0;
    workerServer.options.verifyClient = (_info, done) => {
      attempts++; done(attempts > 3, attempts > 3 ? undefined : 502);
    };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    try {
      await expect.poll(() => vi.mocked(deps.waitReady!).mock.calls.length).toBe(1);
      expect(deps.workerRoute).not.toHaveBeenCalled();
      expect(attempts).toBe(0);
    } finally { state = "running"; held.resolve(); }
    await expect.poll(() => frames.some(frame => frame.t === "config")).toBe(true);
    expect(attempts).toBe(4);
    expect(deps.workerRoute).toHaveBeenCalledTimes(2);
    expect(deps.store.consumeConnectTicket).toHaveBeenCalledOnce();
  });

  it("asks for a route that answers gateway errors once more, connects through it, and live recovery never escalates", async () => {
    Object.assign(deps, { waitReady: vi.fn(async () => {}), timing: vi.fn() });
    // A bound route, so live recovery takes it up: it escalates after two windows of gateway refusals.
    const bound = { workspace: workspace("running"), accessEpoch, url: workerUrl, token: "synthetic-port-token", bootId: workspaceId, workerTokenHash: "a".repeat(64) };
    vi.mocked(deps.workerRoute).mockImplementation(async () => bound);
    let healed = false, refusals = 0;
    workerServer.options.verifyClient = (_info, done) => { if (healed) done(true); else { refusals++; done(false, 502); } };
    deps.reroute = vi.fn(async () => { healed = true; return true; });
    let now = 1_800_000_000_000;
    const rebuild = vi.fn(async () => true), condition = vi.fn(async () => true);
    const recovery = new CloudLiveRecovery({ route: async () => bound, condition, rebuild, mint: () => "synthetic-grant", ready: vi.fn(),
      // Its clock runs ten times faster than real time: a 60 s window lasts 6 s here, its 2 s retries 200 ms.
      witness: async () => ({ seen: () => true, dispose() {} }), now: () => now,
      wait: async (ms: number) => { await new Promise(resolve => setTimeout(resolve, ms / 10)); now += ms; } });
    deps.liveRecovery = recovery;
    try {
      await worker();
      expect(deps.reroute).toHaveBeenCalledExactlyOnceWith(bound);
      expect(refusals).toBeGreaterThanOrEqual(3);
      // The route read once, again after the re-ask, and once more as the dial is confirmed.
      await vi.waitFor(() => expect(deps.timing).toHaveBeenCalledWith(expect.objectContaining({ phase: "relay_ready", reroutes: 1, routeReads: 3, gatewayFailures: 3 })));
      await recovery.close();
      expect(rebuild).not.toHaveBeenCalled();
      expect(condition).not.toHaveBeenCalledWith(expect.anything(), true);
    } finally { await recovery.close(); }
  });

  it("asks for the route again at most once in a connect window", async () => {
    Object.assign(deps, { waitReady: vi.fn(async () => {}) });
    workerServer.options.verifyClient = (_info, done) => done(false, 502);
    deps.reroute = vi.fn(async () => true);
    const client = await app();
    await expect.poll(() => vi.mocked(deps.reroute!).mock.calls.length).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(deps.reroute).toHaveBeenCalledOnce();
    client.terminate();
  });

  describe("a stored address (CLOUD_V2_FAST_WAKE_ENABLED)", () => {
    const refusing = (status: number | "hangs") => {
      let healed = false; const dials: number[] = [];
      workerServer.options.verifyClient = ({ req }, done) => {
        dials.push(Date.now());
        if (healed) done(true);
        else if (status !== "hangs") done(false, status);
        // Never answered, but closed with the dial: an upgrade's half-open socket would keep the server from closing.
        else req.socket.on("end", () => req.socket.destroy());
      };
      deps.reroute = vi.fn(async () => { healed = true; return true; });
      return dials;
    };
    it.each([302, 401, 403, 404, "hangs"] as const)("asks for it again once when it answers %s, and connects", async status => {
      Object.assign(deps, { waitReady: vi.fn(async () => {}), rerouteStored: true, dialTimeoutMs: 100, refusedRereadMs: 50 });
      refusing(status);
      await worker();
      expect(deps.reroute).toHaveBeenCalledOnce();
    });

    it("asks once in a connect window, whatever it keeps answering", async () => {
      Object.assign(deps, { waitReady: vi.fn(async () => {}), rerouteStored: true, refusedRereadMs: 20 });
      const dials = refusing(404); deps.reroute = vi.fn(async () => true);
      const client = await app();
      await expect.poll(() => dials.length).toBeGreaterThan(4);
      expect(deps.reroute).toHaveBeenCalledOnce();
      client.terminate();
    });

    it("never asks without the switch", async () => {
      Object.assign(deps, { waitReady: vi.fn(async () => {}), refusedRereadMs: 20 });
      const dials = refusing(404), client = await app();
      await expect.poll(() => dials.length).toBeGreaterThan(2);
      expect(deps.reroute).not.toHaveBeenCalled();
      client.terminate();
    });

    it.each([429, 503])("leaves %s to the retries of today", async status => {
      Object.assign(deps, { waitReady: vi.fn(async () => {}), rerouteStored: true, refusedRereadMs: 20 });
      const dials = refusing(status), client = await app();
      await expect.poll(() => dials.length).toBeGreaterThan(1);
      expect(deps.reroute).not.toHaveBeenCalled();
      client.terminate();
    });

    it.each((["running", "stopping"] as const).flatMap(at => ([302, 403, 404, "hangs"] as const).map(status => [at, status] as const)))(
      "never asks for a Stop of a %s workspace when it answers %s", async (at, status) => {
        state = at;
        Object.assign(deps, { waitReady: vi.fn(async () => {}), rerouteStored: true, dialTimeoutMs: 30, stopUnreachableMs: 100, refusedRereadMs: 20 });
        const dials = refusing(status);
        expect(await relay.stopWorkspace(workspace(at), 400)).toBe(false);
        expect(dials.length).toBeGreaterThan(0);
        expect(deps.reroute).not.toHaveBeenCalled();
      });
  });

  it("does not configure a carrier whose boot changed during the gateway wait", async () => {
    Object.assign(deps, { waitReady: vi.fn(async () => {}) });
    const route = await deps.workerRoute(workspaceId);
    vi.mocked(deps.workerRoute).mockReset().mockResolvedValueOnce(route)
      .mockResolvedValue({ ...route!, bootId: "a".repeat(36) });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    const client = await app();
    await expect.poll(() => client.readyState).toBe(WebSocket.CLOSED);
    expect(frames).toEqual([]);
    expect(deps.workerRoute).toHaveBeenCalledTimes(2);
  });

  describe("a boot that has been replaced, or a workspace that is stopping", () => {
    const oldBoot = "11111111-1111-4111-8111-111111111111", newBoot = "22222222-2222-4222-8222-222222222222";
    /** A server that answers every upgrade with `status` after `delayMs`, counting what it was asked. */
    const answering = async (status: number, delayMs: number) => {
      const server = createServer();
      let dials = 0;
      server.on("upgrade", (_request, socket) => {
        dials++;
        const timer = setTimeout(() => socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`), delayMs);
        socket.on("close", () => clearTimeout(timer)); socket.on("error", () => {});
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, dials: () => dials,
        close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
    };

    it("stops dialing a boot whose worker refused its grant, and dials the new boot once its hello lands", async () => {
      Object.assign(deps, { waitReady: vi.fn(async () => {}) });
      // The VM's worker restarted: it refuses the old boot's grant until the control plane learns the new boot.
      let current = oldBoot;
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: workerUrl,
        token: "synthetic-port-token", bootId: current }));
      deps.mintWorkerToken = (_id, boot) => boot === newBoot ? "synthetic-grant" : "synthetic-old-boot";
      let stale = 0;
      workerServer.options.verifyClient = ({ req }) => {
        if (req.headers["x-zeros-worker-auth"] === "synthetic-grant") return true;
        stale++; return false;
      };
      deps.logger = { warn: vi.fn() };
      await app();
      await expect.poll(() => stale).toBe(1);
      // The route is read again at once and still names the old boot: no further dial to it, never the worker's 429.
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(stale).toBe(1);
      expect(connectedWorkers).toHaveLength(0);
      current = newBoot;
      relay.hintBoot(workspaceId);
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1), { timeout: 500 });
      expect(stale).toBe(1);
      expect(deps.logger.warn).toHaveBeenCalledExactlyOnceWith("[cloud-v2] carrier dial", expect.objectContaining({ reason: "refused", status: 401, bootId: oldBoot }));
    });

    it("stops dialing for an app once a failed dial finds the workspace stopping", async () => {
      Object.assign(deps, { waitReady: vi.fn(async () => {}) });
      const gateway = await answering(502, 2_100);
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: gateway.url,
        token: "synthetic-port-token", bootId: oldBoot }));
      try {
        const client = await app();
        const closed = new Promise<number>(resolve => client.once("close", code => resolve(code)));
        await expect.poll(() => gateway.dials()).toBe(1);
        state = "stopping";
        expect(await closed).toBe(1013);
        expect(gateway.dials()).toBe(1);
        expect(deps.workerRoute).toHaveBeenCalledTimes(2);
      } finally { await gateway.close(); }
    }, 10_000);

    it("keeps a stopping workspace's Stop through a brief gateway 502, so its worker can still flush and ack it", async () => {
      // A worker restarting inside its VM answers 502 for a few seconds; its Stop flushes the turn's final rows.
      state = "stopping";
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: workerUrl,
        token: "synthetic-port-token", bootId: oldBoot }));
      let dials = 0;
      workerServer.options.verifyClient = (_info, done) => { if (++dials === 1) done(false, 502); else done(true); };
      workerServer.on("connection", socket => socket.on("message", raw => {
        const frame = JSON.parse(String(raw)) as { t?: string; id?: string };
        if (frame.t === "stop") socket.send(JSON.stringify({ t: "stop-ack", id: frame.id }));
      }));
      expect(await relay.stopWorkspace(workspace("stopping"), 5_000)).toBe(true);
      expect(dials).toBe(2);
    });

    it("ends a stopping workspace's Stop once its machine has refused it for the bounded time", async () => {
      state = "stopping"; deps.stopUnreachableMs = 300;
      relay.close(); relay = new CloudV2Relay(deps);
      const gateway = await answering(502, 20);
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: gateway.url,
        token: "synthetic-port-token", bootId: oldBoot }));
      try {
        const started = Date.now();
        expect(await relay.stopWorkspace(workspace("stopping"), 5_000)).toBe(false);
        expect(Date.now() - started).toBeGreaterThanOrEqual(300);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(gateway.dials()).toBeGreaterThan(2);
      } finally { await gateway.close(); }
    });

    it("ends a stopping workspace's Stop after one dial that alone took the bounded time", async () => {
      state = "stopping"; deps.stopUnreachableMs = 300;
      relay.close(); relay = new CloudV2Relay(deps);
      const gateway = await answering(502, 400);
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: gateway.url,
        token: "synthetic-port-token", bootId: oldBoot }));
      try {
        const started = Date.now();
        expect(await relay.stopWorkspace(workspace("stopping"), 5_000)).toBe(false);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(gateway.dials()).toBe(1);
      } finally { await gateway.close(); }
    });

    it("keeps its route and dials on when a reread fails, and connects once the worker answers", async () => {
      // A transient database error is no evidence the workspace stopped or its boot was replaced.
      Object.assign(deps, { waitReady: vi.fn(async () => {}), routeRefreshMs: 50 });
      relay.close(); relay = new CloudV2Relay(deps);
      let reads = 0;
      vi.mocked(deps.workerRoute).mockImplementation(async () => {
        if (++reads === 2) throw new Error("synthetic database outage");
        return { workspace: workspace(state), accessEpoch, url: workerUrl, token: "synthetic-port-token", bootId: workspaceId };
      });
      const until = Date.now() + 400;
      workerServer.options.verifyClient = (_info, done) => { if (Date.now() < until) done(false, 502); else done(true); };
      const client = await app();
      let closed: number | undefined;
      client.once("close", code => { closed = code; });
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1), { timeout: 3_000 });
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(closed).toBeUndefined();
    });

    it("still closes the app 1013 after one read when the connect's first route read throws", async () => {
      // With no route read yet there is nothing to keep: the room is revoked, as before.
      Object.assign(deps, { waitReady: vi.fn(async () => {}) });
      relay.close(); relay = new CloudV2Relay(deps);
      vi.mocked(deps.workerRoute).mockImplementation(async () => { throw new Error("synthetic database outage"); });
      const client = await app();
      const closed = new Promise<[number, string]>(resolve => client.once("close", (code, reason) => resolve([code, String(reason)])));
      expect(await closed).toEqual([1013, "workspace_verification_unavailable"]);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(deps.workerRoute).toHaveBeenCalledTimes(1);
      expect(connectedWorkers).toHaveLength(0);
    });

    it("ends a stopping workspace's Stop within its bound plus two retry delays, at the production retry delays", async () => {
      // The bound is when a failure may first spend the route; the Stop ends at the next attempt after that failure.
      delete deps.retryBaseMs; delete deps.retryMaxMs;
      state = "stopping"; deps.stopUnreachableMs = 1_000;
      relay.close(); relay = new CloudV2Relay(deps);
      const gateway = await answering(502, 0);
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: gateway.url,
        token: "synthetic-port-token", bootId: oldBoot }));
      try {
        const started = Date.now();
        expect(await relay.stopWorkspace(workspace("stopping"), 10_000)).toBe(false);
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
        expect(Date.now() - started).toBeLessThan(1_000 + 2 * 2_000 + 500);
      } finally { await gateway.close(); }
    }, 10_000);

    it("reads the route a few times, backing off, while its worker fails fast for a whole window", async () => {
      Object.assign(deps, { waitReady: vi.fn(async () => {}), routeRefreshMs: 100, connectWindowMs: 2_000 });
      relay.close(); relay = new CloudV2Relay(deps);
      const gateway = await answering(502, 0);
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: gateway.url,
        token: "synthetic-port-token", bootId: oldBoot }));
      try {
        const client = await app();
        const closed = new Promise<number>(resolve => client.once("close", code => resolve(code)));
        expect(await closed).toBe(1013);
        // Refreshed after 100, 200, 400 and 800 ms of failures (then capped), not every 100 ms.
        expect(gateway.dials()).toBeGreaterThan(20);
        expect(vi.mocked(deps.workerRoute).mock.calls.length).toBeLessThanOrEqual(7);
      } finally { await gateway.close(); }
    }, 10_000);
  });

  it("reports a closed gateway failure to recovery, then clears it on a successful carrier", async () => {
    const refused = createServer();
    refused.on("upgrade", (_request, socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\nX-Private: synthetic-private-canary\r\nContent-Length: 0\r\n\r\n"));
    await new Promise<void>(resolve => refused.listen(0, "127.0.0.1", resolve));
    deps.logger = { warn: vi.fn() };
    deps.liveRecovery = { failed: vi.fn(), connected: vi.fn(async () => {}), exhausted: vi.fn(async () => {}) };
    const failedRoute = { workspace: workspace(state), accessEpoch, bootId: workspaceId, token: "synthetic-port-token",
      url: `http://127.0.0.1:${(refused.address() as AddressInfo).port}` };
    vi.mocked(deps.workerRoute).mockResolvedValueOnce(failedRoute);
    try {
      await worker();
      expect(deps.liveRecovery.failed).toHaveBeenCalledExactlyOnceWith(failedRoute, expect.objectContaining({ reason: "gateway", statusClass: "5xx" }));
      expect(deps.liveRecovery.connected).toHaveBeenCalledWith(expect.objectContaining({ url: workerUrl }));
      expect(deps.logger.warn).toHaveBeenCalledWith("[cloud-v2] carrier dial", expect.objectContaining({ reason: "gateway", statusClass: "5xx", status: 502, responseBodyClass: "empty" }));
      expect(JSON.stringify(vi.mocked(deps.logger.warn).mock.calls)).not.toMatch(/synthetic-private|synthetic-port|synthetic-grant/);
    } finally { await new Promise<void>(resolve => refused.close(() => resolve())); }
  });

  describe("dial backoff across opens of a dead worker", () => {
    let dead: { url: string; dials: () => number; close: () => Promise<void> };
    let now: number;
    // A route that accepts TCP and never answers: each dial waits out its whole connect window.
    const hanging = async () => {
      const accepted: Socket[] = [];
      const tcp = createTcpServer(socket => { accepted.push(socket); socket.on("error", () => {}); });
      await new Promise<void>(resolve => tcp.listen(0, "127.0.0.1", resolve));
      return { url: `http://127.0.0.1:${(tcp.address() as AddressInfo).port}`, dials: () => accepted.length,
        close: () => new Promise<void>(resolve => { for (const socket of accepted) socket.destroy(); tcp.close(() => resolve()); }) };
    };
    const closed = (ws: WebSocket) => new Promise<[number, string]>(resolve => {
      if (ws.readyState === WebSocket.CLOSED) resolve([0, "already closed"]);
      ws.once("close", (code, reason) => resolve([code, String(reason)]));
    });
    const open = async (explicit: boolean) => { ticketWake = explicit; const ws = await app(); return closed(ws); };
    let bootId: string;

    beforeEach(async () => {
      dead = await hanging(); now = 1_000_000; bootId = workspaceId; deps.timing = vi.fn();
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: dead.url, token: "synthetic-port-token", bootId }));
      relay.close();
      relay = new CloudV2Relay({ ...deps, connectWindowMs: 200, dialBackoff: new WorkerDialBackoff({ now: () => now, random: () => 1 }) });
    });
    afterEach(async () => { await dead.close(); });

    it("shares one dial among concurrent opens", async () => {
      relay.close();
      relay = new CloudV2Relay({ ...deps, connectWindowMs: 600, dialBackoff: new WorkerDialBackoff({ now: () => now }) });
      ticketWake = false;
      const clients = await Promise.all([app(), app(), app()]);
      expect(await Promise.all(clients.map(closed))).toEqual(Array(3).fill([1013, "workspace_starting"]));
      expect(dead.dials()).toBe(1);
    });

    it("fails passive opens inside the window without dialing, with the same close, and grows the window", async () => {
      expect(await open(false)).toEqual([1013, "workspace_starting"]);
      expect(dead.dials()).toBe(1);
      expect(await open(false)).toEqual([1013, "workspace_starting"]);
      expect(dead.dials()).toBe(1);
      now += 2_000;
      expect(await open(false)).toEqual([1013, "workspace_starting"]);
      expect(dead.dials()).toBe(2);
      now += 2_000;
      expect(await open(false)).toEqual([1013, "workspace_starting"]);
      expect(dead.dials()).toBe(2);
      relay.close();
      expect(deps.timing).toHaveBeenCalledWith(expect.objectContaining({ phase: "relay_window", counters: expect.objectContaining({ dialsHeldBack: 2 }) }));
    });

    it("dials again at once after worker activity, a ready hint or a new boot", async () => {
      await open(false);
      relay.workerActive(workspaceId);
      await open(false);
      expect(dead.dials()).toBe(2);
      relay.hintReady(workspaceId);
      await open(false);
      expect(dead.dials()).toBe(3);
      bootId = "7a2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11";
      await open(false);
      expect(dead.dials()).toBe(4);
      await open(false);
      expect(dead.dials()).toBe(4);
    });

    it("lets one explicit open through the window, and its failure keeps passive opens held back", async () => {
      await open(false);
      expect(await open(true)).toEqual([1013, "workspace_starting"]);
      expect(dead.dials()).toBe(2);
      expect(await open(false)).toEqual([1013, "workspace_starting"]);
      expect(dead.dials()).toBe(2);
    });

    it("still dials for Stop inside the window", async () => {
      await open(false);
      expect(await relay.stopWorkspace(workspace("running"), 400)).toBe(false);
      expect(dead.dials()).toBe(2);
    });

    it("gives an open that joins a connect its own deadline", async () => {
      relay.close();
      relay = new CloudV2Relay({ ...deps, connectWindowMs: 600, dialBackoff: new WorkerDialBackoff({ now: () => now }) });
      ticketWake = false;
      const started = Date.now();
      const first = closed(await app());
      await new Promise(resolve => setTimeout(resolve, Math.max(0, started + 250 - Date.now())));
      const joined = Date.now();
      const late = closed(await app());
      expect(await first).toEqual([1013, "workspace_starting"]);
      expect(Date.now() - started).toBeLessThan(800);
      expect(await late).toEqual([1013, "workspace_starting"]);
      expect(Date.now() - joined).toBeGreaterThanOrEqual(550);
    });

    it("bounds each shared connect window while passive opens keep arriving, carrying later opens with their own deadlines", async () => {
      const backoff = new WorkerDialBackoff();
      const recovery = { failed: vi.fn(), connected: vi.fn(async () => {}), exhausted: vi.fn(async () => {}) };
      relay.close(); relay = new CloudV2Relay({ ...deps, liveRecovery: recovery, connectWindowMs: 300, dialBackoff: backoff });
      ticketWake = false;
      const lives: Array<Promise<[number, string, number]>> = [];
      const started = Date.now();
      while (Date.now() - started < 1_200) {
        const at = Date.now();
        const ws = await app();
        lives.push(closed(ws).then(([code, reason]) => [code, reason, Date.now() - at]));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(backoff.blocked({ workspace: workspace(state), accessEpoch, url: dead.url, token: "synthetic-port-token", bootId })).toBe(true);
      expect(recovery.exhausted).toHaveBeenCalledOnce();
      expect(dead.dials()).toBe(1);
      expect(vi.mocked(deps.workerRoute).mock.calls.length).toBeGreaterThan(1);
      const ended = await Promise.all(lives);
      expect(ended.length).toBeGreaterThanOrEqual(8);
      for (const [code, reason, lived] of ended) {
        expect([code, reason]).toEqual([1013, "workspace_starting"]);
        expect(lived).toBeGreaterThanOrEqual(280);
        expect(lived).toBeLessThan(700);
      }
    });

    it("finishes one start from the first open when the next window connects", async () => {
      state = "starting";
      const finish = vi.fn(), waiting = vi.fn((_id: string, _opened: number) => finish);
      const opened = Date.now();
      relay.close();
      relay = new CloudV2Relay({ ...deps, starts: { waiting }, connectWindowMs: 600 });
      vi.mocked(deps.workerRoute).mockImplementationOnce(async () => {
        state = "running";
        return { workspace: workspace(state), accessEpoch, url: dead.url, token: "synthetic-port-token", bootId };
      }).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: workerUrl, token: "synthetic-port-token", bootId }));
      const first = closed(await app());
      await vi.waitFor(() => expect(dead.dials()).toBe(1));
      await new Promise(resolve => setTimeout(resolve, 200));
      const second = await app();
      await first;
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
      // The worker's side sees the connection a moment before the relay does.
      await vi.waitFor(() => expect(finish).toHaveBeenCalled());
      expect(second.readyState).toBe(WebSocket.OPEN);
      expect(waiting).toHaveBeenCalledOnce();
      expect(waiting.mock.calls[0]![1]).toBeGreaterThanOrEqual(opened);
      expect(finish).toHaveBeenCalledExactlyOnceWith("ready", expect.any(Number), 2);
      expect(finish.mock.calls[0]![1] - waiting.mock.calls[0]![1]).toBeGreaterThanOrEqual(550);
    });

    it("bounds a carried open's readiness wait by the time left in its window", async () => {
      // The first wait finds the worker ready; a later boot has said hello but not applied its configuration.
      let waits = 0;
      const waitReady = vi.fn((_workspace: CloudV2Workspace, signal: AbortSignal, ms: number) => waits++ === 0 ? Promise.resolve()
        : new Promise<void>(resolve => { const timer = setTimeout(resolve, Math.min(ms, 2_000)); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }); }));
      relay.close(); relay = new CloudV2Relay({ ...deps, waitReady, connectWindowMs: 300, dialBackoff: new WorkerDialBackoff() });
      ticketWake = false;
      const first = closed(await app());
      await new Promise(resolve => setTimeout(resolve, 150));
      const joined = Date.now();
      const carried = closed(await app());
      expect(await first).toEqual([1013, "workspace_starting"]);
      expect(await carried).toEqual([1013, "workspace_starting"]);
      expect(Date.now() - joined).toBeLessThan(700);
      expect(waitReady).toHaveBeenCalledTimes(2);
      expect(waitReady.mock.calls[1]![2]).toBeLessThanOrEqual(300);
    });

    it("lets only the first joining Stop extend a window, ending each later Stop at its own deadline", async () => {
      const waitReady = vi.fn(async () => {});
      relay.close(); relay = new CloudV2Relay({ ...deps, waitReady, connectWindowMs: 300, dialBackoff: new WorkerDialBackoff() });
      ticketWake = false;
      const passive = closed(await app());
      await expect.poll(() => dead.dials()).toBe(1);
      const stops: Array<Promise<[boolean, number]>> = [];
      const started = Date.now();
      while (Date.now() - started < 1_000) {
        const at = Date.now();
        stops.push(relay.stopWorkspace(workspace("running"), 5_000).then(ok => [ok, Date.now() - at]));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(await passive).toEqual([1013, "workspace_starting"]);
      const ended = await Promise.all(stops);
      expect(ended.length).toBeGreaterThanOrEqual(8);
      for (const [ok, lived] of ended) {
        expect(ok).toBe(false);
        expect(lived).toBeLessThan(650);
      }
      // The open's window ended once its first Stop's deadline passed; later windows read the route again.
      expect(vi.mocked(deps.workerRoute).mock.calls.length).toBeGreaterThan(2);
    });

    it("keeps an explicit open's dial through the hold when it joins a failing dial and is carried", async () => {
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 300, dialBackoff: new WorkerDialBackoff() });
      ticketWake = false;
      const passive = closed(await app());
      await expect.poll(() => dead.dials()).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 100));
      ticketWake = true;
      const explicit = closed(await app());
      expect(await passive).toEqual([1013, "workspace_starting"]);
      await expect.poll(() => dead.dials(), { timeout: 250, interval: 10 }).toBe(2);
      expect(await explicit).toEqual([1013, "workspace_starting"]);
    });

    it("keeps proof of life that arrived during the failing dial, however many other workspaces prove themselves", async () => {
      const backoff = new WorkerDialBackoff({ now: () => now });
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 300, dialBackoff: backoff });
      ticketWake = false;
      const client = closed(await app());
      await expect.poll(() => dead.dials()).toBe(1);
      relay.workerActive(workspaceId);
      for (let i = 0; i < 2_000; i++) relay.workerActive(`other-${i}`);
      expect(await client).toEqual([1013, "workspace_starting"]);
      expect(backoff.blocked({ workspace: workspace(state), accessEpoch, url: dead.url, token: "synthetic-port-token", bootId })).toBe(false);
    });

    it("does not hold back a route whose connect was abandoned before its window ended", async () => {
      const port = await new Promise<number>(resolve => {
        const tcp = createTcpServer().listen(0, "127.0.0.1", () => { const { port } = tcp.address() as AddressInfo; tcp.close(() => resolve(port)); });
      });
      const route = { workspace: workspace(state), accessEpoch, url: `http://127.0.0.1:${port}`, token: "synthetic-port-token", bootId };
      vi.mocked(deps.workerRoute).mockImplementation(async () => route);
      const backoff = new WorkerDialBackoff();
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 5_000, dialBackoff: backoff });
      ticketWake = false;
      const client = await app();
      await expect.poll(() => vi.mocked(deps.workerRoute).mock.calls.length).toBeGreaterThanOrEqual(2);
      client.close();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(backoff.blocked(route)).toBe(false);
    });
  });

  describe("passive opens during a dial hold", () => {
    let healthy: boolean, dials: number;
    const unanswered: Array<(ok: boolean, status?: number) => void> = [];
    const route = () => ({ workspace: workspace(state), accessEpoch, url: workerUrl, token: "synthetic-port-token", bootId: workspaceId });
    const closes = (ws: WebSocket) => { const seen: number[] = []; ws.on("close", code => seen.push(code)); return seen; };
    beforeEach(() => {
      healthy = false; dials = 0; ticketWake = false;
      // An unhealthy worker never answers its upgrade, so each dial waits out its connect window.
      workerServer.options.verifyClient = (_info, done) => { dials++; if (healthy) done(true); else unanswered.push(done); };
      vi.mocked(deps.workerRoute).mockImplementation(async () => route());
    });
    afterEach(() => { for (const done of unanswered.splice(0)) done(false, 503); });

    it("keeps an open made during a hold and connects when the hold ends, inside the Mac's deadline", async () => {
      // A reported timeline at 1/100 scale: a 60 s connect window fails after four earlier failures and holds the
      // route for 27 s; the worker recovers; the Mac retries 20 s later and gives up at 120 s.
      const backoff = new WorkerDialBackoff({ baseMs: 20, maxMs: 300, random: () => 0.5 });
      for (let i = 0; i < 4; i++) backoff.failed(route());
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 600, dialBackoff: backoff });
      const started = Date.now();
      const first = await app();
      await new Promise<void>(resolve => first.once("close", () => resolve()));
      expect(backoff.blocked(route())).toBe(true);
      healthy = true;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, started + 800 - Date.now())));
      const retry = await app(), seen = closes(retry);
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1), { timeout: 1_000, interval: 10 });
      expect(Date.now() - started).toBeLessThan(1_200);
      expect(seen).toEqual([]);
      expect(dials).toBe(2);
    });

    it("lets Stop end a hold that opens are already waiting on", async () => {
      const backoff = new WorkerDialBackoff({ random: () => 0.5 });
      backoff.failed(route());
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 5_000, dialBackoff: backoff });
      healthy = true;
      workerServer.on("connection", socket => socket.on("message", raw => {
        const frame = JSON.parse(String(raw));
        if (frame.t === "stop") socket.send(JSON.stringify({ t: "stop-ack", id: frame.id }));
      }));
      await app();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(dials).toBe(0);
      expect(await relay.stopWorkspace(workspace("running"), 1_000)).toBe(true);
      expect(dials).toBe(1);
    });

    it("keeps Stop's own deadline when Stop moves the workspace to stopping and closes the Mac waiting on a hold", async () => {
      const backoff = new WorkerDialBackoff({ random: () => 0.5 });
      backoff.failed(route());
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 5_000, dialBackoff: backoff });
      healthy = true;
      workerServer.on("connection", socket => socket.on("message", raw => {
        const frame = JSON.parse(String(raw));
        if (frame.t === "stop") socket.send(JSON.stringify({ t: "stop-ack", id: frame.id }));
      }));
      // The Mac negotiates explicit wake; a passive reopen of it waits on the hold.
      const mac = await app(true);
      expect(mac.protocol).toBe(explicitWakeProtocol);
      const macClosed = new Promise<number>(resolve => mac.once("close", code => resolve(code)));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(dials).toBe(0);
      state = "stopping";
      expect(await relay.stopWorkspace(workspace("stopping"), 1_000)).toBe(true);
      expect(dials).toBe(1);
      expect(await macClosed).toBe(4009);
    });

    it("ends a hold once its last open leaves", async () => {
      const backoff = new WorkerDialBackoff({ random: () => 0.5 });
      backoff.failed(route());
      relay.close(); relay = new CloudV2Relay({ ...deps, idleMs: 10_000, connectWindowMs: 5_000, dialBackoff: backoff });
      const rooms = (relay as unknown as { rooms: Map<string, { dialing?: Promise<void> }> }).rooms;
      const passive = await app();
      await expect.poll(() => !!rooms.get(workspaceId)?.dialing).toBe(true);
      passive.close();
      await expect.poll(() => !!rooms.get(workspaceId)?.dialing, { timeout: 300 }).toBe(false);
      expect(dials).toBe(0);
    });

    // A replacement boot ends the hold by itself; on the same boot only the carried explicit dial gets through it.
    it.each([["a replacement boot", "7a2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11"], ["the same boot", workspaceId]])(
      "keeps an explicit open's dial and records nothing when the route refresh after its hold crosses the deadline (%s)", async (_case, bootId) => {
      const backoff = new WorkerDialBackoff({ random: () => 0.5 });
      backoff.failed(route());
      const recovery = { failed: vi.fn(), connected: vi.fn(async () => {}), exhausted: vi.fn(async () => {}) };
      // The refresh that first returns this route finishes after the window's deadline.
      const replacement = () => ({ ...route(), bootId });
      let reads = 0;
      vi.mocked(deps.workerRoute).mockImplementation(async () => {
        reads++;
        if (reads === 1) return route();
        if (reads === 2) await new Promise(resolve => setTimeout(resolve, 250));
        return replacement();
      });
      relay.close();
      relay = new CloudV2Relay({ ...deps, waitReady: vi.fn(async () => {}), liveRecovery: recovery, connectWindowMs: 300, dialBackoff: backoff });
      healthy = true;
      await app();
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(dials).toBe(0);
      ticketWake = true;
      await app();
      // The worker server sees the connection before the relay's dial resolves; the relay clears the hold, then
      // reports the carrier to live recovery, in one step once its own dial resolves.
      await vi.waitFor(() => expect(recovery.connected).toHaveBeenCalledWith(replacement()), { timeout: 1_000, interval: 10 });
      expect(backoff.blocked(replacement())).toBe(false);
      expect(connectedWorkers).toHaveLength(1);
      expect(dials).toBe(1);
      expect(recovery.failed).not.toHaveBeenCalled();
      expect(recovery.exhausted).not.toHaveBeenCalled();
    });

    it("holds again when the explicit open that ended a hold leaves during the route refresh", async () => {
      const backoff = new WorkerDialBackoff({ random: () => 0.5 });
      backoff.failed(route());
      const recovery = { failed: vi.fn(), connected: vi.fn(async () => {}), exhausted: vi.fn(async () => {}) };
      workerServer.options.verifyClient = (_info, done) => { dials++; done(false, 503); };
      let reads = 0;
      vi.mocked(deps.workerRoute).mockImplementation(async () => {
        reads++;
        if (reads === 2) await new Promise(resolve => setTimeout(resolve, 250));
        return route();
      });
      relay.close();
      relay = new CloudV2Relay({ ...deps, waitReady: vi.fn(async () => {}), liveRecovery: recovery, connectWindowMs: 500, dialBackoff: backoff });
      const passive = await app();
      const passiveClosed = new Promise<[number, string]>(resolve => passive.once("close", (code, reason) => resolve([code, String(reason)])));
      await new Promise(resolve => setTimeout(resolve, 100));
      ticketWake = true;
      const explicit = await app();
      await expect.poll(() => reads).toBe(2);
      explicit.close();
      expect(await passiveClosed).toEqual([1013, "workspace_starting"]);
      expect(dials).toBe(0);
      expect(recovery.exhausted).not.toHaveBeenCalled();
      expect(backoff.blocked(route())).toBe(true);
    });

    it("ends a hold for an explicit open that joins it", async () => {
      const backoff = new WorkerDialBackoff({ random: () => 0.5 });
      backoff.failed(route());
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 5_000, dialBackoff: backoff });
      healthy = true;
      const passive = await app(), seen = closes(passive);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(dials).toBe(0);
      ticketWake = true;
      const joined = Date.now();
      await app();
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1), { timeout: 1_000, interval: 10 });
      expect(Date.now() - joined).toBeLessThan(1_000);
      expect(dials).toBe(1);
      expect(seen).toEqual([]);
    });

    it.each(["workerActive", "hintReady"] as const)("dials at once on %s during a hold, sharing one dial among waiting opens", async proof => {
      const backoff = new WorkerDialBackoff({ random: () => 0.5 });
      backoff.failed(route());
      relay.close(); relay = new CloudV2Relay({ ...deps, connectWindowMs: 5_000, dialBackoff: backoff });
      healthy = true;
      const opens = await Promise.all([app(), app(), app()]), seen = opens.map(closes);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(dials).toBe(0);
      const proved = Date.now();
      relay[proof](workspaceId);
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1), { timeout: 1_000, interval: 10 });
      expect(Date.now() - proved).toBeLessThan(1_000);
      expect(dials).toBe(1);
      expect(seen.flat()).toEqual([]);
    });
  });

  it("logs each app bridge close with its code and a closed reason, never a free-text one", async () => {
    deps.logger = { warn: vi.fn() };
    await worker();
    const client = await app();
    client.close(4000, "synthetic-private-canary");
    await vi.waitFor(() => expect(deps.logger!.warn).toHaveBeenCalledWith("[cloud-v2] client closed",
      expect.objectContaining({ workspaceId: workspaceId.slice(0, 8), code: 4000, reason: "other", heartbeat: false })));
    expect(JSON.stringify(vi.mocked(deps.logger.warn).mock.calls)).not.toContain("synthetic-private");
  });

  it("logs a carrier protocol refusal without treating it as a gateway failure or retaining its reason", async () => {
    deps.logger = { warn: vi.fn() };
    deps.liveRecovery = { failed: vi.fn(), connected: vi.fn(async () => {}), exhausted: vi.fn(async () => {}) };
    workerServer.on("connection", ws => ws.close(4003, "synthetic-private-canary"));
    await app();
    await vi.waitFor(() => expect(deps.logger!.warn).toHaveBeenCalledWith("[cloud-v2] carrier closed", expect.objectContaining({ code: 4003 })));
    expect(deps.liveRecovery.failed).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(deps.logger.warn).mock.calls)).not.toContain("synthetic-private");
  });

  it("commits legacy sender retirement before forwarding a prompt", async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    deps.retireLocalSender = vi.fn(async () => { entered(); await held; });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", data => frames.push(JSON.parse(String(data)))));
    await worker();
    const frame = { type: "AGENT_PROMPT", id: "legacy", sessionId: "native-execution" };
    sockets[0]!.send(JSON.stringify(frame));
    await started;
    expect(frames.some(value => value.frame?.id === frame.id)).toBe(false);
    release();
    await vi.waitFor(() => expect(frames.some(value => value.frame?.id === frame.id)).toBe(true));
    expect(deps.retireLocalSender).toHaveBeenCalledExactlyOnceWith(workspaceId, workspaceId, "0", ticketSession);
  });

  it("marks explicit work and ignores attach, disconnect and passive Git reads", async () => {
    let now = Date.now();
    deps.now = () => now;
    const mark = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = mark;
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", data => frames.push(JSON.parse(String(data)))));
    const client = await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "open")).toBe(true));
    expect(mark).not.toHaveBeenCalled();
    for (const [type, op, params, count] of [
      ["WORKSPACE_REQUEST", "git.status", {}, 0],
      ["WORKSPACE_REQUEST", "git.repoBranchCatalog", { fetch: false }, 0],
      ["WORKSPACE_REQUEST", "file.write", {}, 1],
      ["WORKSPACE_REQUEST", "git.stage", {}, 2],
      ["WORKSPACE_REQUEST", "git.repoBranchCatalog", { fetch: true }, 3],
      ["AGENT_STEER", undefined, {}, 4],
    ] as const) {
      now += 60_000;
      const id = String(now);
      client.send(JSON.stringify({ type, op, params, id, source: "browser", timestamp: now, sessionId: "chat" }));
      await vi.waitFor(() => expect(frames.at(-1)?.frame?.id).toBe(id));
      expect(mark).toHaveBeenCalledTimes(count);
    }
    client.close();
    await vi.waitFor(() => expect(frames.at(-1)?.t).toBe("close"));
    expect(mark).toHaveBeenCalledTimes(4);
  });

  it("records user and legacy PTY writes at the relay and forwards all three byte sequences", async () => {
    let now = Date.now();
    deps.now = () => now;
    const mark = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = mark;
    const frames: unknown[] = [];
    workerServer.on("connection", carrier => carrier.on("message", raw => {
      const item = JSON.parse(String(raw));
      if (item.frame?.type === "PTY_WRITE") frames.push(item.frame);
    }));
    const client = await app();
    for (const [fields, count] of [
      [{ id: "auto", data: "\x1b[1;1R", inputSource: "auto" }, 0],
      [{ id: "user", data: "入力", inputSource: "user" }, 1],
      [{ id: "legacy", data: "x" }, 2],
    ] as const) {
      now += 60_000;
      const frame = { source: "browser", timestamp: 1, type: "PTY_WRITE", sessionId: "terminal", ...fields };
      client.send(JSON.stringify(frame));
      await vi.waitFor(() => expect(frames.at(-1)).toEqual(frame));
      expect(mark).toHaveBeenCalledTimes(count);
    }
  });

  it("counts an upload while its pieces arrive, not a question about it or its end", async () => {
    let now = Date.now();
    deps.now = () => now;
    const mark = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = mark;
    const frames: { id: string }[] = [];
    workerServer.on("connection", carrier => carrier.on("message", raw => {
      const item = JSON.parse(String(raw));
      if (item.t === "frame") frames.push(item.frame);
    }));
    const client = await app();
    const path = ".context/attachments/film.mov", resume = { sha256: "a".repeat(64) };
    for (const [id, params, count] of [
      ["piece", { path, base64: "AQID", offset: 0 }, 1],
      ["resumed", { path, offset: 3, resume: { ...resume, chunk: "BA==" } }, 2],
      ["question", { path, resume: { ...resume, probe: true } }, 2],
      ["abort", { path, base64: "", abort: true }, 2],
    ] as const) {
      now += 60_000;
      client.send(JSON.stringify({ source: "browser", timestamp: 1, type: "WORKSPACE_REQUEST", id, op: "attachment.write", params }));
      await vi.waitFor(() => expect(frames.at(-1)?.id).toBe(id));
      expect(mark).toHaveBeenCalledTimes(count);
    }
  });

  it("counts a command that a person runs, not the apps that open, follow or stop it", async () => {
    let now = Date.now();
    deps.now = () => now;
    const mark = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = mark;
    const frames: unknown[] = [];
    workerServer.on("connection", carrier => carrier.on("message", raw => {
      const item = JSON.parse(String(raw));
      if (item.t === "frame") frames.push(item.frame);
    }));
    const client = await app();
    for (const [fields, count] of [
      [{ type: "PTY_CREATE", id: "open" }, 0],
      [{ type: "PTY_CREATE", id: "run", command: { run: "npm test" } }, 1],
      [{ type: "PTY_CREATE", id: "attach", command: { attach: true } }, 1],
      [{ type: "PTY_CREATE", id: "show", command: { show: true } }, 1],
      [{ type: "PTY_KILL", id: "stop", stop: true }, 1],
    ] as const) {
      now += 60_000;
      const frame = { source: "browser", timestamp: 1, sessionId: "terminal", ...fields };
      client.send(JSON.stringify(frame));
      await vi.waitFor(() => expect(frames.at(-1)).toEqual(frame));
      expect(mark).toHaveBeenCalledTimes(count);
    }
  });

  it("forwards typing and legacy prompts while sharing one activity mark per room per minute", async () => {
    let now = Date.now();
    deps.now = () => now;
    const writing = Promise.withResolvers<void>();
    const mark = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = mark;
    const frames: unknown[] = [];
    workerServer.on("connection", carrier => carrier.on("message", raw => {
      const item = JSON.parse(String(raw));
      if (item.t === "frame") frames.push(item.frame);
    }));
    const client = await app();
    const second = await app();
    const forward = async (socket: WebSocket, frame: object) => {
      socket.send(JSON.stringify(frame));
      await vi.waitFor(() => expect(frames.at(-1)).toEqual(frame));
    };
    const write = (i: number) => ({
      type: "PTY_WRITE", sessionId: "terminal", id: `key-${i}`, data: String(i), inputSource: "user", source: "browser", timestamp: now,
    });
    try {
      mark.mockImplementation(() => writing.promise);
      await forward(client, write(0));
      now += 59_999;
      for (let i = 1; i < 5; i++) await forward(i % 2 ? second : client, write(i));
      await forward(second, { type: "AGENT_PROMPT", id: "within-window", sessionId: "native-execution" });
      expect(mark).toHaveBeenCalledExactlyOnceWith(workspaceId, "0", 0);

      now += 1;
      await forward(second, { type: "AGENT_STEER", id: "next-window", sessionId: "native-execution" });
      await forward(client, write(5));
      expect(mark).toHaveBeenCalledTimes(2);
      now += 35_000;
      await forward(client, write(6));
      now += 25_000;
      (relay as unknown as { heartbeat(): void }).heartbeat();
      expect(mark).toHaveBeenCalledTimes(3);
      expect(mark).toHaveBeenLastCalledWith(workspaceId, "0", 25_000);
    } finally { writing.resolve(); }
  });

  it("keeps forwarding after activity writes fail and warns once per room", async () => {
    let now = Date.now();
    deps.now = () => now;
    const mark = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = mark;
    const warn = vi.fn();
    deps.logger = { warn };
    const frames: unknown[] = [];
    workerServer.on("connection", carrier => carrier.on("message", raw => {
      const item = JSON.parse(String(raw));
      if (item.t === "frame") frames.push(item.frame);
    }));
    const client = await app();
    mark.mockRejectedValue(new Error("fixture database unavailable"));
    for (const frame of [
      { type: "PTY_WRITE", id: "typing", sessionId: "terminal", data: "x", source: "browser", timestamp: now },
      { type: "AGENT_STEER", id: "steer", sessionId: "native-execution" },
    ]) {
      client.send(JSON.stringify(frame));
      await vi.waitFor(() => expect(frames.at(-1)).toEqual(frame));
      expect(client.readyState).toBe(WebSocket.OPEN);
      now += 60_000;
    }
    expect(mark).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not record a relay-initiated disconnect", async () => {
    const mark = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = mark;
    const attached = Promise.withResolvers<void>(), detached = Promise.withResolvers<void>();
    workerServer.on("connection", carrier => carrier.on("message", raw => {
      const type = JSON.parse(String(raw)).t;
      if (type === "open") attached.resolve();
      if (type === "close") detached.resolve();
    }));
    const client = await app();
    await attached.promise;
    const closed = new Promise<number>(resolve => client.once("close", resolve));
    client.send("not-json");
    expect(await closed).toBe(4003);
    await detached.promise;
    expect(mark).not.toHaveBeenCalled();
  });

  it("does not forward legacy work when sender retirement fails", async () => {
    deps.retireLocalSender = vi.fn(async () => { throw new Error("fixture database unavailable"); });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", data => frames.push(JSON.parse(String(data)))));
    await worker();
    const a = sockets[0]!, closed = new Promise<number>(resolve => a.once("close", resolve));
    a.send(JSON.stringify({ type: "AGENT_STEER", id: "legacy-refused", sessionId: "native-execution" }));
    expect(await closed).toBe(1013);
    expect(frames.some(value => value.frame?.id === "legacy-refused")).toBe(false);
  });

  it("bounds frames waiting behind a legacy sender retirement",async () => {
    let entered!: () => void, release!: () => void;
    const observed = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    deps.retireLocalSender = vi.fn(async () => { entered(); await held; });
    await worker();
    const a = sockets[0]!, closed = new Promise<number>(resolve => a.once("close",resolve));
    try {
      a.send(JSON.stringify({ type: "AGENT_PROMPT",id: "held",sessionId: "native-execution" }));
      await observed;
      for (let i = 0; i < 65; i++) a.send(JSON.stringify({ type: "WORKSPACE_REQUEST",id: `queued-${i}`,op: "chats.list" }));
      await vi.waitFor(() => expect(a.readyState).not.toBe(WebSocket.OPEN));
      expect(await closed).toBe(1013);
    } finally { release(); }
  });

  describe("negotiated worker activity", () => {
    const enable = (features = "") => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: worker-push-v1${features ? `,${features}` : ""}`); });
      vi.mocked(deps.workerRoute).mockImplementation(async () => ({ workspace: workspace(state), accessEpoch, url: workerUrl,
        token: "synthetic-port-token", bootId: workspaceId, workerTokenHash: "a".repeat(64) }));
      deps.workerActivity = vi.fn(async () => ({ state, loginRevision, prompts: false }));
      const frames: any[] = [];
      workerServer.on("connection", ws => { ws.on("message", data => { frames.push(JSON.parse(String(data))); }); });
      return frames;
    };

    it.each(["", "push-signals-v10", "push-signals-v1", "push-signals-v1,runtime-update-v1"])(
      "negotiates timer changes and runtime hints for exact features: %s", async features => {
        const frames = enable(features), config = deps.config;
        deps.config = async workspace => ({ ...await config(workspace), promptOutbox: 1, pushSignals: 1, runtimeUpdate: 1 });
        await worker();
        await vi.waitFor(() => expect(frames.some(frame => frame.t === "push")).toBe(true));
        const accepted = features.split(",").includes("push-signals-v1");
        expect(frames.find(frame => frame.t === "config").pushSignals).toBe(accepted ? 1 : undefined);
        expect(frames.find(frame => frame.t === "push").runtimeUpdate)
          .toBe(accepted && features.includes("runtime-update-v1") ? true : undefined);
        frames.length = 0; loginRevision = "1"; await relay.refreshLogins();
        await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
        expect(frames.find(frame => frame.t === "config").pushSignals).toBe(accepted ? 1 : undefined);
        if (accepted && features.includes("runtime-update-v1"))
          await vi.waitFor(() => expect(frames.some(frame => frame.t === "push" && frame.runtimeUpdate === true)).toBe(true));
      });

    it("does not repeat relay authority reads for catalog-only notifications", async () => {
      enable(); await worker();
      const before = vi.mocked(deps.store.appAccessSnapshot).mock.calls.length;
      for (let i = 0; i < 40; i++) notification.emit("notification", { channel: "zeros_cloud_v2_catalog" });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledTimes(before);
      authorized = false; notification.emit("notification", { channel: "zeros_security_event" });
      await vi.waitFor(() => expect(sockets[0]!.readyState).not.toBe(WebSocket.OPEN));
    });

    it.each([["quiet-report-v1", true], ["quiet-report-v10", undefined], ["", undefined]] as const)("lets only a worker with quiet-report-v1 shorten the time (%s)", async (features, quiet) => {
      const frames = enable(features);
      await worker();
      await vi.waitFor(() => expect(frames.some(frame => frame.t === "push")).toBe(true));
      const carrier = [...workerServer.clients][0]!;
      for (const [id, idle] of [["11111111-1111-4111-8111-111111111111", true], ["22222222-2222-4222-8222-222222222222", false]] as const) {
        carrier.send(JSON.stringify({ t: "activity", id, idle }));
        await vi.waitFor(() => expect(frames.some(frame => frame.t === "activity-reply" && frame.id === id)).toBe(true));
        expect(vi.mocked(deps.workerActivity!).mock.calls.at(-1)![1]).toBe(idle);
        expect(vi.mocked(deps.workerActivity!).mock.calls.at(-1)![3]).toBe(quiet);
      }
    });

    it("binds activity to the dial proof and never forwards its reply to the app", async () => {
      const frames = enable(); relay.promptNotifications(true);
      const w = await worker(), a = sockets[0]!, appFrames: unknown[] = [];
      a.on("message", data => appFrames.push(JSON.parse(String(data))));
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "push", prompts: true }));
      const before = vi.mocked(deps.store.appAccessSnapshot).mock.calls.length;
      w.send(JSON.stringify({ t: "activity", id: workspaceId, idle: true }));
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "activity-reply", id: workspaceId, state: "running", loginRevision: "0", prompts: false }));
      expect(deps.workerActivity).toHaveBeenCalledExactlyOnceWith({ workspaceId, bootId: workspaceId, accessEpoch: "0", workerTokenHash: "a".repeat(64) }, true);
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledTimes(before);
      expect(appFrames).toEqual([]);
    });

    it.each([{ features: "", served: true }, { features: "checkout-upstream-v1", served: false }, { features: "checkout-upstream-v1", served: true }])(
      "offers checkout upstream reports on the dial only when served and advertised: $features, served=$served", async ({ features, served }) => {
        const frames = enable(features); deps.checkoutUpstream = served;
        await worker();
        await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
        expect(frames.find(frame => frame.t === "config").checkoutUpstream).toBe(features && served ? 1 : undefined);
      });

    it.each([{ features: "", served: true }, { features: "live-waiting-v1", served: false }, { features: "live-waiting-v1", served: true }])(
      "passes and confirms the waiting set only once offered, and otherwise ignores it without closing: $features, served=$served", async ({ features, served }) => {
        const frames = enable(features); deps.liveWaiting = served;
        const w = await worker();
        await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
        const offered = features === "live-waiting-v1" && served;
        expect(frames.find(frame => frame.t === "config").liveWaiting).toBe(offered ? 1 : undefined);
        w.send(JSON.stringify({ t: "activity", id: workspaceId, idle: false, waiting: { seq: 4, chats: ["chat"] } }));
        await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ t: "activity-reply", id: workspaceId })));
        const reply = frames.find(frame => frame.t === "activity-reply");
        expect(w.readyState).toBe(WebSocket.OPEN);
        if (offered) {
          expect(reply.waiting).toBe(4);
          expect(deps.workerActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bootId: workspaceId }), false, { seq: 4, chats: ["chat"] });
        } else {
          expect(reply).not.toHaveProperty("waiting");
          expect(deps.workerActivity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bootId: workspaceId }), false);
        }
      });

    it("withdraws prompt push during a LISTEN gap and reconciles on reconnect", async () => {
      const frames = enable(); relay.promptNotifications(true); await worker();
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "push", prompts: true }));
      frames.length = 0; relay.promptNotifications(false);
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "push", prompts: false }));
      expect(frames).not.toContainEqual({ t: "prompts" });
      frames.length = 0; relay.promptNotifications(true);
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "prompts" }));
      expect(frames).toContainEqual({ t: "push", prompts: true });
    });

    it("does not publish an activity read after the worker socket was replaced", async () => {
      const frames = enable();
      let entered!: () => void, release!: () => void;
      const reading = new Promise<void>(resolve => { entered = resolve; }), hold = new Promise<void>(resolve => { release = resolve; });
      deps.workerActivity = vi.fn(async () => { entered(); await hold; return { state, loginRevision, prompts: true }; });
      const w = await worker();
      await vi.waitFor(() => expect(frames).toContainEqual({ t: "push", prompts: false }));
      w.send(JSON.stringify({ t: "activity", id: workspaceId, idle: true })); await reading;
      try {
        w.terminate();
        await vi.waitFor(() => expect(connectedWorkers).toHaveLength(2));
        const successor = connectedWorkers[1]!;
        release();
        const boundary = new Promise<void>(resolve => successor.once("pong", () => resolve())); successor.ping(); await boundary;
        expect(frames.filter(frame => frame.t === "activity-reply")).toEqual([]);
      } finally { release(); }
    });

    it("keeps old workers on HTTPS and refuses an unnegotiated activity carrier", async () => {
      deps.workerActivity = vi.fn(async () => ({ state, loginRevision, prompts: false }));
      const frames: any[] = [];
      workerServer.on("connection", ws => { ws.on("message", data => { frames.push(JSON.parse(String(data))); }); });
      const w = await worker();
      await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
      expect(frames.some(frame => frame.t === "push")).toBe(false);
      const closed = new Promise<number>(resolve => w.once("close", resolve));
      w.send(JSON.stringify({ t: "activity", id: workspaceId, idle: true }));
      expect(await closed).toBe(4003);
      expect(deps.workerActivity).not.toHaveBeenCalled();
    });
  });

  describe("app frame authority window", () => {
    const ready = async () => {
      const w = await worker(), a = sockets[0]!, frames: any[] = [];
      w.on("message", raw => { const value = JSON.parse(String(raw)); if (value.t === "frame") frames.push(value.frame); });
      await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
      return { w, a, frames };
    };
    it("forwards app frames inside the window without another access read", async () => {
      let now = 1000; deps.now = () => now;
      const { a, frames } = await ready();
      vi.mocked(deps.store.appAccessSnapshot).mockClear();
      a.send(JSON.stringify({ type: "PING_A", id: "1" })); a.send(JSON.stringify({ type: "PING_B", id: "2" }));
      await vi.waitFor(() => expect(frames.map(frame => frame.id)).toEqual(["1", "2"]));
      expect(deps.store.appAccessSnapshot).not.toHaveBeenCalled();
      now += 4_000;
      a.send(JSON.stringify({ type: "PING_C", id: "3" }));
      await vi.waitFor(() => expect(frames.map(frame => frame.id)).toEqual(["1", "2", "3"]));
      expect(deps.store.appAccessSnapshot).not.toHaveBeenCalled();
    });
    it("re-reads access once the window, anchored before the read, has passed; forwarding never renews it", async () => {
      let now = 1000; deps.now = () => now;
      const { a, frames } = await ready();
      vi.mocked(deps.store.appAccessSnapshot).mockClear();
      now += 4_999; a.send(JSON.stringify({ type: "PING", id: "1" }));
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      now += 2; a.send(JSON.stringify({ type: "PING", id: "2" }));
      await vi.waitFor(() => expect(frames).toHaveLength(2));
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledOnce();
    });
    it("honors a session expiry earlier than the window", async () => {
      let now = 1000; deps.now = () => now;
      vi.mocked(deps.store.appAccessSnapshot).mockImplementation(async (_id, sessions) =>
        authorized ? { accessEpoch, activeSessionIds: sessions.filter(id => !revokedSessions.has(id)), validUntil: now + 1_000 } : null);
      const { a, frames } = await ready();
      vi.mocked(deps.store.appAccessSnapshot).mockClear();
      now += 1_001; a.send(JSON.stringify({ type: "PING", id: "1" }));
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledOnce();
    });
    it("forwards nothing more after a security event revokes access mid-window", async () => {
      let now = 1000; deps.now = () => now;
      const { a, frames } = await ready();
      authorized = false;
      notification.emit("notification", { channel: "zeros_security_event" });
      a.send(JSON.stringify({ type: "PING", id: "late" }));
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      expect(frames).toEqual([]);
    });
    it("re-reads after a sibling joins, so the sibling's own session expiry applies", async () => {
      let now = 1000; deps.now = () => now;
      const { w, frames } = await ready();
      const opens: any[] = [];
      w.on("message", raw => { const value = JSON.parse(String(raw)); if (value.t === "open") opens.push(value); });
      ticketSession = "session-b";
      const b = await app();
      await vi.waitFor(() => expect(opens).toHaveLength(1));
      vi.mocked(deps.store.appAccessSnapshot).mockClear();
      b.send(JSON.stringify({ type: "PING", id: "b1" }));
      await vi.waitFor(() => expect(frames.map(frame => frame.id)).toEqual(["b1"]));
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledOnce();
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledWith(workspaceId, expect.arrayContaining(["session-a", "session-b"]));
    });
    it("does not reuse a window across a source revalidation that is still reading", async () => {
      let now = 1000; deps.now = () => now;
      const { a, frames } = await ready();
      let release!: () => void;
      const original = vi.mocked(deps.store.appAccessSnapshot).getMockImplementation()!;
      vi.mocked(deps.store.appAccessSnapshot).mockImplementationOnce(async (id, sessions) => {
        await new Promise<void>(resolve => { release = resolve; });
        authorized = false;
        return original(id, sessions);
      });
      relay.revalidateSources({});
      a.send(JSON.stringify({ type: "PING", id: "held" }));
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(frames).toEqual([]);
      release();
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      expect(frames).toEqual([]);
    });
  });

  describe("app access cache (CLOUD_V2_APP_ACCESS_CACHE)", () => {
    let now: number, healthy: boolean, cache: WorkerSessionCache;
    const setup = (mode: "on" | "shadow") => {
      now = 1000; healthy = true; deps.now = () => now;
      cache = new WorkerSessionCache({ mode, healthy: () => healthy, monotonic: () => now, maxAgeMs: APP_ACCESS_SAFETY_MS });
      deps.appAccess = { cache, read: vi.fn(async (_id: string, sessions: readonly string[]) => authorized ? {
        snapshot: { accessEpoch, loginRevision, activeSessionIds: sessions.filter(id => !revokedSessions.has(id)) },
        scopes: { workspaceId, organizationId: workspaceId, userIds: [workspaceId] }, remainingMs: null } : null) };
    };
    const reads = () => vi.mocked(deps.appAccess!.read).mock.calls.length + vi.mocked(deps.store.appAccessSnapshot).mock.calls.length;
    const ready = async () => {
      const w = await worker(), a = sockets[0]!, frames: any[] = [];
      w.on("message", raw => { const value = JSON.parse(String(raw)); if (value.t === "frame") frames.push(value.frame); });
      await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
      // The connect's own read, at 1000, keeps the entry.
      expect(deps.appAccess!.read).toHaveBeenCalledOnce();
      vi.mocked(deps.appAccess!.read).mockClear(); vi.mocked(deps.store.appAccessSnapshot).mockClear();
      const send = async (id: string) => { const before = frames.length; a.send(JSON.stringify({ type: "PING", id })); await vi.waitFor(() => expect(frames.length).toBe(before + 1)); };
      return { w, a, frames, send };
    };

    it("forwards past the window without a read while the entry holds, until the safety reread", async () => {
      setup("on");
      const { send } = await ready();
      for (let step = 0; step < 11; step++) { now += 5_000; await send(`p${step}`); }
      expect(reads()).toBe(0);
      expect(cache.counters.hits).toBe(11);
      now += 5_001; await send("safety");
      expect(deps.appAccess!.read).toHaveBeenCalledOnce();
    });

    it("rereads at the next frame after a notice for the workspace or its creator, not another person's", async () => {
      setup("on");
      const { send } = await ready();
      now += 5_000; cache.invalidate({ userId: "00000000-0000-4000-8000-000000000001" }); await send("other");
      expect(reads()).toBe(0);
      cache.invalidate({ userId: workspaceId }); await send("creator");
      expect(deps.appAccess!.read).toHaveBeenCalledOnce();
      now += 5_000; cache.invalidate({ workspaceId }); await send("workspace");
      expect(deps.appAccess!.read).toHaveBeenCalledTimes(2);
    });

    it("keeps the legacy window while the cache is unhealthy, and keeps entries again once it is proven", async () => {
      setup("on");
      const { send } = await ready();
      healthy = false; now += 5_000; await send("unhealthy");
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledOnce();
      now += 5_000; await send("still");
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledTimes(2);
      expect(deps.appAccess!.read).not.toHaveBeenCalled();
      healthy = true; now += 5_000; await send("again");
      expect(deps.appAccess!.read).toHaveBeenCalledOnce();
      now += 5_000; await send("held");
      expect(reads()).toBe(3);
    });

    it("closes a revoked session at its security event, inside an entry", async () => {
      setup("on");
      const { a } = await ready();
      now += 20_000;
      revokedSessions.add("session-a");
      notification.emit("notification", { channel: "zeros_security_event" });
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    });

    it("rereads after a sibling joins, so the sibling's session expiry bounds the next entry", async () => {
      setup("on");
      const { w, send } = await ready();
      const opens: any[] = [];
      w.on("message", raw => { const value = JSON.parse(String(raw)); if (value.t === "open") opens.push(value); });
      now += 5_000; ticketSession = "session-b";
      await app();
      await vi.waitFor(() => expect(opens).toHaveLength(1));
      vi.mocked(deps.store.appAccessSnapshot).mockClear();
      await send("after-join");
      expect(deps.appAccess!.read).toHaveBeenCalledWith(workspaceId, expect.arrayContaining(["session-a", "session-b"]));
    });

    it("bounds an entry by the clock boundary its read found", async () => {
      setup("on");
      vi.mocked(deps.appAccess!.read).mockImplementation(async (_id, sessions) => ({
        snapshot: { accessEpoch, loginRevision, activeSessionIds: [...sessions] },
        scopes: { workspaceId, organizationId: workspaceId, userIds: [workspaceId] }, remainingMs: 12_000 }));
      const { send } = await ready();
      now += 5_000; await send("inside");
      expect(reads()).toBe(0);
      now += 7_000; await send("boundary");
      expect(deps.appAccess!.read).toHaveBeenCalledOnce();
    });

    it("shadow rereads every window and reports what the entry would have hidden", async () => {
      setup("shadow");
      const logged: string[] = [];
      cache = new WorkerSessionCache({ mode: "shadow", healthy: () => healthy, monotonic: () => now, maxAgeMs: APP_ACCESS_SAFETY_MS, log: line => logged.push(line) });
      deps.appAccess!.cache = cache;
      const { a, send } = await ready();
      now += 5_000; await send("same");
      expect(deps.appAccess!.read).toHaveBeenCalledOnce();
      expect(cache.counters.mismatches).toBe(0);
      // A revocation with no notice reaches the shadow reread: the client closes and the mismatch is counted.
      now += 5_000; revokedSessions.add("session-a");
      a.send(JSON.stringify({ type: "PING", id: "revoked" }));
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      expect(cache.counters.mismatches).toBe(1);
      expect(cache.mismatchReasons.get("session")).toBe(1);
      expect(logged.join("\n")).not.toContain("session-a");
    });
  });

  describe("relay readiness", () => {
    const opened = (frames: any[]) => frames.filter(frame => frame.t === "open").length;
    it("retries a running worker still initializing at sub-second intervals", async () => {
      delete deps.retryBaseMs; delete deps.retryMaxMs;
      let dials = 0;
      // Not yet serving: a 503, retried. (A refused grant is another boot answering; see the stale boot tests.)
      workerServer.options.verifyClient = (_info, done) => { if (++dials >= 5) done(true); else done(false, 503); };
      const waits: number[] = [], target = relay as unknown as { retryWait(room: unknown, ms: number): Promise<boolean> };
      vi.spyOn(target, "retryWait").mockImplementation(async (_room, ms) => { waits.push(ms); return false; });
      await app();
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
      expect(dials).toBe(5);
      expect(waits).toEqual([250, 500, 500, 500]);
    });
    it("reads authority once for a first dial while its window is fresh", async () => {
      let now = 1000; deps.now = () => now;
      const frames: any[] = [];
      workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(opened(frames)).toBe(1));
      // One admission read and one connect read; the post-dial and configuration rechecks reuse the window.
      expect(deps.store.appAccessSnapshot).toHaveBeenCalledTimes(2);
    });
    it("rechecks authority after a configuration build that outlived the window", async () => {
      let now = 1000; deps.now = () => now;
      let release!: () => void;
      const original = deps.config;
      deps.config = vi.fn(async ws => { await new Promise<void>(resolve => { release = resolve; }); return original(ws); });
      const frames: any[] = [];
      workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
      const a = await app();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      authorized = false; now += 5_000;
      release();
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      expect(frames.some(frame => frame.t === "config" || frame.t === "open")).toBe(false);
    });
    it("does not deliver configuration when a security event revokes access while it builds", async () => {
      let now = 1000; deps.now = () => now;
      let release!: () => void;
      const original = deps.config;
      deps.config = vi.fn(async ws => { await new Promise<void>(resolve => { release = resolve; }); return original(ws); });
      const frames: any[] = [];
      workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
      const a = await app();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      authorized = false;
      notification.emit("notification", { channel: "zeros_security_event" });
      release();
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      expect(frames.some(frame => frame.t === "config" || frame.t === "open")).toBe(false);
    });
    it("dials as soon as a ready hint arrives instead of waiting out the retry delay", async () => {
      deps.retryBaseMs = 60_000; deps.retryMaxMs = 60_000;
      state = "starting";
      await app();
      await vi.waitFor(() => expect(deps.workerRoute).toHaveBeenCalledTimes(1));
      state = "running";
      relay.hintReady(workspaceId);
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
      expect(deps.workerRoute).toHaveBeenCalledTimes(2);
    });
    it("restarts the retry backoff after a ready hint so a refused first dial is retried at the base delay", async () => {
      deps.retryBaseMs = 1; deps.retryMaxMs = 60_000;
      state = "starting";
      const waits: number[] = [], target = relay as unknown as { retryWait(room: unknown, ms: number): Promise<boolean> };
      const wait = target.retryWait.bind(relay);
      vi.spyOn(target, "retryWait").mockImplementation((room, ms) => { waits.push(ms); return wait(room, ms); });
      const original = vi.mocked(deps.workerRoute).getMockImplementation()!;
      let refused = false;
      vi.mocked(deps.workerRoute).mockImplementation(async id => {
        const route = await original(id);
        if (state !== "running" || refused || !route) return route;
        refused = true; return { ...route, url: "http://127.0.0.1:9/" };
      });
      await app();
      await vi.waitFor(() => expect(waits).toContain(16));
      state = "running"; relay.hintReady(workspaceId);
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
      expect(refused).toBe(true);
      expect(waits.at(-1)).toBe(1);
    });
  it("keeps Stop boot rotation across a ready hint after a rejected dial", async () => {
    state = "stopping";
    const oldBoot = "11111111-1111-4111-8111-111111111111", nextBoot = "22222222-2222-4222-8222-222222222222";
    const minted: string[] = [];
    const original = vi.mocked(deps.workerRoute).getMockImplementation()!;
    vi.mocked(deps.workerRoute).mockImplementation(async id => ({ ...(await original(id))!, stopBootIds: [oldBoot, nextBoot] }));
    deps.mintWorkerToken = (_id, boot) => { minted.push(boot); return boot === nextBoot ? "synthetic-grant" : "synthetic-wrong-boot"; };
    let hinted = false;
    workerServer.options.verifyClient = ({ req }) => {
      if (req.headers["x-zeros-worker-auth"] === "synthetic-grant") return true;
      if (!hinted) { hinted = true; relay.hintReady(workspaceId); }
      return false;
    };
    workerServer.once("connection", socket => socket.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.t === "stop") socket.send(JSON.stringify({ t: "stop-ack", id: frame.id }));
    }));
    expect(await relay.stopWorkspace(workspace(state), 1000)).toBe(true);
    expect(minted).toEqual([oldBoot, nextBoot]);
  });
    it("keeps a ready hint that lands while the route read is in flight", async () => {
      deps.retryBaseMs = 60_000; deps.retryMaxMs = 60_000;
      state = "starting";
      let release!: () => void;
      const original = vi.mocked(deps.workerRoute).getMockImplementation()!;
      vi.mocked(deps.workerRoute).mockImplementationOnce(async id => { const route = await original(id); await new Promise<void>(resolve => { release = resolve; }); return route; });
      await app();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      state = "running"; relay.hintReady(workspaceId); release();
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    });
    it("stops before configuration when a security event lands during the dial", async () => {
      let now = 1000; deps.now = () => now;
      const frames: any[] = [];
      workerServer.once("connection", socket => {
        socket.on("message", raw => frames.push(JSON.parse(String(raw))));
        authorized = false;
        notification.emit("notification", { channel: "zeros_security_event" });
      });
      const a = await app();
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(deps.config).not.toHaveBeenCalled();
      expect(frames).toEqual([]);
    });
    it("rechecks authority after a dial that outlived the window", async () => {
      let now = 1000; deps.now = () => now;
      const frames: any[] = [];
      workerServer.once("connection", socket => {
        socket.on("message", raw => frames.push(JSON.parse(String(raw))));
        authorized = false; now += 5_000;
      });
      const a = await app();
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      expect(deps.config).not.toHaveBeenCalled();
      expect(frames).toEqual([]);
    });
    it("re-reads the route on a ready hint and dials only once the route is running", async () => {
      deps.retryBaseMs = 60_000; deps.retryMaxMs = 60_000;
      state = "starting";
      await app();
      await vi.waitFor(() => expect(deps.workerRoute).toHaveBeenCalledTimes(1));
      relay.hintReady(workspaceId);
      await vi.waitFor(() => expect(deps.workerRoute).toHaveBeenCalledTimes(2));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(connectedWorkers).toHaveLength(0);
      expect(deps.workerRoute).toHaveBeenCalledTimes(2);
      state = "running"; relay.hintReady(workspaceId);
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    });
    it("still dials by polling when no ready hint arrives", async () => {
      state = "starting";
      await app();
      await vi.waitFor(() => expect(deps.workerRoute).toHaveBeenCalledTimes(1));
      state = "running";
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    });
    it("gives a ready hint no authority of its own", async () => {
      let now = 1000; deps.now = () => now;
      deps.retryBaseMs = 60_000; deps.retryMaxMs = 60_000;
      state = "starting";
      const a = await app();
      await vi.waitFor(() => expect(deps.workerRoute).toHaveBeenCalledTimes(1));
      authorized = false; now += 5_000; state = "running";
      relay.hintReady(workspaceId);
      await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
      expect(connectedWorkers).toHaveLength(0);
    });
    it("passes configuration only a proof from the room's fresh allowed read", async () => {
      let now = 1000; deps.now = () => now;
      let login = "7";
      const original = vi.mocked(deps.store.appAccessSnapshot).getMockImplementation()!;
      vi.mocked(deps.store.appAccessSnapshot).mockImplementation(async (id, sessions) => {
        const snapshot = await original(id, sessions);
        return snapshot && { ...snapshot, loginRevision: login };
      });
      const frames: any[] = [];
      workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(opened(frames)).toBe(1));
      expect(deps.config).toHaveBeenLastCalledWith(expect.anything(), "continuation", { accessEpoch, loginRevision: "7" });
      // Past the window, a login refresh reads again and passes that read's proof.
      now += 5_000; login = "8"; loginRevision = "8";
      await relay.refreshLogins();
      expect(deps.config).toHaveBeenLastCalledWith(expect.anything(), "continuation", { accessEpoch, loginRevision: "8" });
      // A read without a login revision supplies no proof.
      now += 5_000; vi.mocked(deps.store.appAccessSnapshot).mockImplementation(original); loginRevision = "9";
      await relay.refreshLogins();
      expect(deps.config).toHaveBeenLastCalledWith(expect.anything(), "continuation", undefined);
    });
    it("ignores ready hints for unknown or already ready rooms", async () => {
      const frames: any[] = [];
      workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(opened(frames)).toBe(1));
      vi.mocked(deps.workerRoute).mockClear();
      relay.hintReady(workspaceId); relay.hintReady("00000000-0000-4000-8000-000000000000");
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(deps.workerRoute).not.toHaveBeenCalled();
      expect(connectedWorkers).toHaveLength(1);
    });
  });

  it("times the first dial through readiness, including retry and configuration", async () => {
    const timing = vi.fn(); deps.timing = timing;
    let now = 1000; deps.now = () => now;
    vi.mocked(deps.workerRoute).mockResolvedValueOnce({ workspace: workspace("starting"), accessEpoch, url: null, token: null, bootId: null });
    const original = deps.config;
    deps.config = async ws => { now += 75; return original(ws); };
    await app();
    await vi.waitFor(() => expect(timing).toHaveBeenCalledTimes(1));
    expect(timing).toHaveBeenCalledWith({ workspaceId: workspaceId.slice(0, 8), phase: "relay_ready", durationMs: 75, dialMs: 0, configMs: 75, attempts: 2 });
    expect(deps.workerRoute).toHaveBeenCalledTimes(2);
  });

  it.each(["creating", "starting"] as const)("does not dial a bound boot until its %s configuration is ready", async pendingState => {
    state = pendingState;
    const read = vi.mocked(deps.workerRoute).getMockImplementation()!;
    let entered!: () => void, release!: () => void;
    const observed = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    vi.mocked(deps.workerRoute).mockImplementation(async id => {
      const route = await read(id);
      if (++reads === 2) { entered(); await held; }
      return route;
    });
    await app(); await observed;
    try {
      expect(connectedWorkers).toHaveLength(0); expect(deps.config).not.toHaveBeenCalled();
      state = "running";
    } finally { release(); }
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    expect(connectedWorkers).toHaveLength(1);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it("keeps the socket heartbeat free of permission, login and database polling", async () => {
    deps.authorizeSource = vi.fn(async () => {});
    await worker();
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setImmediate(resolve));
    vi.mocked(deps.authorizeSource).mockClear();
    vi.mocked(deps.store.appAccessSnapshot).mockClear();
    vi.mocked(deps.store.loginRevision).mockClear();
    (relay as unknown as { heartbeat(): void }).heartbeat();
    await new Promise(resolve => setImmediate(resolve));
    expect(deps.authorizeSource).not.toHaveBeenCalled();
    expect(deps.store.appAccessSnapshot).not.toHaveBeenCalled();
    expect(deps.store.loginRevision).not.toHaveBeenCalled();
  });

  it("forwards an ordinary output burst without queuing each authorized frame", async () => {
    const w = await worker(), a = sockets[0]!, replies: any[] = [];
    a.on("message", raw => replies.push(JSON.parse(String(raw))));
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    vi.mocked(deps.store.appAccessSnapshot).mockClear();
    for (let sequence = 0; sequence < 256; sequence++)
      w.send(JSON.stringify({ t: "frame", clientId: "*", frame: { sequence } }));
    await vi.waitFor(() => expect(replies).toHaveLength(256));
    expect(replies.map(frame => frame.sequence)).toEqual(Array.from({ length: 256 }, (_, index) => index));
    expect(w.readyState).toBe(WebSocket.OPEN);
    expect(deps.store.appAccessSnapshot).not.toHaveBeenCalled();
  });

  it("summarizes app frames, authority waits and attached clients per workspace minute", async () => {
    const timing = vi.fn(); deps.timing = timing;
    const w = await worker(), second = await app();
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    const received: unknown[] = [];
    w.on("message", data => received.push(JSON.parse(String(data))));
    const first = sockets[0]!;
    first.send(JSON.stringify({ type: "HEARTBEAT" }));
    for (let i = 0; i < 3; i++) first.send(JSON.stringify({ id: `a${i}`, type: "WORKSPACE_REQUEST", op: "chats.list" }));
    second.send(JSON.stringify({ id: "b0", type: "WORKSPACE_REQUEST", op: "chats.list" }));
    await vi.waitFor(() => expect(received.filter(frame => (frame as { t?: string }).t === "frame")).toHaveLength(4));
    timing.mockClear();
    relay.close();
    const windows = timing.mock.calls.map(([record]) => record).filter(record => record.phase === "relay_window");
    expect(windows).toEqual([expect.objectContaining({ workspaceId: workspaceId.slice(0, 8), phase: "relay_window",
      counters: expect.objectContaining({ attaches: 2, clientsMax: 2, frames: 4, frameCount: 4, queueWaitCount: 4 }) })]);
    expect(JSON.stringify(windows)).not.toMatch(/chats\.list|a0|b0/);
  });

  it("counts app frames, and the authority reads they start, by read, write, chat and terminal class", async () => {
    let now = Date.now();
    deps.now = () => now;
    const timing = vi.fn(); deps.timing = timing;
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", data => frames.push(JSON.parse(String(data)))));
    const client = await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "open")).toBe(true));
    const reads = vi.mocked(deps.store.appAccessSnapshot).mock.calls.length;
    for (const [type, op, lapse] of [
      ["WORKSPACE_REQUEST", "git.status", true], ["WORKSPACE_REQUEST", "git.status", false],
      ["WORKSPACE_REQUEST", "file.write", true], ["AGENT_INTERRUPT", undefined, true], ["PTY_RESIZE", undefined, true],
      ["PTY_RESIZE", undefined, false],
    ] as const) {
      // Past the 5 s authority window, inside one timing minute.
      if (lapse) now += 10_000;
      const id = `${type}-${now}-${frames.length}`;
      client.send(JSON.stringify({ type, op, params: {}, id, source: "browser", timestamp: now, sessionId: "chat", cols: 80, rows: 24 }));
      await vi.waitFor(() => expect(frames.at(-1)?.frame?.id).toBe(id));
    }
    timing.mockClear();
    relay.close();
    const window = timing.mock.calls.map(([record]) => record).find(record => record.phase === "relay_window");
    expect(window.counters).toMatchObject({ appRead: 2, appWrite: 1, appChat: 1, appTerminal: 2,
      authorityRead: 1, authorityWrite: 1, authorityChat: 1, authorityTerminal: 1 });
    expect(vi.mocked(deps.store.appAccessSnapshot).mock.calls.length - reads).toBe(4);
    expect(JSON.stringify(window)).not.toMatch(/git\.status|file\.write|chat"/);
  });

  it("counts a person's and the terminal's own writes apart, in UTF-8 bytes, and only delivered ones as forwarded", async () => {
    const timing = vi.fn(); deps.timing = timing;
    const w = await worker();
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    const received: unknown[] = [];
    w.on("message", data => received.push(JSON.parse(String(data))));
    const app = sockets[0]!;
    for (const [data, inputSource] of [["l", "user"], ["語", "user"], ["\u001b[?1;2c", "auto"]])
      app.send(JSON.stringify({ type: "PTY_WRITE", sessionId: "terminal", data, inputSource, source: "browser", timestamp: 1 }));
    await vi.waitFor(() => expect(received.filter(frame => (frame as { frame?: { type?: string } }).frame?.type === "PTY_WRITE").length).toBeGreaterThan(0));
    timing.mockClear();
    relay.close();
    const window = timing.mock.calls.map(([record]) => record).find(record => record.phase === "relay_window");
    expect(window.counters).toMatchObject({ terminalUserWrites: 2, terminalUserBytes: 4, terminalAutoWrites: 1, terminalAutoBytes: 7,
      terminalLegacyForwarded: expect.any(Number), terminalLegacyAdmitCount: expect.any(Number) });
    expect(window.counters.terminalLegacyForwarded).toBeLessThanOrEqual(3);
    expect(window.counters.terminalQueued).toBeUndefined();
    expect(JSON.stringify(window)).not.toMatch(/terminal"|語/);
  });

  it("passes a terminal clear on by itself, in turn with what is typed before and after it", async () => {
    const w = await worker();
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    const received: Array<{ data: string; clear?: true }> = [];
    w.on("message", data => { const { frame } = JSON.parse(String(data)); if (frame?.type === "PTY_WRITE") received.push(frame); });
    for (const fields of [{ data: "l", inputSource: "user" }, { data: "s\r", inputSource: "user" }, { data: "", clear: true }, { data: "p", inputSource: "user" }, { data: "wd", inputSource: "user" }])
      sockets[0]!.send(JSON.stringify({ type: "PTY_WRITE", sessionId: "terminal", ...fields, source: "browser", timestamp: 1 }));
    await vi.waitFor(() => expect(received.map(frame => frame.data).join("")).toBe("ls\rpwd"));
    const at = received.findIndex(frame => frame.clear);
    expect(received.filter(frame => frame.clear)).toEqual([expect.objectContaining({ data: "", clear: true })]);
    expect(received.slice(0, at).map(frame => frame.data).join("")).toBe("ls\r");
  });

  it("counts a write the worker socket's buffer guard drops as dropped, not forwarded", async () => {
    const timing = vi.fn(); deps.timing = timing;
    const w = await worker();
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    const carrier = [...(relay as unknown as { rooms: Map<string, { worker: { bufferedAmount: number } | null }> }).rooms.values()][0]!.worker!;
    Object.defineProperty(carrier, "bufferedAmount", { get: () => 4 * 1024 * 1024 + 1 });
    sockets[0]!.send(JSON.stringify({ type: "PTY_WRITE", sessionId: "terminal", data: "x", inputSource: "user", source: "browser", timestamp: 1 }));
    await vi.waitFor(() => expect(w.readyState).not.toBe(WebSocket.OPEN));
    timing.mockClear();
    relay.close();
    const window = timing.mock.calls.map(([record]) => record).find(record => record.phase === "relay_window");
    expect(window.counters).toMatchObject({ terminalUserWrites: 1, terminalDropped: 1 });
    expect(window.counters.terminalLegacyForwarded).toBeUndefined();
  });

  it("counts a terminal write a full queue rejects as rejected", async () => {
    const timing = vi.fn(); deps.timing = timing;
    state = "starting";
    const a = await app();
    // Different terminals, so nothing coalesces: the 65th write finds the queue full.
    for (let index = 0; index <= 64; index++)
      a.send(JSON.stringify({ type: "PTY_WRITE", sessionId: `terminal-${index}`, data: "x", inputSource: "user", source: "browser", timestamp: 1 }));
    await vi.waitFor(() => expect(a.readyState).not.toBe(WebSocket.OPEN));
    relay.close();
    const window = timing.mock.calls.map(([record]) => record).find(record => record.phase === "relay_window");
    expect(window.counters).toMatchObject({ terminalUserWrites: 65, terminalRejected: 1 });
    expect((window.counters.terminalQueued ?? 0) + window.counters.terminalRejected).toBeLessThanOrEqual(65);
  });

  it("ignores app transport heartbeats without permission or database reads", async () => {
    const w = await worker(), a = sockets[0]!;
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setImmediate(resolve));
    vi.mocked(deps.store.appAccessSnapshot).mockClear();
    vi.mocked(deps.store.loginRevision).mockClear();
    const sent: unknown[] = [];
    w.on("message", data => sent.push(JSON.parse(String(data))));
    for (let i = 0; i < 20; i++) a.send(JSON.stringify({ type: "HEARTBEAT" }));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(deps.store.appAccessSnapshot).not.toHaveBeenCalled();
    expect(deps.store.loginRevision).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  describe("membership access independent of GitHub", () => {
    it.each([403, 404, 429, 503])("keeps local frames and new connections available while GitHub would return %s", async status => {
      let now = 1000; deps.now = () => now;
      deps.authorizeSource = vi.fn(async () => { throw new HttpError(status as 403 | 404 | 429 | 503, "github_unavailable", "fixture"); });
      deps.continueSource = vi.fn(async () => { throw new HttpError(503, "github_verification_busy", "fixture"); });
      const w = await worker(), a = sockets[0]!, frames: any[] = [];
      w.on("message", raw => { const value = JSON.parse(String(raw)); if (value.t === "frame") frames.push(value.frame); });
      await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
      for (const age of [5_000, 600_000, 3_600_001]) {
        now += age; a.send(JSON.stringify({ type: "PING", id: String(age) }));
        await vi.waitFor(() => expect(frames.map(frame => frame.id)).toContain(String(age)));
      }
      ticketSession = "session-b";
      const b = await app();
      b.send(JSON.stringify({ type: "PING", id: "new" }));
      await vi.waitFor(() => expect(frames.map(frame => frame.id)).toContain("new"));
      expect(a.readyState).toBe(WebSocket.OPEN); expect(b.readyState).toBe(WebSocket.OPEN);
      expect(deps.authorizeSource).not.toHaveBeenCalled(); expect(deps.continueSource).not.toHaveBeenCalled();
    });

    it("still cuts off a lost workspace snapshot within the existing five-second read window", async () => {
      let now = 1000; deps.now = () => now;
      const w = await worker(), a = sockets[0]!, frames: any[] = [];
      w.on("message", raw => { const value = JSON.parse(String(raw)); if (value.t === "frame") frames.push(value.frame); });
      await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
      const closed = new Promise<number>(resolve => a.once("close", resolve));
      authorized = false; now += 5_000;
      a.send(JSON.stringify({ type: "PING", id: "removed" }));
      expect(await closed).toBe(1013);
      expect(frames).toEqual([]);
    });

    it("rechecks membership on a connection-change notification without calling GitHub", async () => {
      deps.continueSource = vi.fn(async () => { throw new HttpError(403, "github_cloud_access_denied", "fixture"); });
      const w = await worker(), a = sockets[0]!;
      await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
      vi.mocked(deps.store.appAccessSnapshot).mockClear();
      relay.revalidateSources({});
      await vi.waitFor(() => expect(deps.store.appAccessSnapshot).toHaveBeenCalled());
      const reply = nextMessage(a);
      w.send(JSON.stringify({ t: "frame", clientId: "*", frame: { continued: true } }));
      expect(await reply).toEqual({ continued: true });
      expect(deps.continueSource).not.toHaveBeenCalled();
    });
  });

  it("keeps a pending create's room independent of GitHub and observes a later lifecycle refusal", async () => {
    let now = 1000; deps.now = () => now;
    deps.authorizeSource = vi.fn(async () => { throw new HttpError(409, "cloud_source_pending", "pending"); });
    const a = await app();
    await vi.waitFor(() => expect(deps.store.appAccessSnapshot).toHaveBeenCalled());
    expect(a.readyState).toBe(WebSocket.OPEN); expect(deps.authorizeSource).not.toHaveBeenCalled();
    const closed = new Promise<number>(resolve => a.once("close", resolve));
    authorized = false; now += 5_000;
    a.send(JSON.stringify({ type: "PING", id: "after-refusal" }));
    expect(await closed).toBe(1013);
  });

  it("checks session expiry before streaming past an otherwise current GitHub grant", async () => {
    let now = 1000;
    deps.now = () => now;
    vi.mocked(deps.store.appAccessSnapshot).mockImplementation(async (_id, sessions) => ({ accessEpoch,
      activeSessionIds: now < 2000 ? sessions : [], ...(now < 2000 ? { validUntil: 2000 } : {}) }));
    const w = await worker(), a = sockets[0]!, replies: unknown[] = [];
    a.on("message", raw => replies.push(JSON.parse(String(raw))));
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    now = 2000;
    w.send(JSON.stringify({ t: "frame", clientId: "*", frame: { private: "expired-session-canary" } }));
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(replies).toEqual([]);
  });

  it("bounds output waiting on a slow authority read without leaking queued data", async () => {
    let now = 1000;
    deps.now = () => now;
    const w = await worker(), a = sockets[0]!, replies: unknown[] = [];
    a.on("message", raw => replies.push(JSON.parse(String(raw))));
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    const original = vi.mocked(deps.store.appAccessSnapshot).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(deps.store.appAccessSnapshot).mockImplementationOnce(async (id, sessions) => {
      await new Promise<void>(resolve => { release = resolve; });
      return original(id, sessions);
    });
    now += 600_001;
    w.send(JSON.stringify({ t: "frame", clientId: "*", frame: { sequence: 0 } }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const closed = vi.fn(); w.on("close", closed);
    for (let i = 0; i < 5; i++) w.send(JSON.stringify({ t: "frame", clientId: "*", frame: { content: "x".repeat(1024 * 1024) } }));
    await vi.waitFor(() => expect(w.readyState).toBe(WebSocket.CLOSED));
    expect(closed).toHaveBeenCalledWith(1013, expect.anything());
    expect(replies).toEqual([]);
    release();
  });

  it.each([false, true])("delivers optional MCP config only after WebSocket upgrade support=%s", async supported => {
    if (supported) workerServer.on("headers", headers => { headers.push("X-Zeros-Worker-Features: mcp-v1"); });
    const mcpServers = [{ id: workspaceId, name: "fixture", transport: "http" as const, url: "https://mcp.example.test" }];
    const original = deps.config;
    deps.config = async ws => ({ ...await original(ws), mcpServers });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
    if (supported) expect(frames.find(frame => frame.t === "config").mcpServers).toEqual(mcpServers);
    else expect(frames.find(frame => frame.t === "config")).not.toHaveProperty("mcpServers");
  });

  it.each(["mcp-v1", "mcp-v1,mcp-tool-permissions-v1"])("delivers tool rules only to a worker that enforces them (%s, B16)", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const ask = { id: workspaceId, name: "ask", transport: "http" as const, url: "https://mcp.example.test", disabled_tools: ["write"], tool_permissions: { v: 1 as const, tools: { write: "ask" as const } } };
    const process = { id: "6f1c2a4e-3b5d-4c7e-9a1b-2d3e4f5a6b7c", name: "process", transport: "stdio" as const, command: "server", tool_permissions: { v: 1 as const, tools: { drop: "off" as const } } };
    const original = deps.config;
    deps.config = async ws => ({ ...await original(ws), mcpServers: [ask, process] });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
    const { tool_permissions: _permissions, ...legacy } = ask;
    expect(frames.find(frame => frame.t === "config").mcpServers).toEqual(features.includes("mcp-tool-permissions-v1") ? [ask, process] : [legacy]);
  });

  it.each(["mcp-v1,mcp-tool-permissions-v1", "mcp-v1,mcp-tool-permissions-v1,mcp-member-tool-rules-v1"])("delivers a member's own tool rules only to a worker that applies them (%s, U9)", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const linear = { id: workspaceId, name: "linear", transport: "http" as const, url: "https://mcp.example.test",
      tool_permissions: { v: 1 as const }, member_tool_permissions: { v: 1 as const, tools: { write: "ask" as const } } };
    const original = deps.config;
    deps.config = async ws => ({ ...await original(ws), mcpServers: [linear] });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
    const { member_tool_permissions: _member, ...admin } = linear;
    expect(frames.find(frame => frame.t === "config").mcpServers).toEqual(features.includes("mcp-member-tool-rules-v1") ? [linear]
      : [{ ...admin, disabled_tools: ["write"], tool_permissions: { v: 1, tools: { write: "ask" } } }]);
  });

  it.each(["mcp-v1,mcp-tool-permissions-v1,mcp-member-tool-rules-v1", "mcp-v1,mcp-tool-permissions-v1,mcp-member-tool-rules-v1,mcp-tool-account-v1"])("names each server's account only to a worker that reads it (%s)", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const linear = { id: workspaceId, name: "linear", transport: "http" as const, url: "https://mcp.example.test", auth: "oauth" as const,
      tool_permissions: { v: 1 as const, tools: { write: "ask" as const } }, account: "ada@acme.example" };
    const original = deps.config;
    deps.config = async ws => ({ ...await original(ws), mcpServers: [linear] });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
    const { account: _account, ...unnamed } = linear;
    expect(frames.find(frame => frame.t === "config").mcpServers).toEqual([features.includes("mcp-tool-account-v1") ? linear : unnamed]);
  });

  it.each(["mcp-v1", "mcp-v1,mcp-keep-running-v1"])("delivers the servers a running turn may keep only to a worker that supports it (%s, D87)", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const mcpServers = [{ id: workspaceId, name: "fixture", transport: "http" as const, url: "https://mcp.example.test" }], mcpKeepRunning = ["6f1c2a4e-3b5d-4c7e-9a1b-2d3e4f5a6b7c"];
    const original = deps.config;
    deps.config = async ws => ({ ...await original(ws), mcpServers, mcpKeepRunning });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
    const config = frames.find(frame => frame.t === "config");
    expect(config.mcpServers).toEqual(mcpServers);
    if (features.includes("mcp-keep-running-v1")) expect(config.mcpKeepRunning).toEqual(mcpKeepRunning);
    else expect(config).not.toHaveProperty("mcpKeepRunning");
  });

  it.each(["mcp-v1", "mcp-v1,mcp-off-here-v1"])("names servers off for this repository only to a worker that supports it (%s, U6)", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const mcpServers = [{ id: workspaceId, name: "fixture", transport: "http" as const, url: "https://mcp.example.test" }], mcpOffHere = ["Notion"];
    const original = deps.config;
    deps.config = async ws => ({ ...await original(ws), mcpServers, mcpOffHere });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
    const config = frames.find(frame => frame.t === "config");
    if (features.includes("mcp-off-here-v1")) expect(config.mcpOffHere).toEqual(mcpOffHere);
    else expect(config).not.toHaveProperty("mcpOffHere");
  });

  it.each([false, true])("negotiates Creator availability on active config and replaces it after a refresh (supported=%s)", async supported => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: acting-user-v1${supported ? ",creator-agent-logins-v1" : ""}`); });
    const original = deps.config;
    let available: { claude?: true } = { claude: true };
    deps.config = async ws => ({ ...await original(ws), actingUser: 1, agentLogins: available });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    const first = frames.find(frame => frame.t === "config");
    expect(first.agents).toEqual({});
    if (supported) expect(first.agentLogins).toEqual({ claude: true });
    else expect(first).not.toHaveProperty("agentLogins");
    available = {}; loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    const next = frames.filter(frame => frame.t === "config").at(-1);
    expect(next.loginRevision).toBe("1"); expect(next.agents).toEqual({});
    if (supported) expect(next.agentLogins).toEqual({});
    else expect(next).not.toHaveProperty("agentLogins");
  });

  it.each(["", "creator-agent-models-v10", "creator-agent-models-v1"])("negotiates Creator models on the live worker socket and replaces them on refresh: %s", async feature => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: acting-user-v1,creator-agent-logins-v1,${feature}`); });
    const original = deps.config;
    let models: { claude?: string[]; cursor?: string[] } = { claude: ["claude-haiku-4-5"] };
    deps.config = async ws => ({ ...await original(ws), actingUser: 1, agentModels: models });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    const first = frames.find(frame => frame.t === "config");
    if (feature === "creator-agent-models-v1") expect(first.agentModels).toEqual(models);
    else expect(first).not.toHaveProperty("agentModels");
    models = { cursor: ["default"] }; loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    const next = frames.filter(frame => frame.t === "config").at(-1);
    expect(next.loginRevision).toBe("1");
    if (feature === "creator-agent-models-v1") expect(next.agentModels).toEqual(models);
    else expect(next).not.toHaveProperty("agentModels");
  });

  it.each(["", "workspace-api-v10", "workspace-api-v1"])("negotiates API configuration for the connected workspace only: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const api = { url: "https://api.example.test/api/v0", token: newCloudV2Token("api").token };
    deps.apiConfiguration = vi.fn(async () => api);
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) {
      if (features === "workspace-api-v1") expect(frame.api?.token === api.token).toBe(true);
      else expect(frame).not.toHaveProperty("api");
    }
    if (features === "workspace-api-v1") expect(deps.apiConfiguration).toHaveBeenCalledWith(workspaceId);
    else expect(deps.apiConfiguration).not.toHaveBeenCalled();
  });

  it.each(["","local-commands-v10","local-commands-v1","local-commands-reason-v1","local-commands-v1,local-commands-reason-v10",
    "local-commands-v1,local-commands-reason-v1"])("negotiates local commands and removes the tool on a setting refresh: %s",async features => {
    workerServer.on("headers",headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config;
    deps.config = async workspace => ({ ...await original(workspace),promptOutbox: 1,localCommands: 1,localCommandReason: 1 });
    let enabled = true;
    deps.localCommandsEnabled = vi.fn(async () => enabled);
    const frames: any[] = [];
    workerServer.on("connection",ws => ws.on("message",raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    const local = features.split(",").includes("local-commands-v1"), reason = features.split(",").includes("local-commands-reason-v1");
    expect(frames.find(frame => frame.t === "config").localCommands).toBe(local ? 1 : undefined);
    expect(frames.find(frame => frame.t === "config").localCommandReason).toBe(local && reason ? 1 : undefined);
    enabled = false; loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    expect(frames.filter(frame => frame.t === "config").at(-1)).not.toHaveProperty("localCommands");
    expect(frames.filter(frame => frame.t === "config").at(-1)).not.toHaveProperty("localCommandReason");
    if (local) expect(deps.localCommandsEnabled).toHaveBeenCalledWith(workspaceId);
    else expect(deps.localCommandsEnabled).not.toHaveBeenCalled();
  });

  it.each([["", false, undefined], ["agent-handovers-v10", false, undefined], ["agent-handovers-v1", false, 1], ["agent-handovers-v1", true, undefined]] as const)(
    "offers the owner's computers on initial and refreshed relay config: %s, turns with a person each %s", async (features, acting, expected) => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features},acting-user-v1`); });
    const original = deps.config;
    deps.config = async workspace => ({ ...await original(workspace), ...(acting ? { actingUser: 1 as const } : {}) });
    let has = true;
    deps.handoversOffered = vi.fn(async () => has);
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    expect(frames.find(frame => frame.t === "config").agentHandovers).toBe(expected);
    has = false; loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    expect(frames.filter(frame => frame.t === "config").at(-1)).not.toHaveProperty("agentHandovers");
    if (expected) expect(deps.handoversOffered).toHaveBeenCalledWith(workspaceId);
    else expect(deps.handoversOffered).not.toHaveBeenCalled();
  });

  it.each(["", "boot-timings-v10", "boot-timings-v1"])("negotiates boot timing marks on initial and refreshed relay config: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config;
    deps.config = async workspace => ({ ...await original(workspace), bootTimings: 1 });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config"))
      expect(frame.bootTimings).toBe(features === "boot-timings-v1" ? 1 : undefined);
  });

  it.each([
    { feature: "", acting: false, expected: undefined },
    { feature: "workspace-environment-reload-v10", acting: false, expected: undefined },
    { feature: "workspace-environment-reload-v1", acting: false, expected: 1 },
    { feature: "workspace-environment-reload-v1", acting: true, expected: undefined },
  ])("gates environment reload on initial and refreshed relay config: $feature, acting=$acting", async ({ feature, acting, expected }) => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: acting-user-v1,${feature}`); });
    const original = deps.config;
    deps.config = async workspace => ({ ...await original(workspace), environmentReload: 1, ...(acting ? { actingUser: 1 } : {}) });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) expect(frame.environmentReload).toBe(expected);
  });

  it.each([
    { feature: "", served: true, acting: false, expected: undefined },
    { feature: "direct-github-v10", served: true, acting: false, expected: undefined },
    { feature: "direct-github-v1", served: false, acting: false, expected: undefined },
    { feature: "direct-github-v1", served: true, acting: false, expected: 1 },
    { feature: "direct-github-v1", served: true, acting: true, expected: undefined },
  ])("offers direct GitHub reads on initial and refreshed relay config: $feature, served=$served, acting=$acting", async ({ feature, served, acting, expected }) => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: acting-user-v1,${feature}`); });
    deps.directGithub = served;
    const original = deps.config;
    deps.config = async workspace => ({ ...await original(workspace), ...(acting ? { actingUser: 1 } : {}) });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) expect(frame.directGithub).toBe(expected);
  });

  it.each([
    { feature: "", served: true },
    { feature: "drive-v10", served: true },
    { feature: "drive-v1", served: false },
    { feature: "drive-v1", served: true },
  ])("names a project's Drive on initial and refreshed relay config only with a key: $feature, served=$served", async ({ feature, served }) => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${feature}`); });
    deps.driveEnabled = served;
    const projectId = "22222222-2222-4222-8222-222222222222", get = deps.store.get;
    deps.store.get = async id => ({ ...(await get(id))!, projectId });
    const route = deps.workerRoute;
    deps.workerRoute = async (...input) => { const found = await route(...input); return found && { ...found, workspace: { ...found.workspace, projectId } }; };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config"))
      expect(frame.drive).toEqual(served && feature === "drive-v1" ? { project: projectId, private: false } : undefined);
  });

  it.each(["","notify-user-v10","notify-user-v1"])("negotiates NotifyUser with durable outbox on initial and refreshed config: %s",async features => {
    workerServer.on("headers",headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config;
    let outbox = true;
    deps.config = async workspace => ({ ...await original(workspace), ...(outbox ? { promptOutbox: 1 as const } : {}), notifyUser: 1 });
    const frames: any[] = [];
    workerServer.on("connection",ws => ws.on("message",raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    expect(frames.find(frame => frame.t === "config").notifyUser).toBe(features === "notify-user-v1" ? 1 : undefined);
    outbox = false; loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    expect(frames.filter(frame => frame.t === "config").at(-1)).not.toHaveProperty("notifyUser");
  });

  it.each(["", "history-digest-v1", "history-replace-v1", "history-replace-v1,history-digest-v10", "history-replace-v1,history-digest-v1"]
    .flatMap(features => [false, true].map(configured => ({ features, configured }))))(
    "negotiates history digests on initial and refreshed relay configuration: $features, configured=$configured", async ({ features, configured }) => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
      const original = deps.config;
      deps.config = async workspace => ({ ...await original(workspace), ...(configured ? { historyDigest: 1 as const } : {}) });
      const frames: any[] = [];
      workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      loginRevision = "1"; await relay.refreshLogins();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      for (const frame of frames.filter(frame => frame.t === "config")) {
        expect(frame.historyDigest).toBe(features === "history-replace-v1,history-digest-v1" ? 1 : undefined);
      }
    });

  it.each([{ features: "", served: true }, { features: "history-batch-v1", served: false }, { features: "history-batch-v1", served: true }])(
    "offers history batches on initial and refreshed relay configuration: $features, served=$served", async ({ features, served }) => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
      deps.historyBatch = served;
      const frames: any[] = [];
      workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      loginRevision = "1"; await relay.refreshLogins();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      // The relay's configuration must agree with HTTP's, or each dial would switch the worker's batching off.
      for (const frame of frames.filter(frame => frame.t === "config"))
        expect(frame.historyBatch).toBe(features === "history-batch-v1" && served ? 1 : undefined);
    });

  it.each([{ features: "", enabled: true }, { features: "history-cadence-v1", enabled: false }, { features: "history-batch-v1,history-cadence-v1", enabled: true }])(
    "offers the turn history cadence on initial and refreshed relay configuration, like HTTP: $features, enabled=$enabled", async ({ features, enabled }) => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
      deps.historyBatch = true; deps.historyCadence = enabled;
      const frames: any[] = [];
      workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      loginRevision = "1"; await relay.refreshLogins();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      // Each dial's configuration replaces the cadence, so it must agree with HTTP's.
      for (const frame of frames.filter(frame => frame.t === "config"))
        expect(frame.historyCadence).toBe(features.includes("history-cadence-v1") && enabled ? "turn-30s" : undefined);
    });

  it.each([{ features: "history-gzip-v1", enabled: true }, { features: "history-batch-v1,history-gzip-v1", enabled: false }, { features: "history-batch-v1,history-gzip-v1", enabled: true }])(
    "offers gzip history batches on initial and refreshed relay configuration, like HTTP: $features, enabled=$enabled", async ({ features, enabled }) => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
      deps.historyBatch = true; deps.historyGzip = enabled;
      const frames: any[] = [];
      workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      loginRevision = "1"; await relay.refreshLogins();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      // Each dial's configuration sets or clears the worker's gzip, so it must agree with HTTP's.
      for (const frame of frames.filter(frame => frame.t === "config"))
        expect(frame.historyGzip).toBe(features === "history-batch-v1,history-gzip-v1" && enabled ? 1 : undefined);
    });

  it.each([{ features: "history-batch-v1", served: true, expected: undefined }, { features: "history-batch-v1,turn-events-v1", served: false, expected: undefined },
    { features: "turn-events-v1", served: true, expected: undefined }, { features: "history-batch-v1,turn-events-v1", served: true, expected: 1 }])(
    "offers turn events beside history batches, like HTTP: $features, served=$served", async ({ features, served, expected }) => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
      deps.historyBatch = true; deps.turnEvents = served;
      const frames: any[] = [];
      workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      loginRevision = "1"; await relay.refreshLogins();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      for (const frame of frames.filter(frame => frame.t === "config")) expect(frame.turnEvents).toBe(expected);
    });

  it.each([false, true])("gates managed identity on WebSocket upgrade support=%s for initial and refreshed config", async supported => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: mcp-v1${supported ? ",git-identity-v1" : ""}`); });
    const original = deps.config, gitIdentity = { name: "Fixture Contributor", email: "123+contributor@users.noreply.github.com" };
    deps.config = async ws => ({ ...await original(ws), gitIdentity });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1";
    await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) {
      if (supported) expect(frame.gitIdentity).toEqual(gitIdentity);
      else expect(frame).not.toHaveProperty("gitIdentity");
    }
  });

  it.each([false, true])("gates user-token recovery on WebSocket upgrade support=%s", async supported => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: mcp-v1${supported ? ",github-user-token-v1" : ""}`); });
    const original = deps.config;
    deps.config = async ws => ({ ...await original(ws), githubUserTokens: 1 });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) {
      if (supported) expect(frame.githubUserTokens).toBe(1);
      else expect(frame).not.toHaveProperty("githubUserTokens");
    }
  });

  it.each(["git-identity-v1", "git-identity-v1,creator-commit-identity-v10", "creator-commit-identity-v1"])("negotiates Creator identity on both socket config deliveries: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: acting-user-v1,${features}`); });
    const original = deps.config, creator = { name: "Creator", email: "123+creator@users.noreply.github.com" };
    let assigned = true;
    deps.config = async ws => ({ ...await original(ws), actingUser: 1,
      gitIdentitySource: assigned ? "creator" as const : "actor" as const, gitIdentity: assigned ? creator : null });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    const first = frames.find(frame => frame.t === "config");
    if (features === "creator-commit-identity-v1") expect(first).toMatchObject({ gitIdentity: creator, gitIdentitySource: "creator" });
    else { expect(first.gitIdentity).toBeNull(); expect(first).not.toHaveProperty("gitIdentitySource"); }
    assigned = false; loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    const next = frames.filter(frame => frame.t === "config").at(-1);
    expect(next.gitIdentity).toBeNull();
    if (features === "creator-commit-identity-v1") expect(next.gitIdentitySource).toBe("actor");
    else expect(next).not.toHaveProperty("gitIdentitySource");
  });

  it.each(["", "code-review-v10", "code-review-v1"])("gates trusted review identity on initial and refreshed WebSocket config: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: mcp-v1,${features}`); });
    const original = deps.config, codeReview = { userId: workspaceId, userName: "Fixture reviewer" };
    deps.config = async ws => ({ ...await original(ws), codeReview });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) {
      if (features === "code-review-v1") expect(frame.codeReview).toEqual(codeReview);
      else expect(frame).not.toHaveProperty("codeReview");
    }
  });

  it.each(["", "workspace-setup-v1", "repository-setup-v10", "repository-setup-v1"])("requires exact repository setup support on the WebSocket: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config;
    let selected = false;
    deps.config = async ws => { const value = await original(ws); return { ...value, workspace: { ...value.workspace,
      ...(selected ? { setupScript: "fixture-setup/install.sh", setup: "echo inline" } : {}) } }; };
    const frames: any[] = [], closed: WebSocket[] = [];
    workerServer.on("connection", ws => {
      ws.on("message", raw => frames.push(JSON.parse(String(raw))));
      ws.once("close", () => closed.push(ws));
    });
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    selected = true; loginRevision = "1"; await relay.refreshLogins();
    if (features === "repository-setup-v1") {
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      expect(frames.filter(frame => frame.t === "config")[1].workspace.setupScript).toBe("fixture-setup/install.sh");
    } else {
      await vi.waitFor(() => expect(closed).toContain(connectedWorkers[0]));
      expect(frames.filter(frame => frame.t === "config")).toHaveLength(1);
    }
  });

  it.each(["workspace-setup-v1", "repository-setup-v1"])("refuses or delivers selected setup on the initial WebSocket configuration: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config;
    deps.config = async ws => { const value = await original(ws); return { ...value, workspace: { ...value.workspace, setupScript: "fixture-setup/install.sh" } }; };
    const frames: any[] = [], closed: WebSocket[] = [];
    workerServer.on("connection", ws => {
      ws.on("message", raw => frames.push(JSON.parse(String(raw))));
      ws.once("close", () => closed.push(ws));
    });
    await app();
    if (features === "repository-setup-v1") {
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      expect(frames.find(frame => frame.t === "config").workspace.setupScript).toBe("fixture-setup/install.sh");
    } else {
      await vi.waitFor(() => expect(closed.length).toBeGreaterThan(0));
      expect(frames.filter(frame => frame.t === "config")).toHaveLength(0);
    }
  });

  it.each([false, true])("gates setup on WebSocket upgrade support=%s for initial and refreshed config", async supported => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: mcp-v1${supported ? ",workspace-setup-v1" : ""}`); });
    const original = deps.config;
    deps.config = async ws => { const value = await original(ws); return { ...value, workspace: { ...value.workspace, setup: "pnpm install" } }; };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1";
    await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) {
      if (supported) expect(frame.workspace.setup).toBe("pnpm install");
      else expect(frame.workspace).not.toHaveProperty("setup");
    }
  });

  it.each(["", "workspace-setup-v1", "checkout-v20", "checkout-v2", "checkout-v2, workspace-setup-v1"])(
    "independently gates baseCommit on WebSocket initial and refreshed config: %s", async features => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
      const original = deps.config, baseCommit = "a".repeat(40);
      deps.config = async ws => { const value = await original(ws); return { ...value, workspace: { ...value.workspace, baseCommit, setup: "pnpm install" } }; };
      const frames: any[] = [];
      workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      loginRevision = "1"; await relay.refreshLogins();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      for (const frame of frames.filter(frame => frame.t === "config")) {
        if (features.split(",").some(value => value.trim() === "checkout-v2")) expect(frame.workspace.baseCommit).toBe(baseCommit);
        else expect(frame.workspace).not.toHaveProperty("baseCommit");
        if (features.includes("workspace-setup-v1")) expect(frame.workspace.setup).toBe("pnpm install");
        else expect(frame.workspace).not.toHaveProperty("setup");
      }
    });

  it.each(["", "checkout-v2", "checkout-source-v10", "checkout-v2, checkout-source-v1"])(
    "continues an existing source branch only on a worker that advertises it: %s", async features => {
      workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
      const original = deps.config;
      deps.config = async ws => { const value = await original(ws); return { ...value, workspace: { ...value.workspace, branch: "feature/topic", baseBranch: "main", sourceExisting: true } }; };
      const frames: any[] = [];
      workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
      await app();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
      loginRevision = "1"; await relay.refreshLogins();
      await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
      for (const frame of frames.filter(frame => frame.t === "config")) {
        if (features.split(",").some(value => value.trim() === "checkout-source-v1"))
          expect(frame.workspace).toMatchObject({ branch: "feature/topic", baseBranch: "main", sourceExisting: true });
        else {
          expect(frame.workspace).not.toHaveProperty("sourceExisting");
          expect(frame.workspace).toMatchObject({ branch: "feature/topic", baseBranch: "feature/topic" });
        }
      }
    });
  it.each([false, true])("keeps a build's setup and its commit from a released worker over WebSocket (knows them=%s)", async knows => {
    const folder = new URL("../client-contracts/released/", import.meta.url), name = readdirSync(folder).find(file => file.startsWith("worker-"))!;
    const { headers, entries } = JSON.parse(readFileSync(new URL(name, folder), "utf8")) as { headers: Record<string, string>; entries: { id: string; response: never }[] };
    const own = z.fromJSONSchema(entries.find(entry => entry.id === "worker.hello")!.response);
    workerServer.on("headers", lines => { lines.push(`X-Zeros-Worker-Features: ${headers["X-Zeros-Worker-Features"]}${knows ? ",setup-newer-code-v1" : ""}`); });
    const original = deps.config, newer = { setup: "make", setupScript: "bin/setup.sh", builtCommit: "b".repeat(40) };
    deps.config = async ws => { const value = await original(ws), { repository, checkoutPath, branch, baseBranch } = value.workspace;
      return { ...value, workspace: { ...value.workspace, ...newer, root: "/home/user/app",
        repositories: ["one", "two"].map(name => ({ repository, checkoutPath: `${checkoutPath}-${name}`, branch, baseBranch, ...newer })) } }; };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    const config = frames.find(frame => frame.t === "config");
    expect(own.safeParse({ config }).success).toBe(!knows);
    for (const entry of [config.workspace, ...config.workspace.repositories])
      if (knows) expect(entry).toMatchObject(newer); else for (const field of Object.keys(newer)) expect(entry).not.toHaveProperty(field);
  });
  it.each([false, true])("keeps the names of renamed repositories from a released worker over WebSocket (knows them=%s)", async knows => {
    const folder = new URL("../client-contracts/released/", import.meta.url), name = readdirSync(folder).find(file => file.startsWith("worker-"))!;
    const { headers, entries } = JSON.parse(readFileSync(new URL(name, folder), "utf8")) as { headers: Record<string, string>; entries: { id: string; response: never }[] };
    workerServer.on("headers", lines => { lines.push(`X-Zeros-Worker-Features: ${headers["X-Zeros-Worker-Features"]}${knows ? ",repository-names-v1" : ""}`); });
    const original = deps.config, repositoryNames = [{ repositoryId: "43", names: ["withso/site", "withso/web"] }];
    deps.config = async ws => { const value = await original(ws); return { ...value, workspace: { ...value.workspace, repositoryNames } }; };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    const config = frames.find(frame => frame.t === "config");
    if (knows) expect(config.workspace.repositoryNames).toEqual(repositoryNames);
    else {
      expect(config.workspace).not.toHaveProperty("repositoryNames");
      expect(z.fromJSONSchema(entries.find(entry => entry.id === "worker.hello")!.response).safeParse({ config }).error).toBeUndefined();
    }
  });
  it.each([false, true])("negotiates repository behavior separately from Dev fixture Git over WebSocket (behavior=%s)", async supportsBehavior => {
    workerServer.on("headers", headers => {
      headers.push("X-Zeros-Worker-Features: dev-fixture-git-v1" + (supportsBehavior ? ",repository-behavior-v1" : ""));
    });
    const original = deps.config;
    const devFixture = { url: "https://dev-api.zeros.build/p/zd-ghfix001/abc123abc123/v1/github/fixture/git",
      capability: "a".repeat(64) };
    const behavior = { archive_on_merge: true };
    deps.config = async workspace => {
      const config = await original(workspace);
      return { ...config, workspace: { ...config.workspace, devFixture, behavior } };
    };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    const configs = () => frames.filter(frame => frame.t === "config");
    await app();
    await vi.waitFor(() => expect(configs()).toHaveLength(1));
    loginRevision = "1";
    await relay.refreshLogins();
    await vi.waitFor(() => expect(configs()).toHaveLength(2));
    for (const frame of configs()) {
      expect(frame.workspace.devFixture).toEqual(devFixture);
      if (supportsBehavior) expect(frame.workspace.behavior).toEqual(behavior);
      else expect(frame.workspace).not.toHaveProperty("behavior");
    }
  });

  it.each([false, true])("sends the review effort only to a worker that parses it (review-effort=%s)", async supportsEffort => {
    workerServer.on("headers", headers => {
      headers.push("X-Zeros-Worker-Features: repository-behavior-v1" + (supportsEffort ? ",review-effort-v1" : ""));
    });
    const original = deps.config;
    const behavior = { review: "gpt-5.6-terra", review_effort: "high", review_fast: true };
    deps.config = async workspace => {
      const config = await original(workspace);
      return { ...config, workspace: { ...config.workspace, behavior } };
    };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    expect(frames.find(frame => frame.t === "config").workspace.behavior)
      .toEqual(supportsEffort ? behavior : { review: "gpt-5.6-terra" });
  });

  it.each(["repository-behavior-v1", "repository-behavior-v1,repository-run-actions-v1"])("sends repository run actions only to a worker that layers them: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config;
    const run_actions = [{ id: "dev", name: "Dev", command: "pnpm dev" }];
    deps.config = async workspace => {
      const config = await original(workspace);
      return { ...config, workspace: { ...config.workspace, behavior: { archive_on_merge: true, run_actions } } };
    };
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    expect(frames.find(frame => frame.t === "config").workspace.behavior).toEqual(features.includes("repository-run-actions-v1")
      ? { archive_on_merge: true, run_actions } : { archive_on_merge: true });
  });

  it.each(["", "agent-interactions-v10", "mcp-v1, agent-interactions-v1"])("gates interaction config on the actual worker handshake: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config;
    deps.config = async workspace => ({ ...await original(workspace), agentInteractions: 1 });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app(); await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(1));
    loginRevision = "1"; await relay.refreshLogins();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "config")).toHaveLength(2));
    for (const frame of frames.filter(frame => frame.t === "config")) {
      if (features.split(",").some(feature => feature.trim() === "agent-interactions-v1")) expect(frame.agentInteractions).toBe(1);
      else expect(frame).not.toHaveProperty("agentInteractions");
    }
  });

  it.each(["", "runtime-update-v10", "runtime-update-v1"])("negotiates runtime adoption on the actual worker socket: %s", async features => {
    workerServer.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${features}`); });
    const original = deps.config; deps.config = async workspace => ({ ...await original(workspace), runtimeUpdate: 1 });
    const frames: any[] = [];
    workerServer.on("connection", ws => ws.on("message", raw => frames.push(JSON.parse(String(raw)))));
    await app(); await vi.waitFor(() => expect(frames.some(frame => frame.t === "config")).toBe(true));
    const frame = frames.find(frame => frame.t === "config");
    expect(frame.runtimeUpdate).toBe(features === "runtime-update-v1" ? 1 : undefined);
  });

  it("backs off its runtime admission retries instead of locking the workspace every 250 ms", async () => {
    let open = false;
    const waits: number[] = [];
    let wake: (() => void) | undefined;
    deps.admissionWait = ms => new Promise<void>(resolve => { waits.push(ms); wake = resolve; });
    deps.runtimeAdmission = { admitClient: vi.fn(async () => open), renewClient: vi.fn(async () => true), releaseClient: vi.fn(async () => {}) };
    const ws = await app();
    for (const expected of [[250], [250, 500], [250, 500, 1_000], [250, 500, 1_000, 2_000], [250, 500, 1_000, 2_000, 2_000]]) {
      await vi.waitFor(() => expect(waits).toEqual(expected));
      wake!();
    }
    await vi.waitFor(() => expect(deps.runtimeAdmission!.admitClient).toHaveBeenCalledTimes(6));
    open = true; wake!();
    await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    ws.terminate();
  });

  it("bounds inbound frames while runtime admission is waiting", async () => {
    let finish!: (allowed: boolean) => void;
    deps.runtimeAdmission = { admitClient: vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; })),
      renewClient: vi.fn(async () => true), releaseClient: vi.fn(async () => {}) };
    const ws = await app(); await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const closed = new Promise<number>(resolve => ws.once("close", code => resolve(code)));
    try {
      for (let index = 0; index < 70; index++) ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: `${index}`, op: "workspace.list", params: {} }));
      await expect(closed).resolves.toBe(1013);
      expect(connectedWorkers).toHaveLength(0);
    } finally { finish(true); }
  }, 3000);

  it("settles only prompts forwarded to a lost worker and preserves prompts queued for its successor", async () => {
    const forwarded: any[][] = [];
    workerServer.on("connection", ws => { const frames: any[] = []; forwarded.push(frames); ws.on("message", raw => frames.push(JSON.parse(String(raw)))); });
    const a = await app(), replies: any[] = []; a.on("message", raw => replies.push(JSON.parse(String(raw))));
    await vi.waitFor(() => expect(forwarded[0]?.some(frame => frame.t === "open")).toBe(true));
    const previous = { type: "AGENT_PROMPT", id: "old-request", agentId: "codex", chatId: "chat", sessionId: "execution", prompt: [] };
    a.send(JSON.stringify(previous));
    await vi.waitFor(() => expect(forwarded[0].some(frame => frame.frame?.id === previous.id)).toBe(true));
    state = "starting"; connectedWorkers[0].terminate();
    await vi.waitFor(() => expect(replies.some(frame => frame.requestId === previous.id && frame.type === "AGENT_ERROR")).toBe(true));
    const queued = { ...previous, id: "queued-for-next-worker" }; a.send(JSON.stringify(queued));
    await vi.waitFor(() => expect(deps.answerOffline).toHaveBeenCalledWith(expect.anything(), queued));
    expect(replies.some(frame => frame.requestId === queued.id)).toBe(false);
    state = "running";
    await vi.waitFor(() => expect(forwarded[1]?.some(frame => frame.frame?.id === queued.id)).toBe(true));
    expect(forwarded[1].some(frame => frame.frame?.id === previous.id)).toBe(false);
    const clientId = forwarded[1].find(frame => frame.t === "open").clientId;
    connectedWorkers[1].send(JSON.stringify({ t: "frame", clientId, frame: { type: "AGENT_PROMPT_COMPLETE", requestId: queued.id } }));
    await vi.waitFor(() => expect(replies.some(frame => frame.requestId === queued.id && frame.type === "AGENT_PROMPT_COMPLETE")).toBe(true));
    connectedWorkers[1].terminate();
    await vi.waitFor(() => expect(forwarded.length).toBe(3));
    expect(replies.filter(frame => frame.requestId === queued.id)).toHaveLength(1);
  });

  it("never sends an obsolete config after a newer credential revision commits during its read", async () => {
    const w = await worker();
    const frames: any[] = [];
    w.on("message", data => frames.push(JSON.parse(String(data))));
    const base = await deps.config(workspace("running"));
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(deps.config).mockImplementationOnce(async () => {
      entered(); await held; return { ...base, agents: { claude: { oauthToken: "synthetic-obsolete-token" } } };
    }).mockResolvedValue({ ...base, agents: {} });
    loginRevision = "1";
    const first = relay.refreshLogins();
    await reading;
    loginRevision = "2";
    const second = relay.refreshLogins();
    release();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]).toEqual({ ...base, loginRevision: "2", agents: {} });
  });

  // The two desktop releases put the same greeting on the wire. Only the envelope ID and time vary.
  const desktopGreeting = (id: string) => ({
    id, timestamp: 1, type: "CONNECTED", source: "browser", capabilities: ["element-select"], protocolVersion: 22,
  });
  const greetings = [
    { client: "desktop 0.1.32", greeting: desktopGreeting("first") },
    { client: "desktop 0.1.33", greeting: desktopGreeting("next") },
  ];
  const cases = greetings.flatMap(client => [21, 23].flatMap(max =>
    ["cold", "second", "reconnect"].map(connection => ({ ...client, max, connection }))));
  cases.push({ client: "iPhone", greeting: { ...desktopGreeting("phone"), capabilities: [] }, max: 21, connection: "second" });

  it.each(cases)("ends the $client greeting at the relay on a $connection connection to worker v$max", async ({ connection, greeting, max }) => {
    const opened: string[] = [], received: unknown[] = [], replies: unknown[] = [];
    const detached = Promise.withResolvers<void>();
    const timing = vi.fn();
    deps.timing = timing;
    delete deps.idleMs; // Exercise the normal 30 s retention window.
    const activity = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = activity;
    workerServer.on("connection", socket => {
      // Like the worker, open establishes the client. A rejected client ignores every subsequent request.
      const rejected = new Set<string>();
      socket.on("message", raw => {
        const { t, clientId, frame } = JSON.parse(String(raw));
        const reply = (body: object) => socket.send(JSON.stringify({ t: "frame", clientId, frame: body }));
        if (t === "open") {
          opened.push(clientId);
          reply({ type: "ENGINE_READY", protocolVersion: max });
        }
        if (t === "close") detached.resolve();
        if (t !== "frame") return;
        received.push({ clientId, frame });
        if (!opened.includes(clientId) || rejected.has(clientId)) return;
        if (frame.type === "CONNECTED") {
          if (frame.protocolVersion > max) {
            reply({ type: "CONNECTION_REJECTED", reason: "protocol-too-new", engineProtocolVersion: max, minProtocolVersion: 2 });
            rejected.add(clientId);
          }
        } else if (frame.type === "WORKSPACE_REQUEST") {
          reply({ type: "WORKSPACE_RESPONSE", requestId: frame.id, op: frame.op, result: {} });
        } else if (frame.type === "AGENT_PROMPT") {
          reply({ type: "AGENT_PROMPT_COMPLETE", requestId: frame.id });
        }
      });
    });

    if (connection === "cold") {
      // Don't finish the dial until the app's first read has followed its greeting through the offline path.
      const dial = Promise.withResolvers<void>(), config = deps.config;
      deps.config = async (...args) => { await dial.promise; return config(...args); };
      vi.mocked(deps.answerOffline).mockImplementationOnce(async () => { dial.resolve(); return null; });
    } else {
      const first = await app(true);
      await expect.poll(() => opened.length).toBe(1);
      if (connection === "reconnect") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          first.close();
          await detached.promise;
          vi.advanceTimersByTime(29_999);
        } finally { vi.useRealTimers(); }
      }
    }

    const client = await app(true);
    client.on("message", raw => replies.push(JSON.parse(String(raw))));
    const envelope = { source: "browser", timestamp: 2 };
    const list = { ...envelope, type: "WORKSPACE_REQUEST", id: "list", op: "workspace.list", params: {} };
    const read = { ...envelope, type: "WORKSPACE_REQUEST", id: "read", op: "messages.window", params: { chatId: "chat" } };
    const prompt = { ...envelope, type: "AGENT_PROMPT", id: "send", agentId: "codex", sessionId: "session",
      userMessageId: "message", prompt: [{ type: "text", text: "Hello" }] };
    client.send(JSON.stringify(greeting));
    client.send(JSON.stringify(list));
    await expect.poll(() => replies.length).toBe(2);
    expect(activity).not.toHaveBeenCalled();
    client.send(JSON.stringify(read));
    client.send(JSON.stringify(prompt));
    await expect.poll(() => received.at(-1)).toMatchObject({ frame: prompt });
    await expect.poll(() => replies.at(-1)).toMatchObject({ type: expect.stringMatching(/^(CONNECTION_REJECTED|AGENT_PROMPT_COMPLETE)$/) });
    if (connection === "cold") expect(deps.answerOffline).toHaveBeenNthCalledWith(1, expect.anything(), list);
    else expect(deps.answerOffline).not.toHaveBeenCalled();
    expect(connectedWorkers).toHaveLength(1);
    expect(new Set(opened).size).toBe(connection === "cold" ? 1 : 2);
    expect.soft(received).toEqual([list, read, prompt].map(frame => ({ clientId: opened.at(-1), frame })));
    expect(replies).toMatchObject([
      { type: "ENGINE_READY" }, { type: "WORKSPACE_RESPONSE", requestId: "list" },
      { type: "WORKSPACE_RESPONSE", requestId: "read" }, { type: "AGENT_PROMPT_COMPLETE", requestId: "send" },
    ]);
    expect(activity).toHaveBeenCalledOnce();
    relay.close();
    const window = timing.mock.calls.map(([record]) => record).find(record => record.phase === "relay_window");
    expect(window.counters).toMatchObject({ frames: 4, frameCount: 4, queueWaitCount: 4, appWrite: 1, appChat: 1 });
  });

  it("checks a revoked session on the first greeting before any other app frame", async () => {
    const w = await worker(), open = nextMessage(w);
    ticketSession = "session-b";
    const client = await app(true);
    const { clientId } = await open;
    const activity = vi.fn(async () => {});
    deps.store.markMachinePersonActivity = activity;
    const closed = new Promise<number>(resolve => client.once("close", resolve));
    const detached = nextMessage(w);
    vi.mocked(deps.store.appAccessSnapshot).mockClear();
    revokedSessions.add(ticketSession);
    client.send(JSON.stringify(desktopGreeting("revoked")));
    await expect(closed).resolves.toBe(4001);
    expect(deps.store.appAccessSnapshot).toHaveBeenCalledOnce();
    await expect(detached).resolves.toEqual({ t: "close", clientId });
    expect(activity).not.toHaveBeenCalled();
  });

  it.each([false, true])("requests mcp-form-fields-v1 only for an opted-in socket and worker (worker=%s)", async supported => {
    if (supported) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: mcp-form-fields-v1"));
    const w = await worker();
    for (const features of ["mcp-form-fields-v10", "other, mcp-form-fields-v1"]) {
      const opening = nextMessage(w);
      await app(false, features);
      const open = await opening;
      expect(open).toEqual({ t: "open", clientId: expect.any(String), ...(features.startsWith("other") && supported ? { mcpFormFields: true } : {}) });
    }
  });

  it.each([false, true])("protects a guarded cut on the connected worker (cut-revision-v1=%s)", async supported => {
    if (supported) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: cut-revision-v1"));
    const w = await worker();
    const legacy = nextMessage(w);
    await app(false, "cut-revision-v10");
    expect(await legacy).toEqual({ t: "open", clientId: expect.any(String) });
    const opening = nextMessage(w);
    const a = await app(false, "other, cut-revision-v1");
    const open = await opening;
    expect(open).toEqual({ t: "open", clientId: expect.any(String), ...(supported ? { cutRevision: true } : {}) });
    const frames: unknown[] = [], replies: unknown[] = [];
    w.on("message", data => frames.push(JSON.parse(String(data))));
    a.on("message", data => replies.push(JSON.parse(String(data))));
    const params = { chatId: "a", fromMsgId: "one" };
    const request = { type: "WORKSPACE_REQUEST", id: "cut", op: "messages.truncateFrom",
      params: { ...params, expectedHistory: { revision: 0, lastMsgId: "two" } } };
    const reset = { ...request, id: "reset", op: "turns.reset" };
    a.send(JSON.stringify(request));
    a.send(JSON.stringify(reset));
    a.send(JSON.stringify({ ...request, id: "legacy", params }));
    await vi.waitFor(() => expect(frames).toContainEqual({ t: "frame", clientId: open.clientId, frame: { ...request, id: "legacy", params } }));
    expect(frames).toHaveLength(supported ? 3 : 1);
    if (supported) expect(frames.slice(0, 2)).toMatchObject([{ frame: request }, { frame: reset }]);
    else expect(replies[0]).toMatchObject({ type: "WORKSPACE_ERROR", requestId: "cut", code: "CLOUD_V2_UNSUPPORTED" });
  });

  it("negotiates setup and merge preview together without adding preview to the worker open frame", async () => {
    const features = "setup-rerun-v1, merge-preview-v1, file-sizes-v1";
    workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: " + features));
    const w = await worker();
    const opening = nextMessage(w);
    const a = await app(false, features);
    expect(await opening).toEqual({ t: "open", clientId: expect.any(String), setupRerun: true, fileSizes: true });
    const forwarded = nextMessage(w);
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "preview", op: "git.mergePreview" }));
    expect(await forwarded).toMatchObject({ t: "frame", frame: { id: "preview", op: "git.mergePreview" } });
  });

  it("answers a stopped merge preview without waking or queuing it", async () => {
    state = "stopped"; ticketWake = false;
    const a = await app(false, "merge-preview-v1");
    const replies: unknown[] = [];
    a.on("message", raw => replies.push(JSON.parse(String(raw))));
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "preview", op: "git.mergePreview" }));
    await vi.waitFor(() => expect(replies.length || vi.mocked(deps.wake).mock.calls.length).toBeTruthy());
    expect(deps.wake).not.toHaveBeenCalled();
    expect(replies[0]).toMatchObject({ type: "WORKSPACE_RESPONSE", requestId: "preview", result: { state: "unknown" } });
    expect(connectedWorkers).toHaveLength(0);
  });

  it.each([[true, true], [false, true], [true, false]])("requires both merge preview peers (worker=%s, app=%s)", async (workerOpt, appOpt) => {
    if (workerOpt) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: merge-preview-v1"));
    const frames: any[] = [];
    workerServer.on("connection", socket => socket.on("message", data => frames.push(JSON.parse(String(data)))));
    const a = await app(false, appOpt ? "other, merge-preview-v1" : "merge-preview-v10");
    await vi.waitFor(() => expect(frames.some(f => f.t === "open")).toBe(true));
    const replies: any[] = [];
    a.on("message", raw => replies.push(JSON.parse(String(raw))));
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "preview", op: "git.mergePreview" }));
    await vi.waitFor(() => expect(frames.some(f => f.t === "frame") || replies.length > 0).toBe(true));
    expect(frames.some(f => f.t === "frame")).toBe(workerOpt && appOpt);
    if (!workerOpt || !appOpt) expect(replies[0]).toMatchObject({ requestId: "preview", result: { state: "unknown" } });
  });

  it.each([false, true])("requests file-sizes-v1 only for an opted-in socket and worker (worker=%s)", async supported => {
    if (supported) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: file-sizes-v1"));
    const opens: unknown[] = [];
    workerServer.on("connection", socket => socket.on("message", data => {
      const frame = JSON.parse(String(data));
      if (frame.t === "open") opens.push(frame);
    }));
    await app(false, "file-sizes-v10");
    await vi.waitFor(() => expect(opens).toEqual([{ t: "open", clientId: expect.any(String) }]));
    await app(false, "other, file-sizes-v1");
    await vi.waitFor(() => expect(opens[1]).toEqual({
      t: "open", clientId: expect.any(String), ...(supported ? { fileSizes: true } : {}),
    }));
  });

  it.each([false, true])("requests interaction results only for an opted-in socket and worker (worker=%s)", async supported => {
    if (supported) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: interaction-result-v1"));
    const w = await worker();
    for (const features of ["interaction-result-v10", "other, interaction-result-v1"]) {
      const opening = nextMessage(w);
      await app(false, features);
      const open = await opening;
      expect(open).toEqual({ t: "open", clientId: expect.any(String), ...(features.startsWith("other") && supported ? { interactionResults: true } : {}) });
    }
  });

  it.each([false, true])("requests setup-rerun-v1 only for an opted-in socket and worker (worker=%s)", async supported => {
    if (supported) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: setup-rerun-v1"));
    const opens: unknown[] = [];
    workerServer.on("connection", socket => socket.on("message", data => {
      const frame = JSON.parse(String(data));
      if (frame.t === "open") opens.push(frame);
    }));
    await app(false, "setup-rerun-v10");
    await vi.waitFor(() => expect(opens).toEqual([{ t: "open", clientId: expect.any(String) }]));
    await app(false, "other, setup-rerun-v1");
    await vi.waitFor(() => expect(opens[1]).toEqual({
      t: "open", clientId: expect.any(String), ...(supported ? { setupRerun: true } : {}),
    }));
  });

  it.each([false, true])("requests context-compact-v1 only for an opted-in socket and worker (worker=%s)", async supported => {
    if (supported) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: context-compact-v1"));
    const w = await worker();
    for (const features of ["context-compact-v10", "other, context-compact-v1"]) {
      const opening = nextMessage(w);
      await app(false, features);
      const open = await opening;
      expect(open).toEqual({ t: "open", clientId: expect.any(String), ...(features.startsWith("other") && supported ? { contextCompact: true } : {}) });
    }
  });

  it.each([false, true])("requests attachment-resume-v1 only for an opted-in socket and worker (worker=%s)", async supported => {
    if (supported) workerServer.on("headers", headers => headers.push("X-Zeros-Worker-Features: attachment-resume-v1"));
    const opens: unknown[] = [];
    workerServer.on("connection", socket => socket.on("message", data => {
      const frame = JSON.parse(String(data));
      if (frame.t === "open") opens.push(frame);
    }));
    await app(false, "attachment-resume-v10");
    await vi.waitFor(() => expect(opens).toEqual([{ t: "open", clientId: expect.any(String) }]));
    await app(false, "other, attachment-resume-v1");
    await vi.waitFor(() => expect(opens[1]).toEqual({
      t: "open", clientId: expect.any(String), ...(supported ? { attachmentResume: true } : {}),
    }));
  });

  it("relays app frames to the worker verbatim and worker frames back", async () => {
    const w = await worker();
    const openFrame = nextMessage(w);
    const a = await app();
    const open = await openFrame;
    expect(open).toMatchObject({ t: "open" });
    const request = { type: "WORKSPACE_REQUEST", id: "r1", op: "chats.list", params: {} };
    const forwarded = nextMessage(w);
    a.send(JSON.stringify(request));
    expect(await forwarded).toEqual({ t: "frame", clientId: open.clientId, frame: request });
    const reply = nextMessage(a);
    w.send(JSON.stringify({ t: "frame", clientId: open.clientId, frame: { type: "WORKSPACE_RESPONSE", requestId: "r1" } }));
    expect(await reply).toEqual({ type: "WORKSPACE_RESPONSE", requestId: "r1" });
  });

  it.each(["file.tree", "file.read", "file.readRange"])("only the first file answer counts (%s)", async op => {
    const firstFile = vi.fn(() => { throw new Error("timings unavailable"); });
    Object.assign(deps, { starts: { waiting: vi.fn(), firstFile } });
    vi.mocked(deps.workerRoute).mockResolvedValue({ workspace: workspace("running"), accessEpoch, url: workerUrl,
      token: "synthetic-port-token", bootId: workspaceId, workerTokenHash: "a".repeat(64) });
    const w = await worker(), openFrame = nextMessage(w), a = await app(), open = await openFrame;
    const result = op === "file.tree" ? { files: ["private"] } : op === "file.read" ? { kind: "text" } : { base64: "" };
    for (const [type, operation, body, counts] of [
      ["WORKSPACE_ERROR", op, {}, false], ["WORKSPACE_RESPONSE", "file.write", {}, false],
      ["WORKSPACE_RESPONSE", "file.read", { kind: "error" }, false],
      ["WORKSPACE_RESPONSE", "file.read", { kind: "too-large" }, false],
      ["WORKSPACE_RESPONSE", op, result, true], ["WORKSPACE_RESPONSE", "file.tree", { files: [] }, true],
    ] as const) {
      const reply = nextMessage(a);
      const frame = { type, requestId: "f", op: operation, result: body };
      w.send(JSON.stringify({ t: "frame", clientId: open.clientId, frame }));
      expect(await reply).toEqual(frame);
      if (!counts) expect(firstFile).not.toHaveBeenCalled();
    }
    expect(firstFile).toHaveBeenCalledExactlyOnceWith(workspaceId, workspaceId, expect.any(Number));
  });

  it.each([false, true])("invalidates ready copies only for an identifiable first publication (several=%s)", async several => {
    if (several) {
      const multi = { ...workspace("running"), folder: "project", checkoutFolder: "project/primary" };
      vi.mocked(deps.store.get).mockResolvedValue(multi);
      vi.mocked(deps.workerRoute).mockResolvedValue({ workspace: multi, accessEpoch, url: workerUrl, token: "synthetic-port-token", bootId: workspaceId });
    }
    deps.firstCommitPublished = vi.fn(async () => {});
    const w = await worker();
    const openFrame = nextMessage(w);
    const a = await app();
    const open = await openFrame;
    for (const [requestId, result] of [["regular", { remoteRef: "origin/workspace" }],
      ["first", { remoteRef: "origin/trunk", publishedFirstCommit: true, firstCommitRepository: "example/secondary" }],
      ["legacy", { remoteRef: "origin/trunk", publishedFirstCommit: true }]] as const) {
      const reply = nextMessage(a);
      const frame = { type: "WORKSPACE_RESPONSE", requestId, op: "git.push", result };
      w.send(JSON.stringify({ t: "frame", clientId: open.clientId, frame }));
      expect(await reply).toEqual(frame);
    }
    const source = workspace("running");
    expect(deps.firstCommitPublished).toHaveBeenCalledTimes(several ? 1 : 2);
    expect(deps.firstCommitPublished).toHaveBeenNthCalledWith(1, expect.objectContaining({ organizationId: source.organizationId }), "example/secondary");
    if (!several) expect(deps.firstCommitPublished).toHaveBeenNthCalledWith(2, expect.objectContaining({ organizationId: source.organizationId }), source.repository);
  });

  it("revalidates an already-open app socket before forwarding once the authority window passes after membership removal", async () => {
    let now = 1000; deps.now = () => now;
    const w = await worker();
    const openFrame = nextMessage(w);
    const a = await app(); await openFrame;
    const frames: unknown[] = [];
    w.on("message", data => frames.push(JSON.parse(String(data))));
    authorized = false; now += 5_000;
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "after-removal", op: "file.write", params: { path: "file.txt", content: "changed" } }));
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(frames).toEqual([]);
    await vi.waitFor(() => expect(w.readyState).toBe(WebSocket.CLOSED));
  });

  it.each(["membership", "account"])("revokes connected rooms on %s security notifications, without a client request", async () => {
    const w = await worker();
    const openFrame = nextMessage(w);
    const a = await app(); await openFrame;
    authorized = false;
    notification.emit("notification", { channel: "zeros_security_event" });
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    await vi.waitFor(() => expect(w.readyState).toBe(WebSocket.CLOSED));
  });

  it("removes a signed-out client's queued work while allowing another session to wake and drain", async () => {
    state = "starting";
    const a = await app();
    a.send(JSON.stringify({ type: "AGENT_PROMPT", id: "revoked-prompt" }));
    await vi.waitFor(() => expect(deps.answerOffline).toHaveBeenCalledOnce());
    ticketSession = "session-b";
    const b = await app();
    b.send(JSON.stringify({ type: "AGENT_PROMPT", id: "kept-prompt" }));
    await vi.waitFor(() => expect(deps.answerOffline).toHaveBeenCalledTimes(2));
    revokedSessions.add("session-a");
    notification.emit("notification", { channel: "zeros_security_event" });
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(b.readyState).toBe(WebSocket.OPEN);
    const frames: any[] = [];
    workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
    state = "running";
    await vi.waitFor(() => expect(frames.some(frame => frame.frame?.id === "kept-prompt")).toBe(true));
    expect(frames.filter(frame => frame.t === "open")).toHaveLength(1);
    expect(frames.some(frame => frame.frame?.id === "revoked-prompt")).toBe(false);
  });

  it("revalidates the sender's session once the authority window passes when a notification is lost", async () => {
    let now = 1000; deps.now = () => now;
    const w = await worker(), opens: any[] = [];
    w.on("message", raw => opens.push(JSON.parse(String(raw))));
    const a = await app();
    await vi.waitFor(() => expect(opens.some(frame => frame.t === "open")).toBe(true));
    ticketSession = "session-b";
    const b = await app();
    await vi.waitFor(() => expect(opens.filter(frame => frame.t === "open")).toHaveLength(2));
    revokedSessions.add("session-a"); now += 5_000;
    a.send(JSON.stringify({ type: "AGENT_PROMPT", id: "after-signout" }));
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(b.readyState).toBe(WebSocket.OPEN);
    expect(w.readyState).toBe(WebSocket.OPEN);
    expect(opens.some(frame => frame.frame?.id === "after-signout")).toBe(false);
  });

  it("fences a queued frame when authority is revoked during an offline read", async () => {
    let release!: () => void;
    vi.mocked(deps.answerOffline).mockImplementation(async () => new Promise(resolve => { release = () => resolve(null); }));
    state = "starting";
    const a = await app();
    a.send(JSON.stringify({ type: "AGENT_PROMPT", id: "waiting" }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    authorized = false;
    notification.emit("notification", { channel: "zeros_security_event" });
    release();
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it("revalidates in relay scope when the notification socket inherited a released WorkOS lock", async () => {
    const w = await worker(), a = sockets[0]!;
    const open = nextMessage(w);
    ticketSession = "session-b";
    const b = await app(); await open;
    const original = vi.mocked(deps.store.appAccessSnapshot).getMockImplementation()!;
    vi.mocked(deps.store.appAccessSnapshot).mockImplementation(async (id, sessions) => {
      assertWorkOSProviderLockHeld();
      return original(id, sessions);
    });
    const lock = new AbortController();
    const socket = await withHeldWorkOSProviderLock(lock.signal, async () => new AsyncResource("fixture-pg-notification"));
    lock.abort(new WorkOSProviderLockLostError());
    revokedSessions.add("session-a");
    try { socket.runInAsyncScope(() => notification.emit("notification", { channel: "zeros_security_event" })); }
    finally { socket.emitDestroy(); }
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(b.readyState).toBe(WebSocket.OPEN);
    expect(w.readyState).toBe(WebSocket.OPEN);
  });

  it.each(["revalidateSources", "refreshLogins"] as const)("runs %s notifications outside an unrelated released provider lock", async method => {
    const w = await worker(), a = sockets[0]!, closed = vi.fn();
    a.on("close", closed);
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
    const original = vi.mocked(deps.store.appAccessSnapshot).getMockImplementation()!;
    vi.mocked(deps.store.appAccessSnapshot).mockImplementation(async (id, sessions) => {
      assertWorkOSProviderLockHeld();
      return original(id, sessions);
    });
    const lock = new AbortController();
    const socket = await withHeldWorkOSProviderLock(lock.signal, async () => new AsyncResource("fixture-source-notification"));
    lock.abort(new WorkOSProviderLockLostError());
    authorized = false; loginRevision = "1";
    try { await socket.runInAsyncScope(() => relay[method]({})); }
    finally { socket.emitDestroy(); }
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(closed).toHaveBeenCalledWith(1013, expect.anything());
    await vi.waitFor(() => expect(w.readyState).toBe(WebSocket.CLOSED));
  });

  it("does not let a signed-out pending admission disturb a sibling's running worker", async () => {
    state = "starting";
    const starting = workspace(state);
    let release!: () => void;
    vi.mocked(deps.store.get).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(starting); }));
    const pending = app();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    state = "running"; ticketSession = "session-b";
    const b = await app();
    await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    const w = connectedWorkers[0]!;
    revokedSessions.add("session-a");
    notification.emit("notification", { channel: "zeros_security_event" });
    release();
    const a = await pending;
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(b.readyState).toBe(WebSocket.OPEN);
    expect(w.readyState).toBe(WebSocket.OPEN);
    expect(connectedWorkers).toHaveLength(1);
  });

  it("does not apply an older session snapshot to a newly admitted sibling, nor open a window from it", async () => {
    let now = 1000; deps.now = () => now;
    const w = await worker();
    const frames: any[] = [];
    w.on("message", raw => frames.push(JSON.parse(String(raw))));
    const a = await app();
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "open")).toBe(true));
    let release!: () => void;
    const original = vi.mocked(deps.store.appAccessSnapshot).getMockImplementation()!;
    vi.spyOn(deps.store, "appAccessSnapshot").mockImplementationOnce(async (id, sessions) => {
      const captured = await original(id, sessions);
      await new Promise<void>(resolve => { release = resolve; });
      return captured;
    });
    now += 5_000;
    a.send(JSON.stringify({ type: "AGENT_PROMPT", id: "held-proof" }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    ticketSession = "session-b";
    const b = await app();
    await vi.waitFor(() => expect(frames.filter(frame => frame.t === "open")).toHaveLength(2));
    release();
    await vi.waitFor(() => expect(frames.some(frame => frame.frame?.id === "held-proof")).toBe(true));
    expect(b.readyState).toBe(WebSocket.OPEN);
    expect(w.readyState).toBe(WebSocket.OPEN);
    vi.mocked(deps.store.appAccessSnapshot).mockClear();
    b.send(JSON.stringify({ type: "PING", id: "sibling" }));
    await vi.waitFor(() => expect(frames.some(frame => frame.frame?.id === "sibling")).toBe(true));
    expect(deps.store.appAccessSnapshot).toHaveBeenCalledWith(workspaceId, expect.arrayContaining(["session-a", "session-b"]));
  });

  it("rechecks a delayed admission proof when sign-out commits during the read", async () => {
    let release!: () => void;
    const original = vi.mocked(deps.store.appAccessSnapshot).getMockImplementation()!;
    vi.mocked(deps.store.appAccessSnapshot).mockImplementationOnce(async (id, sessions) => {
      const captured = await original(id, sessions);
      await new Promise<void>(resolve => { release = resolve; });
      return captured;
    });
    const a = await app();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    ticketSession = "session-b";
    const b = await app();
    await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    revokedSessions.add("session-a");
    notification.emit("notification", { channel: "zeros_security_event" });
    release();
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(b.readyState).toBe(WebSocket.OPEN);
    expect(connectedWorkers[0]!.readyState).toBe(WebSocket.OPEN);
  });

  it("drops work held in an offline read when only its session signs out", async () => {
    state = "stopped"; ticketWake = false;
    let release!: () => void;
    vi.mocked(deps.answerOffline).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(null); }));
    const a = await app();
    ticketSession = "session-b";
    const b = await app();
    a.send(JSON.stringify({ type: "AGENT_PROMPT", id: "held-after-signout" }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    revokedSessions.add("session-a");
    notification.emit("notification", { channel: "zeros_security_event" });
    release();
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(b.readyState).toBe(WebSocket.OPEN);
    expect(deps.wake).not.toHaveBeenCalled();
    expect(connectedWorkers).toHaveLength(0);
  });

  it("fences an app upgrade that was awaiting its workspace when revocation committed", async () => {
    let release!: () => void;
    vi.mocked(deps.store.get).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(workspace("running")); }));
    const connecting = app();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    authorized = false;
    notification.emit("notification", { channel: "zeros_security_event" });
    release();
    const a = await connecting;
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it("refuses an app without a ticket and leaves the retired worker upgrade unclaimed", async () => {
    const noTicket = new WebSocket(`${url}/v2/cloud/workspaces/${workspaceId}/bridge`, [CLOUD_V2_BRIDGE_PROTOCOL]);
    noTicket.on("error", () => {});
    await expect(opened(noTicket)).rejects.toThrow("http 401");
    noTicket.terminate();
  });

  it("never dials stopped or starting VMs, and drains queued work after outbound hello marks running", async () => {
    state = "stopped";
    const a = await app();
    await vi.waitFor(() => expect(deps.wake).toHaveBeenCalled());
    const prompt = { type: "AGENT_PROMPT", id: "p1" };
    a.send(JSON.stringify(prompt));
    await vi.waitFor(() => expect(deps.answerOffline).toHaveBeenCalled());
    expect(connectedWorkers).toHaveLength(0);
    state = "starting";
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(connectedWorkers).toHaveLength(0);
    const frames: any[] = [];
    workerServer.once("connection", socket => socket.on("message", data => frames.push(JSON.parse(String(data)))));
    state = "running";
    await vi.waitFor(() => expect(frames.map(frame => frame.t)).toEqual(["config", "open", "frame"]));
    expect(frames[2].frame).toEqual(prompt);
  });

  it("turns down a command while no machine can run it, instead of running it once one can", async () => {
    const forwarded: any[][] = [];
    workerServer.on("connection", ws => { const frames: any[] = []; forwarded.push(frames); ws.on("message", raw => frames.push(JSON.parse(String(raw)))); });
    const a = await app(), replies: any[] = []; a.on("message", raw => replies.push(JSON.parse(String(raw))));
    await vi.waitFor(() => expect(forwarded[0]?.some(frame => frame.t === "open")).toBe(true));
    state = "stopped"; connectedWorkers[0]!.terminate();
    await vi.waitFor(() => expect(connectedWorkers[0]!.readyState).toBe(WebSocket.CLOSED));
    vi.mocked(deps.wake).mockClear();
    a.send(JSON.stringify({ type: "PTY_CREATE", id: "run-1", sessionId: "pty-1", cwd: "/w", cols: 80, rows: 18, command: { run: "rm -rf build" } }));
    await vi.waitFor(() => expect(replies.at(-1)).toMatchObject({ type: "PTY_EXIT", source: "engine", sessionId: "pty-1", requestId: "run-1", exitCode: null, signal: null }));
    expect(deps.wake).not.toHaveBeenCalled();
    // A terminal that somebody opens still waits for the machine.
    a.send(JSON.stringify({ type: "PTY_CREATE", id: "open-1", sessionId: "pty-2", cwd: "/w", cols: 80, rows: 18 }));
    await vi.waitFor(() => expect(deps.wake).toHaveBeenCalled());
    state = "running";
    await vi.waitFor(() => expect(forwarded[1]?.some(frame => frame.frame?.id === "open-1")).toBe(true));
    expect(forwarded[1]!.some(frame => frame.frame?.id === "run-1")).toBe(false);
  });

  it("redials while apps remain, and closes the connection after the final app leaves", async () => {
    const w = await worker();
    w.terminate();
    await vi.waitFor(() => expect(connectedWorkers).toHaveLength(2));
    for (const a of sockets) a.close();
    await vi.waitFor(() => expect(connectedWorkers.at(-1)!.readyState).toBe(WebSocket.CLOSED));
    expect(connectedWorkers).toHaveLength(2);
  });

  it.each(["new room", "reconnect after idle stop"])("keeps a passive %s stopped until explicit work wakes it", async scenario => {
    if (scenario === "reconnect after idle stop") {
      const w = await worker(), original = sockets[0]!;
      const reads = vi.mocked(deps.workerRoute).mock.calls.length;
      state = "stopped"; w.terminate();
      await vi.waitFor(() => expect(vi.mocked(deps.workerRoute).mock.calls.length).toBeGreaterThan(reads));
      original.close();
      await vi.waitFor(() => expect(original.readyState).toBe(WebSocket.CLOSED));
    }
    state = "stopped"; ticketWake = false;
    const dials = connectedWorkers.length;
    const a = await app();
    const snapshot = { type: "WORKSPACE_RESPONSE", requestId: "passive-history", result: { chats: [] } };
    vi.mocked(deps.answerOffline).mockResolvedValueOnce(snapshot);
    const reply = nextMessage(a);
    a.send(JSON.stringify({ type: "HEARTBEAT" }));
    a.send(JSON.stringify({ type: "CONNECTED", protocolVersion: 21 }));
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "passive-history", op: "chats.list" }));
    expect(await reply).toEqual(snapshot);
    expect(deps.wake).not.toHaveBeenCalled();
    expect(connectedWorkers).toHaveLength(dials);

    const frames: any[] = [];
    workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
    const request = { type: "AGENT_PROMPT", id: "explicit-work" };
    a.send(JSON.stringify(request));
    await vi.waitFor(() => expect(deps.wake).toHaveBeenCalledOnce());
    expect(connectedWorkers).toHaveLength(dials);
    state = "running";
    await vi.waitFor(() => expect(frames.map(frame => frame.t)).toEqual(["config", "open", "frame"]));
    expect(frames[2].frame).toEqual(request);
    expect(connectedWorkers).toHaveLength(dials + 1);
  });

  it("lets a passive ticket attach to an already-running VM", async () => {
    ticketWake = false;
    const w = await worker();
    expect(w.readyState).toBe(WebSocket.OPEN);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it.each(["workspace.list", "file.read", "file.write"])("rejects opted-in stopped %s traffic without treating it as a wake", async op => {
    state = "stopped"; ticketWake = false;
    const a = await app(true);
    let closeCode: number | undefined;
    a.once("close", code => { closeCode = code; });
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "background", op, params: { path: "draft.txt", content: "draft" } }));
    await vi.waitFor(() => expect(closeCode !== undefined || vi.mocked(deps.wake).mock.calls.length > 0).toBe(true));
    expect(deps.wake).not.toHaveBeenCalled();
    expect(closeCode).toBe(4009);
    expect(connectedWorkers).toHaveLength(0);
    expect(a.protocol).toBe(explicitWakeProtocol);
  });

  it("does not reuse an opted-in wake ticket after Stop has already completed", async () => {
    state = "stopped"; ticketWake = true;
    const a = await app(true);
    await vi.waitFor(() => expect(a.readyState === WebSocket.CLOSED || vi.mocked(deps.wake).mock.calls.length > 0).toBe(true));
    expect(deps.wake).not.toHaveBeenCalled();
    expect(a.readyState).toBe(WebSocket.CLOSED);
    expect(connectedWorkers).toHaveLength(0);
  });

  it("keeps opted-in sockets attached and resumes output after a running worker redial", async () => {
    const a = await app(true);
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledOnce());
    const received: unknown[] = [];
    a.on("message", raw => received.push(JSON.parse(String(raw))));
    workerServer.once("connection", ws => ws.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.t === "open") ws.send(JSON.stringify({ t: "frame", clientId: frame.clientId, frame: { resumed: true } }));
    }));
    connectedWorkers[0]!.terminate();
    await vi.waitFor(() => expect(a.readyState === WebSocket.CLOSED || received.length > 0).toBe(true));
    expect(a.readyState).toBe(WebSocket.OPEN);
    expect(received).toEqual([{ resumed: true }]);
    expect(connectedWorkers).toHaveLength(2);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it("retires opted-in sockets after Stop while leaving a legacy app attached", async () => {
    const a = await app(true), legacy = await app();
    await vi.waitFor(() => expect(deps.config).toHaveBeenCalledOnce());
    let closeCode: number | undefined;
    a.once("close", code => { closeCode = code; });
    state = "stopped";
    connectedWorkers[0]!.terminate();
    await vi.waitFor(() => expect(closeCode !== undefined || connectedWorkers.length > 1).toBe(true));
    expect(closeCode).toBe(4009);
    expect(legacy.readyState).toBe(WebSocket.OPEN);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it("keeps an attached app on offline history after Stop and wakes only for explicit work", async () => {
    const w = await worker(), a = sockets[0]!;
    const reads = vi.mocked(deps.workerRoute).mock.calls.length;
    state = "stopped"; w.terminate();
    await vi.waitFor(() => expect(vi.mocked(deps.workerRoute).mock.calls.length).toBeGreaterThan(reads));
    expect(deps.wake).not.toHaveBeenCalled();
    a.send(JSON.stringify({ type: "HEARTBEAT" }));
    a.send(JSON.stringify({ type: "CONNECTED", protocolVersion: 21 }));
    vi.mocked(deps.answerOffline).mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", requestId: "offline", result: { chats: [] } });
    const reply = nextMessage(a);
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "offline", op: "chats.list" }));
    expect(await reply).toMatchObject({ requestId: "offline" });
    expect(deps.wake).not.toHaveBeenCalled();
    const frames: any[] = [];
    workerServer.once("connection", socket => socket.on("message", raw => frames.push(JSON.parse(String(raw)))));
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "explicit", op: "file.read", params: { path: "readme.txt" } }));
    await vi.waitFor(() => expect(deps.wake).toHaveBeenCalledOnce());
    state = "running";
    await vi.waitFor(() => expect(frames.some(frame => frame.t === "frame" && frame.frame.id === "explicit")).toBe(true));
    expect(a.readyState).toBe(WebSocket.OPEN);
  });

  it("dials a worker for Stop without an app and waits for the matching ack", async () => {
    state = "stopping";
    const frames: any[] = [];
    workerServer.once("connection", socket => socket.on("message", raw => {
      const frame = JSON.parse(String(raw)); frames.push(frame);
      if (frame.t === "stop") socket.send(JSON.stringify({ t: "stop-ack", id: frame.id }));
    }));
    expect(await relay.stopWorkspace(workspace(state), 1000)).toBe(true);
    expect(frames.some(frame => frame.t === "stop")).toBe(true);
  });

  it("closes each attached room 1013 relay_restarting at its own point of a deploy drain, and waits for a Stop to finish", async () => {
    const ids = Array.from({ length: 8 }, (_, index) => `6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d2${index}`), stopId = "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d30";
    vi.mocked(deps.store.consumeConnectTicket).mockImplementation(async (value, id) =>
      value === ticket && ids.includes(id) ? { userId: workspaceId, accessEpoch, wake: true, sessionId: ticketSession } : null);
    vi.mocked(deps.workerRoute).mockImplementation(async id => ({ workspace: { ...workspace(id === stopId ? "stopping" : state), id }, accessEpoch,
      url: workerUrl, token: "synthetic-port-token", bootId: workspaceId }));
    vi.mocked(deps.store.get).mockImplementation(async id => ({ ...workspace(state), id }));
    relay.close();
    const drain = new DeployDrain();
    relay = new CloudV2Relay({ ...deps, idleMs: 60_000, drain });
    const closes: Array<{ id: string; code: number; reason: string; at: number }> = [];
    await Promise.all(ids.map(async id => {
      const ws = new WebSocket(`${url}/v2/cloud/workspaces/${id}/bridge`, [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`]);
      sockets.push(ws);
      ws.on("close", (code, reason) => closes.push({ id, code, reason: String(reason), at: Date.now() }));
      await opened(ws);
    }));
    await vi.waitFor(() => expect(connectedWorkers).toHaveLength(8));
    // A Stop's room without a Mac: the drain leaves it to finish.
    let stopFrame!: (id: string) => void;
    workerServer.once("connection", socket => socket.on("message", raw => { const frame = JSON.parse(String(raw)); if (frame.t === "stop") stopFrame(frame.id); }));
    const stopping = relay.stopWorkspace({ ...workspace("stopping"), id: stopId }, 5_000);
    const stopSent = new Promise<string>(resolve => { stopFrame = resolve; });
    await stopSent;
    const started = Date.now();
    let drained = false;
    const draining = drain.start(1_600).then(() => { drained = true; });
    await vi.waitFor(() => expect(closes).toHaveLength(8), { timeout: 2_500 });
    expect(closes.map(close => [close.code, close.reason])).toEqual(Array(8).fill([1013, "relay_restarting"]));
    // Eight slots of 200 ms each, one room in each: never all in one batch.
    const at = closes.map(close => close.at - started).sort((a, b) => a - b);
    expect(at.at(-1)! - at[0]!).toBeGreaterThanOrEqual(1_000);
    expect(at.at(-1)!).toBeLessThan(1_600 + 300);
    for (let slot = 0; slot < 4; slot++) expect(at.filter(ms => ms >= slot * 400 && ms < (slot + 1) * 400).length, `${slot}`).toBeLessThanOrEqual(3);
    // The Stop flushes its worker's final history before it acks: the drain, and the shutdown after it, wait for it.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(drained).toBe(false);
    const ack = connectedWorkers.at(-1)!;
    ack.send(JSON.stringify({ t: "stop-ack", id: await stopSent }));
    expect(await stopping).toBe(true);
    await draining;
    expect(Date.now() - started).toBeLessThan(1_600 + 1_000);
  }, 10_000);

  it("closes a drained room's Mac but keeps its worker for a Stop in flight, and the drain waits for that Stop", async () => {
    relay.close();
    const drain = new DeployDrain();
    relay = new CloudV2Relay({ ...deps, idleMs: 60_000, drain });
    const w = await worker(), client = sockets.at(-1)!;
    const closed = new Promise<[number, string]>(resolve => client.once("close", (code, reason) => resolve([code, String(reason)])));
    const stopSent = new Promise<string>(resolve => w.on("message", raw => {
      const frame = JSON.parse(String(raw)) as { t?: string; id?: string };
      if (frame.t === "stop") resolve(frame.id!);
    }));
    const stopping = relay.stopWorkspace(workspace(state), 5_000);
    const id = await stopSent;
    let drained = false;
    const draining = drain.start(200).then(() => { drained = true; });
    expect(await closed).toEqual([1013, "relay_restarting"]);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(drained).toBe(false);
    expect(w.readyState).toBe(WebSocket.OPEN);
    w.send(JSON.stringify({ t: "stop-ack", id }));
    expect(await stopping).toBe(true);
    await draining;
  });

  it("releases an idle connection after Stop cancels its previous idle timer", async () => {
    const w = await worker();
    for (const a of sockets) a.close();
    await nextMessage(w); // The final app close has scheduled idle cleanup.
    w.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.t === "stop") w.send(JSON.stringify({ t: "stop-ack", id: frame.id }));
    });
    expect(await relay.stopWorkspace(workspace("stopping"), 1000)).toBe(true);
    await vi.waitFor(() => expect(w.readyState).toBe(WebSocket.CLOSED));
  });

  it("bounds the wake queue at 64 frames", async () => {
    state = "starting";
    const a = await app();
    for (let i = 0; i < 65; i++) a.send(JSON.stringify({ type: "AGENT_PROMPT", id: String(i) }));
    await vi.waitFor(() => expect(a.readyState).toBe(WebSocket.CLOSED));
    expect(connectedWorkers).toHaveLength(0);
  });

  it("never lets a stale app admission evict a newer access generation", async () => {
    let release!: () => void;
    vi.mocked(deps.store.get).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(workspace("running")); }));
    const stale = app();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    accessEpoch = "1";
    const current = await app();
    await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
    release();
    const old = await stale;
    await vi.waitFor(() => expect(old.readyState).toBe(WebSocket.CLOSED));
    expect(current.readyState).toBe(WebSocket.OPEN);
    expect(connectedWorkers[0]!.readyState).toBe(WebSocket.OPEN);
  });

  it("answers history reads from the mirror while the worker is away", async () => {
    state = "starting";
    vi.mocked(deps.answerOffline).mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", requestId: "r2", result: { chats: [] } });
    const a = await app();
    const reply = nextMessage(a);
    a.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "r2", op: "chats.list" }));
    expect(await reply).toMatchObject({ requestId: "r2", result: { chats: [] } });
  });

  it("refuses control-plane-only HTTP payloads on the live bridge", async () => {
    const w = await worker();
    const closed = new Promise<number>(resolve => w.once("close", code => resolve(code)));
    w.send(JSON.stringify({ t: "history", chats: [{ id: "wrong-carrier" }] }));
    expect(await closed).toBe(4003);
  });

  describe("prompt receipts", () => {
    const receiptsProtocol = "zeros.cloud.v2.explicit-wake.prompt-receipts-v1";
    const frame = (revision: number, extra: object = {}) => ({ type: "CLOUD_PROMPT_RECEIPT" as const, chatId: "chat", revision, epoch: "0", ...extra });
    beforeEach(() => { relay.close(); deps.promptReceipts = true; relay = new CloudV2Relay(deps); });
    const receiving = async (offer = true) => {
      const ws = new WebSocket(`${url}/v2/cloud/workspaces/${workspaceId}/bridge`,
        [CLOUD_V2_BRIDGE_PROTOCOL, `ticket.${ticket}`, explicitWakeProtocol, ...(offer ? [receiptsProtocol] : [])]);
      sockets.push(ws); const frames: any[] = [];
      ws.on("message", raw => frames.push(JSON.parse(String(raw))));
      await opened(ws);
      return { ws, frames, receipts: () => frames.filter(value => String(value.type).startsWith("CLOUD_PROMPT_RECEIPT")) };
    };

    it("marks the stream live on admission, then forwards notices in order only to clients that negotiated it", async () => {
      relay.promptReceiptStream(true);
      const plain = await receiving(false), negotiated = await receiving();
      await vi.waitFor(() => expect(negotiated.receipts()).toEqual([{ type: "CLOUD_PROMPT_RECEIPTS", state: "live" }]));
      expect(relay.wantsPromptReceipts(workspaceId)).toBe(true);
      for (let revision = 1; revision <= 3; revision++) relay.promptReceipt(workspaceId, frame(revision, revision === 2
        ? { userMessageId: "one", sequence: "1", state: "accepted", cancelRequested: false } : {}));
      await vi.waitFor(() => expect(negotiated.receipts().map(value => value.revision ?? value.state)).toEqual(["live", 1, 2, 3]));
      expect(negotiated.receipts()[2]).toEqual(frame(2, { userMessageId: "one", sequence: "1", state: "accepted", cancelRequested: false }));
      await new Promise(resolve => setImmediate(resolve));
      expect(plain.receipts()).toEqual([]);
    });

    it("makes the stream live before the worker opens the client, so its ENGINE_READY baseline follows the subscription", async () => {
      relay.promptReceiptStream(true);
      const first = await receiving(false);
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
      await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
      const w = connectedWorkers[0]!;
      w.on("message", raw => {
        const value = JSON.parse(String(raw));
        if (value.t === "open") w.send(JSON.stringify({ t: "frame", clientId: value.clientId, frame: { type: "ENGINE_READY", source: "engine" } }));
      });
      const negotiated = await receiving();
      await vi.waitFor(() => expect(negotiated.frames.some(value => value.type === "ENGINE_READY")).toBe(true));
      expect(negotiated.frames[0]).toEqual({ type: "CLOUD_PROMPT_RECEIPTS", state: "live" });
      expect(first.receipts()).toEqual([]);
    });

    it("selects the receipt subprotocol only when it serves receipts, and plain explicit wake otherwise", async () => {
      relay.promptReceiptStream(true);
      expect((await receiving()).ws.protocol).toBe(receiptsProtocol);
      expect((await receiving(false)).ws.protocol).toBe(explicitWakeProtocol);
      relay.close(); deps.promptReceipts = false; relay = new CloudV2Relay(deps);
      expect((await receiving()).ws.protocol).toBe(explicitWakeProtocol);
    });

    it("keeps explicit-wake behaviour on the receipt subprotocol: no wake on attach, refused while not running", async () => {
      state = "stopped";
      const { ws } = await receiving();
      const closed = new Promise<number>(resolve => ws.once("close", code => resolve(code)));
      expect(await closed).toBe(4009);
      expect(deps.wake).not.toHaveBeenCalled();
    });

    it("does no work for a notice when no admitted client negotiated receipts", async () => {
      relay.promptReceiptStream(true);
      await receiving(false); await vi.waitFor(() => expect(deps.store.appAccessSnapshot).toHaveBeenCalled());
      vi.mocked(deps.store.appAccessSnapshot).mockClear();
      expect(relay.wantsPromptReceipts(workspaceId)).toBe(false);
      expect(relay.wantsPromptReceipts("7f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11")).toBe(false);
      relay.promptReceipt(workspaceId, frame(1)); relay.promptReceiptStream(false);
      await new Promise(resolve => setImmediate(resolve));
      expect(deps.store.appAccessSnapshot).not.toHaveBeenCalled();
    });

    it("pauses on a lost LISTEN session and resyncs when it returns", async () => {
      const negotiated = await receiving();
      await vi.waitFor(() => expect(negotiated.receipts()).toEqual([{ type: "CLOUD_PROMPT_RECEIPTS", state: "paused" }]));
      relay.promptReceiptStream(true); relay.promptReceipt(workspaceId, frame(4)); relay.promptReceiptStream(false); relay.promptReceiptStream(true);
      await vi.waitFor(() => expect(negotiated.receipts().map(value => value.state ?? value.revision)).toEqual(["paused", "resync", 4, "paused", "resync"]));
    });

    it("drops a worker frame of either receipt type while forwarding the worker's other frames", async () => {
      relay.promptReceiptStream(true);
      const negotiated = await receiving();
      await vi.waitFor(() => expect(connectedWorkers).toHaveLength(1));
      await vi.waitFor(() => expect(deps.config).toHaveBeenCalledTimes(1));
      const w = connectedWorkers[0]!;
      for (const value of [frame(9), { type: "CLOUD_PROMPT_RECEIPTS", state: "resync" }, { type: "ORDINARY", id: "kept" }])
        w.send(JSON.stringify({ t: "frame", clientId: "*", frame: value }));
      await vi.waitFor(() => expect(negotiated.frames.some(value => value.id === "kept")).toBe(true));
      expect(negotiated.receipts()).toEqual([{ type: "CLOUD_PROMPT_RECEIPTS", state: "live" }]);
    });

    it("replaces frames it cannot deliver in order with a resync instead of dropping them silently", async () => {
      let now = 1_000; deps.now = () => now;
      relay.promptReceiptStream(true);
      const negotiated = await receiving();
      await vi.waitFor(() => expect(negotiated.receipts()).toHaveLength(1));
      const read = Promise.withResolvers<void>();
      vi.mocked(deps.store.appAccessSnapshot).mockImplementationOnce(async (_id, sessions) => { await read.promise; return { accessEpoch, activeSessionIds: [...sessions] }; });
      now += 60_000;
      for (let revision = 1; revision <= 1_100; revision++) relay.promptReceipt(workspaceId, frame(revision));
      read.resolve();
      await vi.waitFor(() => expect(negotiated.receipts().at(-1)?.revision).toBe(1_100));
      const received = negotiated.receipts();
      expect(received[1]).toEqual({ type: "CLOUD_PROMPT_RECEIPTS", state: "resync" });
      expect(received.slice(2).map(value => value.revision)).toEqual(Array.from({ length: 75 }, (_, index) => 1_026 + index));
      // The room's shared authority reads, never one per frame.
      expect(vi.mocked(deps.store.appAccessSnapshot).mock.calls.length).toBeLessThanOrEqual(3);
    });

    it("sends nothing when this process does not serve receipts", async () => {
      relay.close(); deps.promptReceipts = false; relay = new CloudV2Relay(deps); relay.promptReceiptStream(true);
      const negotiated = await receiving();
      await vi.waitFor(() => expect(deps.store.appAccessSnapshot).toHaveBeenCalled());
      relay.promptReceipt(workspaceId, frame(1));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(negotiated.receipts()).toEqual([]);
      expect(relay.wantsPromptReceipts(workspaceId)).toBe(false);
    });
  });
});
