import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIRECT_GITHUB_CAPABILITY, DIRECT_GITHUB_PR_OPERATION, type DirectGithubPrReadParams } from "@zeros/protocol/cloud-v2-reads";
import { DIRECT_READ_REFUSED_CODE, READ_BRIDGE_PATH, READ_BRIDGE_PROTOCOL, READ_LIMITS } from "@zeros/protocol/cloud-v2-reads";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { DirectReads, type ReadSocket } from "../cloud-reads/direct";
import { dialReadSocket } from "../cloud-reads/socket";

const W = "22222222-2222-4222-8222-222222222222", W2 = "33333333-3333-4333-8333-333333333333";
const PORT_AUTH = "port-auth-secret-0123456789", GRANT = "grant.secret.value", INSTANCE = "instance-1";
/** A grant as the control plane mints it: accepted for 60 s after signing; with `deadline` (direct-grant-life-v1), its
 * socket closes that long after signing. `skew`: the control plane's clock less this Mac's. */
type Life = { deadline?: number; skew?: number };
const reply = (n = 0, life: Life = {}) => {
  const signed = Date.now() + (life.skew ?? 0);
  return { url: "https://worker-abc.example.test/", portAuth: `${PORT_AUTH}${n}`, grant: `${GRANT}${n}`, expiresAt: new Date(signed + 60_000).toISOString(),
    ...(life.deadline !== undefined ? { deadlineAt: new Date(signed + life.deadline).toISOString() } : {}) };
};
const refusal = (status: number, code?: string) => Object.assign(new Error(`refused ${code ?? status}`), { status, ...(code ? { code } : {}) });
const read = (id: string, op = "file.read") => ({ type: "WORKSPACE_REQUEST", source: "browser", timestamp: 1, id, op, params: { path: "a.ts" } });

class FakeSocket implements ReadSocket {
  readyState = 0;
  sent: string[] = [];
  closed: number[] = [];
  terminated = false;
  pings = 0;
  answers = true;
  bytes = 0;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  constructor(readonly url: string, readonly protocol: string, readonly headers: Record<string, string>) {}
  on(event: string, listener: (...args: any[]) => void) { this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]); return this; }
  emit(event: string, ...args: unknown[]) { for (const listener of this.listeners.get(event) ?? []) listener(...args); }
  open() { this.readyState = 1; this.emit("open"); }
  message(frame: Record<string, unknown>) { this.emit("message", JSON.stringify(frame), false); }
  ready(instanceId = INSTANCE, capabilities?: string[]) {
    this.message({ type: "ENGINE_READY", source: "engine", instanceId, ...(capabilities ? { capabilities } : {}) });
  }
  drop(code = 1006) { this.readyState = 3; this.emit("close", code); }
  send(data: string) { this.sent.push(data); }
  close(code?: number) { this.closed.push(code ?? 1000); this.readyState = 3; }
  terminate() { this.terminated = true; this.readyState = 3; }
  ping() { this.pings++; if (this.answers) queueMicrotask(() => this.emit("pong")); }
  received() { return this.bytes; }
  requests() { return this.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === "WORKSPACE_REQUEST"); }
  renewals() { return this.sent.map(raw => JSON.parse(raw)).filter(frame => frame.t === "renew"); }
}

function fixture(options: { design?: boolean; ready?: boolean; capabilities?: string[] } & Life = {}) {
  const sockets: FakeSocket[] = [];
  let mints = 0;
  const grant = vi.fn(async (_workspaceId: string) => reply(mints++, options));
  const closed: string[] = [], logs: string[] = [];
  const reads = new DirectReads({
    design: options.design, grant,
    dial: (url, protocol, headers) => {
      const socket = new FakeSocket(url, protocol, headers);
      sockets.push(socket);
      queueMicrotask(() => { socket.open(); if (options.ready !== false) socket.ready(INSTANCE, options.capabilities); });
      return socket;
    },
    closed: workspaceId => closed.push(workspaceId),
    log: line => logs.push(line),
  });
  return { reads, grant, sockets, closed, logs };
}
async function opened(f: ReturnType<typeof fixture>, workspaceId = W) {
  await expect(f.reads.dial({ workspaceId, revision: "1" })).resolves.toEqual({ open: true, instanceId: INSTANCE });
  return f.sockets.at(-1)!;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("dial", () => {
  it("mints a read grant and dials the worker's read path with Boat's cookie, then waits for ENGINE_READY", async () => {
    const f = fixture();
    const socket = await opened(f);
    expect(f.grant).toHaveBeenCalledWith(W);
    expect(new URL(socket.url)).toMatchObject({ protocol: "wss:", host: "worker-abc.example.test", pathname: READ_BRIDGE_PATH, search: "" });
    expect(socket.protocol).toBe(READ_BRIDGE_PROTOCOL);
    expect(socket.headers).toEqual({ Cookie: `_port_auth=${PORT_AUTH}0`, "X-Zeros-Worker-Auth": `${GRANT}0` });
    // An open socket is reused.
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: true, instanceId: INSTANCE });
    expect(f.grant).toHaveBeenCalledTimes(1);
  });

  it("answers closed when the worker never says ENGINE_READY, and backs off", async () => {
    const f = fixture({ ready: false });
    const dial = f.reads.dial({ workspaceId: W, revision: "1" });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(dial).resolves.toEqual({ open: false });
    expect(f.sockets[0]!.terminated).toBe(true);
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    expect(f.grant).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, "direct_reads_unavailable"], [409, "cloud_workspace_not_running"], [409, "worker_update_required"],
    [401, "session_revoked"], [429, "rate_limited"], [503, undefined], [500, undefined],
  ])("a %i %s grant refusal answers closed and holds the workspace", async (status, code) => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(status, code));
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    expect(f.grant).toHaveBeenCalledTimes(1);
    expect(f.sockets).toHaveLength(0);
  });

  it("a 404 costs one request, then nothing for that workspace for the back-off period", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(404, "not_found"));
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    for (let minute = 0; minute < 29; minute++) {
      await expect(f.reads.dial({ workspaceId: W, revision: String(minute) })).resolves.toEqual({ open: false });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(f.grant).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await opened(f);
    expect(f.grant).toHaveBeenCalledTimes(2);
  });

  it("one stale workspace's 404 does not turn direct reads off for the others", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(404, "not_found"));
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    await opened(f, W2);
    expect(f.grant).toHaveBeenCalledTimes(2);
  });

  it("a second workspace's 404 before any grant passed holds every workspace (no read route)", async () => {
    const f = fixture();
    const W3 = "44444444-4444-4444-8444-444444444444";
    f.grant.mockRejectedValueOnce(refusal(404, "not_found")).mockRejectedValueOnce(refusal(404, "not_found"));
    await f.reads.dial({ workspaceId: W, revision: "1" });
    await f.reads.dial({ workspaceId: W2, revision: "1" });
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    await expect(f.reads.dial({ workspaceId: W3, revision: "1" })).resolves.toEqual({ open: false });
    expect(f.grant).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await opened(f, W3);
  });

  it("a workspace-level refusal ends its hold when the workspace changes", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(409, "worker_update_required"));
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    await expect(f.reads.dial({ workspaceId: W, revision: "2" })).resolves.toEqual({ open: true, instanceId: INSTANCE });
    expect(f.grant).toHaveBeenCalledTimes(2);
  });

  it("passing failures back off longer each time", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(503)).mockRejectedValueOnce(refusal(503));
    await f.reads.dial({ workspaceId: W, revision: "1" });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    expect(f.grant).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    expect(f.grant).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await opened(f);
    expect(f.grant).toHaveBeenCalledTimes(3);
  });
});

describe("requests", () => {
  it("sends a read and resolves with the worker's correlated reply", async () => {
    const f = fixture();
    const socket = await opened(f);
    const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("r1"), keep: true });
    expect(socket.requests()).toEqual([read("r1")]);
    const response = { type: "WORKSPACE_RESPONSE", source: "engine", requestId: "r1", op: "file.read", result: { content: "x" } };
    socket.message(response);
    await expect(pending).resolves.toEqual({ frame: response });
  });

  it("a DIRECT_READ_REFUSED answer sends the request back to the relay", async () => {
    const f = fixture();
    const socket = await opened(f);
    const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("r1", "git.log"), keep: true });
    socket.message({ type: "WORKSPACE_ERROR", source: "engine", requestId: "r1", op: "git.log", code: DIRECT_READ_REFUSED_CODE, message: "relay" });
    await expect(pending).resolves.toEqual({ relay: "refused" });
    expect(socket.closed).toEqual([]);
  });

  it("a close with requests in flight sends each back to the relay once and tells the renderer", async () => {
    const f = fixture();
    const socket = await opened(f);
    const a = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
    const b = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("b", "git.status"), keep: true });
    socket.drop(1006);
    await expect(Promise.all([a, b])).resolves.toEqual([{ relay: "closed" }, { relay: "closed" }]);
    expect(f.closed).toEqual([W]);
    // A late reply for a resent request is never delivered.
    socket.message({ type: "WORKSPACE_RESPONSE", requestId: "a", result: {} });
    await expect(f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("c"), keep: true })).resolves.toEqual({ relay: "not_open" });
  });

  it("an unanswered request on a dead socket is resent over the relay after a failed ping", async () => {
    const f = fixture();
    const socket = await opened(f);
    socket.answers = false;
    const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.pings).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(pending).resolves.toEqual({ relay: "closed" });
    expect(socket.terminated).toBe(true);
  });

  it("a large reply on a slow line keeps the socket while its bytes arrive, and a line that stops is still ended", async () => {
    const f = fixture();
    const socket = await opened(f);
    // The pong is queued behind the reply, so it can't arrive before it.
    socket.answers = false;
    const large = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("large"), keep: true });
    await vi.advanceTimersByTimeAsync(5_000);
    for (let second = 0; second < 20; second++) { socket.bytes += 100_000; await vi.advanceTimersByTimeAsync(1_000); }
    expect(socket.terminated).toBe(false);
    expect(socket.pings).toBe(1);
    socket.message({ type: "WORKSPACE_RESPONSE", requestId: "large", result: {} });
    socket.emit("pong");
    await expect(large).resolves.toMatchObject({ frame: { requestId: "large" } });
    const lost = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("lost"), keep: true });
    await vi.advanceTimersByTimeAsync(5_000);
    socket.bytes += 1;
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(lost).resolves.toEqual({ relay: "closed" });
    expect(socket.terminated).toBe(true);
  });

  it("a dialled socket counts the bytes of a message that has not finished", async () => {
    vi.useRealTimers();
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    try {
      await new Promise(resolve => server.once("listening", resolve));
      const peer = new Promise<WebSocket>(resolve => server.once("connection", resolve));
      const socket = dialReadSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, "read", {}, 1_000_000);
      let messages = 0;
      socket.on("message", () => { messages++; });
      const worker = await peer;
      worker.send("x".repeat(50_000), { fin: false });
      await vi.waitFor(() => expect(socket.received!()).toBeGreaterThanOrEqual(50_000));
      expect(messages).toBe(0);
      worker.send("", { fin: true });
      await vi.waitFor(() => expect(messages).toBe(1));
      socket.terminate();
    } finally { server.close(); }
  });

  it("a slow read on a healthy socket is pinged once per stall interval, not once per round trip", async () => {
    const f = fixture();
    const socket = await opened(f);
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("slow", "git.diff"), keep: false });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(socket.pings).toBeLessThanOrEqual(4);
    expect(socket.pings).toBeGreaterThanOrEqual(3);
    expect(socket.terminated).toBe(false);
  });

  it("a read its caller gave up on is dropped, and costs one ping, not a stall loop", async () => {
    const f = fixture();
    const socket = await opened(f);
    const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("gone"), keep: false });
    f.reads.cancel({ workspaceId: W, id: "gone" });
    await expect(pending).resolves.toEqual({ relay: "closed" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(socket.pings).toBe(1);
    socket.message({ type: "WORKSPACE_RESPONSE", requestId: "gone", result: {} });
    expect(f.logs.filter(line => line.startsWith("direct=1"))).toEqual([]);
  });

  it("a dead socket whose reads all timed out is still ended, and the next dial opens a new one", async () => {
    const f = fixture();
    const socket = await opened(f);
    socket.answers = false;
    for (const id of ["a", "b", "c"]) void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read(id), keep: true });
    await vi.advanceTimersByTimeAsync(4_999);
    for (const id of ["a", "b", "c"]) f.reads.cancel({ workspaceId: W, id });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.terminated).toBe(true);
    expect(f.closed).toEqual([W]);
    // Never handed back as open: the dead socket's close holds the workspace like any failed close, then a new one dials.
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    await vi.advanceTimersByTimeAsync(60_000);
    await opened(f);
    expect(f.sockets).toHaveLength(2);
  });

  it("a read cancelled on a live socket only costs a ping", async () => {
    const f = fixture();
    const socket = await opened(f);
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
    f.reads.cancel({ workspaceId: W, id: "a" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.pings).toBe(1);
    expect(socket.terminated).toBe(false);
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: true, instanceId: INSTANCE });
    expect(f.sockets).toHaveLength(1);
  });

  it("only file and Git reads the worker would answer are sent", async () => {
    const f = fixture();
    const socket = await opened(f);
    for (const frame of [read("a", "messages.window"), read("b", "chats.list"), read("c", "turns.get"), read("d", "git.commit"),
      { ...read("e", "git.status"), params: { includeFirstPush: true } }, { ...read("f", "git.repoBranchCatalog"), params: { fetch: true } }])
      await expect(f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame, keep: true })).resolves.toEqual({ relay: "invalid" });
    expect(socket.sent).toEqual([]);
  });

  it("a socket to another worker run than the relay's is not used", async () => {
    const f = fixture();
    const socket = await opened(f);
    await expect(f.reads.request({ workspaceId: W, instanceId: "instance-0", frame: read("a"), keep: true })).resolves.toEqual({ relay: "instance" });
    expect(socket.sent).toEqual([]);
  });
});

describe("renewal", () => {
  it("a grant with a 270 s deadline: kept reads go direct, and it renews only once under 60 s remain", async () => {
    const f = fixture({ deadline: 270_000 });
    const socket = await opened(f);
    // A read every 30 s for 3 minutes: each goes direct, and none renews (the fixed cadence renewed 6 times).
    for (let step = 0; step < 6; step++) {
      void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read(`r${step}`), keep: true });
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(socket.requests()).toHaveLength(6);
    expect(socket.renewals()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.renewals()).toEqual([{ t: "renew", grant: `${GRANT}1` }]);
    expect(f.closed).toEqual([]);
  });

  it("an idle socket on a 270 s deadline is ended at it, not after 60 s", async () => {
    const f = fixture({ deadline: 270_000 });
    await opened(f);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(f.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(270_000 + 3_000 - 70_000);
    expect(f.closed).toEqual([W]);
    expect(f.logs).toContain(`deadline_passed ws=${W.slice(0, 8)}`);
  });

  it.each([["40 s ahead", -40_000], ["40 s behind", 40_000], ["10 minutes ahead", -600_000]])(
    "this Mac's clock %s of the control plane's changes nothing: the schedule runs from receipt", async (_name, skew) => {
      for (const deadline of [undefined, 270_000]) {
        const f = fixture({ skew, ...(deadline ? { deadline } : {}) });
        const socket = await opened(f);
        void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
        const renewAt = deadline ? deadline - 60_000 : READ_LIMITS.renewEveryMs;
        await vi.advanceTimersByTimeAsync(renewAt - 1);
        expect(socket.renewals()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(socket.renewals()).toHaveLength(1);
        expect(f.closed).toEqual([]);
        f.reads.dispose();
      }
    });

  it("without a deadline (an older control plane, or the flag off) the fixed schedule holds: 30 s renewals, 60 s life", async () => {
    const f = fixture();
    const socket = await opened(f);
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewEveryMs);
    expect(socket.renewals()).toEqual([{ t: "renew", grant: `${GRANT}1` }]);
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs + 3_000);
    expect(f.closed).toEqual([W]);
  });

  it("a deadline before signing falls back to the fixed life; one past the protocol's 270 s is capped", async () => {
    const early = fixture({ deadline: -1_000 });
    await opened(early);
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs + 3_000);
    expect(early.closed).toEqual([W]);
    const late = fixture({ deadline: 60 * 60_000 });
    await opened(late, W2);
    await vi.advanceTimersByTimeAsync(270_000 + 2_000);
    expect(late.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(late.closed).toEqual([W2]);
  });

  it("never renews without a request since the last grant, and the idle socket closes as normal", async () => {
    const f = fixture();
    const socket = await opened(f);
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs);
    expect(f.grant).toHaveBeenCalledTimes(1);
    expect(socket.renewals()).toEqual([]);
    socket.drop(4001);
    expect(f.closed).toEqual([W]);
    // 4001 is not a failure: the next read dials again at once.
    await opened(f);
    expect(f.grant).toHaveBeenCalledTimes(2);
  });

  it("renews at most once per renewEveryMs, and only for a kept request", async () => {
    const f = fixture();
    const socket = await opened(f);
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: false });
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewEveryMs);
    expect(socket.renewals()).toEqual([]);
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("b"), keep: true });
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("c"), keep: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.renewals()).toEqual([{ t: "renew", grant: `${GRANT}1` }]);
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("d"), keep: true });
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewEveryMs - 1);
    expect(socket.renewals()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.renewals()).toEqual([{ t: "renew", grant: `${GRANT}1` }, { t: "renew", grant: `${GRANT}2` }]);
  });

  it("a refused renewal holds the workspace's next dial like a refused grant", async () => {
    const f = fixture();
    const socket = await opened(f);
    f.grant.mockRejectedValueOnce(refusal(409, "worker_update_required"));
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewEveryMs);
    void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.grant).toHaveBeenCalledTimes(2);
    socket.drop(4001);
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    expect(f.grant).toHaveBeenCalledTimes(2);
  });

  it("a refused renewal retries on its own schedule, never once per read, and a passing renewal clears the hold", async () => {
    const f = fixture();
    const socket = await opened(f);
    f.grant.mockRejectedValueOnce(refusal(429, "rate_limited"));
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewEveryMs);
    for (let i = 0; i < 100; i++) void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read(`r${i}`), keep: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.grant).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.grant).toHaveBeenCalledTimes(3);
    expect(socket.renewals()).toEqual([{ t: "renew", grant: `${GRANT}1` }]);
    socket.drop(4001);
    await opened(f);
    expect(f.grant).toHaveBeenCalledTimes(4);
  });

  it("a renewal refused on every retry gives up once and holds the next dial once", async () => {
    const f = fixture();
    const socket = await opened(f);
    f.grant.mockRejectedValue(refusal(503));
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewEveryMs);
    for (let second = 0; second < 25; second++) {
      void f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read(`r${second}`), keep: true });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(f.grant).toHaveBeenCalledTimes(4);
    expect(f.logs.filter(line => line.startsWith("hold "))).toHaveLength(1);
    socket.drop(4001);
    f.grant.mockReset(); f.grant.mockResolvedValue(reply(9));
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: true, instanceId: INSTANCE });
  });

  it("a request close to an unrenewed deadline goes over the relay", async () => {
    const f = fixture();
    const socket = await opened(f);
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs - 5_000);
    await expect(f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true })).resolves.toEqual({ relay: "expiring" });
    expect(socket.requests()).toEqual([]);
  });
});

describe("github.prRead (direct-github-v1)", () => {
  const params: DirectGithubPrReadParams = { prNumber: 7, parts: ["status", "commits"], expected: { repositoryId: "42", branch: "feature/a" } };
  const sentGithub = (socket: FakeSocket) => socket.sent.map(raw => JSON.parse(raw)).filter(frame => frame.op === DIRECT_GITHUB_PR_OPERATION);
  const answer = (socket: FakeSocket, result: unknown) => {
    const [frame] = sentGithub(socket).slice(-1);
    socket.message({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: frame.id, op: DIRECT_GITHUB_PR_OPERATION, result });
  };

  it("on a socket whose ENGINE_READY listed the capability, sends one read and returns the worker's result", async () => {
    const f = fixture({ capabilities: ["direct-reads-v1", DIRECT_GITHUB_CAPABILITY] });
    const socket = await opened(f);
    const pending = f.reads.github(W, params);
    expect(sentGithub(socket)).toEqual([expect.objectContaining({ type: "WORKSPACE_REQUEST", op: DIRECT_GITHUB_PR_OPERATION, params })]);
    answer(socket, { answered: true });
    await expect(pending).resolves.toEqual({ result: { answered: true } });
    // Review alone never renews the socket: a GitHub read is not kept.
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewEveryMs);
    expect(socket.renewals()).toEqual([]);
  });

  it("an older worker (no capability) is never sent the operation, and no socket is dialled for it", async () => {
    const f = fixture();
    const socket = await opened(f);
    await expect(f.reads.github(W, params)).resolves.toBeNull();
    expect(sentGithub(socket)).toEqual([]);
    await expect(f.reads.github(W2, params)).resolves.toBeNull();
    expect(f.grant).toHaveBeenCalledTimes(1);
  });

  it("a refusal, an error or a silent worker answers null; a late reply is not delivered", async () => {
    const f = fixture({ capabilities: [DIRECT_GITHUB_CAPABILITY] });
    const socket = await opened(f);
    const refused = f.reads.github(W, params);
    const [first] = sentGithub(socket);
    socket.message({ type: "WORKSPACE_ERROR", requestId: first.id, op: DIRECT_GITHUB_PR_OPERATION, code: DIRECT_READ_REFUSED_CODE, message: "no" });
    await expect(refused).resolves.toBeNull();
    const failed = f.reads.github(W, params);
    socket.message({ type: "WORKSPACE_ERROR", requestId: sentGithub(socket)[1].id, op: DIRECT_GITHUB_PR_OPERATION, code: "GITHUB_API_ERROR", message: "x" });
    await expect(failed).resolves.toBeNull();
    const silent = f.reads.github(W, params, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(silent).resolves.toBeNull();
    answer(socket, { late: true });
    expect(f.logs.join("\n")).not.toContain("late");
  });

  it("an expiring socket is not used or retired by a GitHub read: the renderer's next file read retires it", async () => {
    const f = fixture({ capabilities: [DIRECT_GITHUB_CAPABILITY] });
    const socket = await opened(f);
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs - 4_000);
    await expect(f.reads.github(W, params)).resolves.toBeNull();
    expect(sentGithub(socket)).toEqual([]);
    expect(socket.closed).toEqual([]);
    await expect(f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true })).resolves.toEqual({ relay: "expiring" });
  });

  it("on a socket with a granted deadline, a GitHub read goes to the VM until that deadline nears, not 60 s", async () => {
    const f = fixture({ capabilities: [DIRECT_GITHUB_CAPABILITY], deadline: 270_000 });
    const socket = await opened(f);
    await vi.advanceTimersByTimeAsync(120_000);
    const pending = f.reads.github(W, params);
    expect(sentGithub(socket)).toHaveLength(1);
    answer(socket, { later: true });
    await expect(pending).resolves.toEqual({ result: { later: true } });
    await vi.advanceTimersByTimeAsync(270_000 - 4_000 - 120_000);
    await expect(f.reads.github(W, params)).resolves.toBeNull();
    expect(sentGithub(socket)).toHaveLength(1);
  });

  it("an invalid request is not sent", async () => {
    const f = fixture({ capabilities: [DIRECT_GITHUB_CAPABILITY] });
    const socket = await opened(f);
    await expect(f.reads.github(W, { ...params, parts: [] } as never)).resolves.toBeNull();
    expect(sentGithub(socket)).toEqual([]);
  });

  it("each workspace's socket answers only its own reads, and an account switch (reset) ends them", async () => {
    const f = fixture({ capabilities: [DIRECT_GITHUB_CAPABILITY] });
    const a = await opened(f, W);
    const b = await opened(f, W2);
    const fromA = f.reads.github(W, params), fromB = f.reads.github(W2, params);
    expect(sentGithub(a)).toHaveLength(1);
    expect(sentGithub(b)).toHaveLength(1);
    answer(b, { owner: "b" }); answer(a, { owner: "a" });
    await expect(fromA).resolves.toEqual({ result: { owner: "a" } });
    await expect(fromB).resolves.toEqual({ result: { owner: "b" } });
    const pending = f.reads.github(W, params);
    f.reads.reset();
    await expect(pending).resolves.toBeNull();
    await expect(f.reads.github(W, params)).resolves.toBeNull();
  });

  it("counts answered GitHub reads in the census line", async () => {
    const f = fixture({ capabilities: [DIRECT_GITHUB_CAPABILITY] });
    const socket = await opened(f);
    const pending = f.reads.github(W, params);
    answer(socket, {});
    await pending;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.logs.find(line => line.startsWith("direct="))).toMatch(/ github=1 hops=vm:1\/0\/0$/);
  });

  // R11-3: where a cloud PR read spends its time (the VM, the control-plane document re-read, the Mac's GitHub query)
  // was not in any log.
  it("times each hop of a cloud PR read in the census line: count, average and longest milliseconds", async () => {
    const f = fixture({ capabilities: [DIRECT_GITHUB_CAPABILITY] });
    const socket = await opened(f);
    const answered = f.reads.github(W, params);
    await vi.advanceTimersByTimeAsync(1_200);
    answer(socket, {});
    await answered;
    const silent = f.reads.github(W, params, 8_000);
    await vi.advanceTimersByTimeAsync(8_000);
    await silent;
    f.reads.hop("document", 400);
    f.reads.hop("github", 3_000);
    f.reads.hop("github", 14_800);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.logs.find(line => line.startsWith("direct="))).toMatch(
      / github=1 hops=vm:1\/1200\/1200,vm_miss:1\/8000\/8000,document:1\/400\/400,github:2\/8900\/14800$/);
  });

  it("a VM read never sent (an older worker) is not timed", async () => {
    const f = fixture();
    await opened(f);
    await expect(f.reads.github(W, params)).resolves.toBeNull();
    f.reads.hop("github", 15_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.logs.filter(line => line.startsWith("direct="))).toEqual([expect.stringMatching(/ hops=github:1\/15000\/15000$/)]);
  });
});

describe("deadline", () => {
  it("main ends a socket past its deadline whose close never arrived, and the next dial opens a new one", async () => {
    const f = fixture();
    const socket = await opened(f);
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs + 5_000);
    expect(socket.terminated).toBe(true);
    expect(f.closed).toEqual([W]);
    await opened(f);
    expect(f.grant).toHaveBeenCalledTimes(2);
  });

  it("an expiring socket is retired at once: a dial opens a new one while its own requests finish", async () => {
    const f = fixture();
    const socket = await opened(f);
    const early = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("early"), keep: false });
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs - 5_000);
    await expect(f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("late"), keep: true })).resolves.toEqual({ relay: "expiring" });
    const next = await f.reads.dial({ workspaceId: W, revision: "1" });
    expect(next).toEqual({ open: true, instanceId: INSTANCE });
    expect(f.sockets).toHaveLength(2);
    socket.message({ type: "WORKSPACE_RESPONSE", requestId: "early", result: {} });
    await expect(early).resolves.toMatchObject({ frame: { requestId: "early" } });
    // The retired socket's own close never reports the new one closed.
    socket.drop(4001);
    expect(f.closed).toEqual([]);
  });
});

describe("census", () => {
  it("logs one line a minute while anything happened, with codes and counts only", async () => {
    const f = fixture();
    const socket = await opened(f);
    const a = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
    socket.message({ type: "WORKSPACE_RESPONSE", requestId: "a", result: {} });
    await a;
    const b = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("b"), keep: true });
    socket.message({ type: "WORKSPACE_ERROR", requestId: "b", code: DIRECT_READ_REFUSED_CODE, message: "relay" });
    await b;
    f.reads.relayed(3);
    socket.drop(4001);
    f.grant.mockRejectedValueOnce(refusal(409, "direct_reads_unavailable"));
    await f.reads.dial({ workspaceId: W2, revision: "1" });
    await vi.advanceTimersByTimeAsync(60_000);
    const lines = f.logs.filter(line => line.startsWith("direct="));
    expect(lines).toEqual(["direct=1 relay=3 refused=1 grants=1 grant_refused=direct_reads_unavailable:1 closes=4001:1"]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.logs.filter(line => line.startsWith("direct="))).toHaveLength(1);
    expect(f.logs.join("\n")).not.toMatch(new RegExp(`${PORT_AUTH}|${GRANT}|${W}|${W2}|a\\.ts`));
  });
});

describe("reset", () => {
  it("also ends a retired socket still finishing its own reads", async () => {
    const f = fixture();
    const socket = await opened(f);
    const early = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("early"), keep: false });
    await vi.advanceTimersByTimeAsync(READ_LIMITS.renewMs - 5_000);
    await expect(f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("late"), keep: true })).resolves.toEqual({ relay: "expiring" });
    f.reads.reset();
    expect(socket.closed).toEqual([1000]);
    await expect(early).resolves.toEqual({ relay: "closed" });
  });

  it("closes every socket, resends its requests and forgets every hold", async () => {
    const f = fixture();
    const socket = await opened(f);
    const a = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: read("a"), keep: true });
    f.grant.mockRejectedValueOnce(refusal(429, "rate_limited"));
    await f.reads.dial({ workspaceId: W2, revision: "1" });
    f.reads.reset();
    await expect(a).resolves.toEqual({ relay: "closed" });
    expect(socket.closed).toEqual([1000]);
    await opened(f, W2);
  });
});

it("uses a separate Design socket and pins the workspace and allowed operations", async () => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1"] });
  const socket = await opened(f);
  expect(socket.protocol).toBe("zeros.worker.design.v1");
  expect(socket.url).toMatch(/\/v2\/worker\/design$/);
  const params = { workspaceId: W, repository: "user/repo", directory: "Design", directoryId: "design_main", frameId: "home" };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.source.read", params };
  const options = { workspaceId: W, instanceId: INSTANCE, keep: true };
  for (const invalid of [read(W2), { ...frame, params: { ...params, workspaceId: W2 } },
    { ...frame, op: "design.preview.catalog", params: { workspaceId: W, repository: params.repository } }])
    expect(await f.reads.request({ ...options, frame: invalid })).toEqual({ relay: "invalid" });
  const pending = f.reads.request({ ...options, frame });
  expect(socket.requests()).toEqual([frame]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  expect(socket.sent.map(raw => JSON.parse(raw)).at(-1)).toEqual({ type: "DESIGN_CANCEL", id: W2 });
  await pending;
  f.reads.dispose();
});

it("passes a held Design dial only on the Design tab's explicit Retry, never for reads", async () => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1"] });
  f.grant.mockRejectedValueOnce(refusal(503)).mockRejectedValueOnce(refusal(409, "cloud_workspace_not_running"));
  await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false, again: 500 });
  await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false, again: 500 });
  expect(f.grant).toHaveBeenCalledTimes(1);
  await expect(f.reads.dial({ workspaceId: W, revision: "1", retry: true })).resolves.toEqual({ open: false });
  await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: false });
  expect(f.grant).toHaveBeenCalledTimes(2);
  await expect(f.reads.dial({ workspaceId: W, revision: "1", retry: true })).resolves.toEqual({ open: true, instanceId: INSTANCE });
  expect(f.grant).toHaveBeenCalledTimes(3);
  f.reads.dispose();
  const reads = fixture();
  reads.grant.mockRejectedValueOnce(refusal(503));
  await reads.reads.dial({ workspaceId: W, revision: "1" });
  await expect(reads.reads.dial({ workspaceId: W, revision: "1", retry: true })).resolves.toEqual({ open: false });
  expect(reads.grant).toHaveBeenCalledTimes(1);
  reads.reads.dispose();
});

describe("a Design socket whose line broke", () => {
  const design = () => { const f = fixture({ design: true, capabilities: ["direct-design-v1"] }); return { ...f, dial: () => f.reads.dial({ workspaceId: W, revision: "1" }) as Promise<{ open: boolean; again?: number }> }; };

  it("is dialled again soon and says when, while a read goes over the relay for a minute", async () => {
    const f = design(), minted = f.grant.getMockImplementation()!;
    (await opened(f)).drop();
    expect(await f.dial()).toEqual({ open: false, again: 500 });
    f.grant.mockRejectedValue(new TypeError("fetch failed"));
    const waits: unknown[] = [];
    for (let away = 0; away < 6; away++) { await vi.advanceTimersByTimeAsync(4_000); waits.push((await f.dial()).again); }
    expect(waits).toEqual([1_000, 2_000, 4_000, 4_000, 4_000, 4_000]);
    f.grant.mockImplementation(minted);
    await vi.advanceTimersByTimeAsync(4_000);
    await opened(f);
    f.reads.dispose();
    const reads = fixture();
    (await opened(reads)).drop();
    expect(await reads.reads.dial({ workspaceId: W, revision: "1" })).toEqual({ open: false });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(await reads.reads.dial({ workspaceId: W, revision: "1" })).toEqual({ open: false });
    reads.reads.dispose();
  });

  it("never asks for more grants than a device gets in a minute, also when the VM breaks each socket off", async () => {
    const f = design();
    for (let at = 0; at < 600; at++) {
      if ((await f.dial()).open) f.sockets.at(-1)!.drop();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(f.grant.mock.calls.length).toBeGreaterThan(6);
    expect(f.grant.mock.calls.length).toBeLessThan(12);
    f.reads.dispose();
  });

  it("starts anew with the shortest wait once the VM has answered", async () => {
    const f = design();
    for (const again of [500, 1_000, 2_000]) {
      (await opened(f)).drop();
      expect((await f.dial()).again).toBe(again);
      await vi.advanceTimersByTimeAsync(again);
    }
    const socket = await opened(f), params = { workspaceId: W, repository: "user/repo", directory: "Design", directoryId: "design_main", frameId: "home" };
    const asked = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: { type: "WORKSPACE_REQUEST", id: W2, op: "design.source.read", params }, keep: true });
    socket.message({ type: "WORKSPACE_RESPONSE", requestId: W2, result: {} });
    await asked;
    socket.drop();
    expect((await f.dial()).again).toBe(500);
    f.reads.dispose();
  });

  it.each([[401, "session_revoked"], [404, "not_found"], [409, "worker_update_required"], [429, "rate_limited"]])("waits as before after a %i %s, and says nothing of another try", async (status, code) => {
    const f = design();
    f.grant.mockRejectedValue(refusal(status, code));
    expect(await f.dial()).toEqual({ open: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await f.dial()).toEqual({ open: false });
    expect(f.grant).toHaveBeenCalledTimes(1);
    f.reads.dispose();
  });
});

it("requires the Design capability and never renews an idle Design socket", async () => {
  const old = fixture({ design: true });
  expect(await old.reads.dial({ workspaceId: W })).toEqual({ open: false });
  expect(old.sockets[0]!.requests()).toEqual([]);
  old.reads.dispose();
  const f = fixture({ design: true, capabilities: ["direct-design-v1"] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo", directory: "Design", directoryId: "design_main", frameId: "home" };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.source.read", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, frame, keep: true });
  socket.message({ type: "WORKSPACE_RESPONSE", requestId: W2, result: { revision: "a".repeat(64), source: "private" } });
  await pending;
  await vi.advanceTimersByTimeAsync(45_000);
  expect(f.grant).toHaveBeenCalledTimes(1);
  expect(socket.renewals()).toEqual([]);
  expect(f.logs.join(" ")).not.toContain("private");
  f.reads.dispose();
});

it("replaces a nearly expired Design link before dispatch and discards links from another generation", async () => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1"] });
  const socket = await opened(f);
  await vi.advanceTimersByTimeAsync(56_000);
  const fresh = await opened(f);
  expect(fresh).not.toBe(socket);
  expect(socket.closed).toContain(1000);
  await f.reads.dial({ workspaceId: W, revision: "2" });
  expect(fresh.closed).toContain(1000);
  expect(f.grant).toHaveBeenCalledTimes(3);
  f.reads.dispose();
});

it.each([false, true])("negotiates geometry only on capable Design sockets (canvas=%s)", async canvas => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    ...(canvas ? ["direct-design-canvas-v1"] : [])] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo" };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.preview.catalog", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
  expect(socket.requests()).toEqual([{ ...frame, params: canvas ? { ...params, canvas: true } : params }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  f.reads.dispose();
});

it("opts in to thumbnail sheets only on a capable connection", async () => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    "direct-design-canvas-v1", "direct-design-sheet-v1"] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo" };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.preview.catalog", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
  expect(socket.requests()).toEqual([{ ...frame, params: { ...params, canvas: true, sheets: true } }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  f.reads.dispose();
});

it("does not forward sheets or their smaller tier to a canvas-only worker", async () => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1", "direct-design-canvas-v1"] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo", directory: "Design", directoryId: "design_one",
    revision: "a".repeat(64), maxDimension: 32 };
  for (const request of [
    { op: "design.preview.sheet", params: { ...params, items: [{ frameId: "one" }, { frameId: "two" }] } },
    { op: "design.preview.render", params: { ...params, frameId: "one" } },
  ]) {
    const frame = { type: "WORKSPACE_REQUEST", id: W2, ...request };
    const reply = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
    expect(socket.requests()).toEqual([]);
    expect(await reply).toEqual({ relay: "invalid" });
  }
  f.reads.dispose();
});

it.each([false, true])("negotiates layer editing separately from viewing (layers=%s)", async layers => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    "direct-design-canvas-v1", ...(layers ? ["direct-design-layers-v1"] : [])] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo" };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.preview.catalog", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
  expect(socket.requests()).toEqual([{ ...frame, params: { ...params, canvas: true, ...(layers ? { layers: true } : {}) } }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  if (!layers) {
    const edit = { ...frame, op: "design.layers.apply", params: { ...params, directory: "Design",
      directoryId: "design_one", frameId: "home", nodeId: "heading", expectedRevision: "a".repeat(64),
      revision: "b".repeat(64), patch: { text: "New" } } };
    const result = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame: edit });
    expect(socket.requests()).toHaveLength(1);
    expect(await result).toEqual({ relay: "invalid" });
  }
  f.reads.dispose();
});

it.each([false, true])("only opts into measured layer responses with a compatible VM (layout=%s)", async layout => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    "direct-design-canvas-v1", "direct-design-layers-v1", ...(layout ? ["direct-design-layout-v1"] : [])] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo", directory: "Design",
    directoryId: "design_one", frameId: "home", revision: "a".repeat(64) };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.layers.read", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
  expect(socket.requests()).toEqual([{ ...frame, params: { ...params, ...(layout ? { layout: true } : {}) } }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  if (!layout) {
    const edit = { ...frame, op: "design.layers.apply", params: { ...params, nodeId: "heading",
      expectedRevision: "b".repeat(64), patch: { move: { x: 7, y: 3 } } } };
    expect(await f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame: edit })).toEqual({ relay: "invalid" });
    expect(socket.requests()).toHaveLength(1);
  }
  f.reads.dispose();
});

it.each([false, true])("gates inspector tools and conflict reads on the connected VM (tools=%s)", async tools => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    "direct-design-canvas-v1", "direct-design-layers-v1", "direct-design-layout-v1", ...(tools ? ["direct-design-tools-v1"] : [])] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo" };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.preview.catalog", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
  expect(socket.requests()).toEqual([{ ...frame, params: { ...params, canvas: true, layers: true, ...(tools ? { tools: true } : {}) } }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  if (!tools) {
    const edit = { ...frame, op: "design.layers.apply", params: { ...params, directory: "Design", directoryId: "design_one",
      frameId: "home", nodeId: "heading", expectedRevision: "a".repeat(64), revision: "b".repeat(64),
      patch: { transfer: { parentId: "root" } } } };
    expect(await f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame: edit })).toEqual({ relay: "invalid" });
    expect(socket.requests()).toHaveLength(1);
  }
  f.reads.dispose();
});

it.each([true, 2, 3] as const)("requests only the supported layer encoding (tools=%s)", async tools => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    "direct-design-canvas-v1", "direct-design-layers-v1", "direct-design-layout-v1", "direct-design-tools-v1",
    ...(tools === 3 ? ["direct-design-tools-v2", "direct-design-tools-v3"] : tools === 2 ? ["direct-design-tools-v2"] : [])] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo", directory: "Design",
    directoryId: "design_one", frameId: "home", revision: "a".repeat(64) };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.layers.read", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
  expect(socket.requests()).toEqual([{ ...frame, params: { ...params, layout: true, tools } }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  f.reads.dispose();
});

it.each([false, true])("negotiates page editing on the current Design socket (board=%s)", async board => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    "direct-design-canvas-v1", "direct-design-layers-v1", ...(board ? ["direct-design-board-v1"] : [])] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo" };
  const frame = { type: "WORKSPACE_REQUEST", id: W2, op: "design.preview.catalog", params };
  const pending = f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame });
  expect(socket.requests()).toEqual([{ ...frame, params: { ...params, canvas: true, layers: true, ...(board ? { board } : {}) } }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  const target = { ...params, directory: "Design", directoryId: "design_one", pageId: "home", revision: "a".repeat(64) };
  if (!board) {
    for (const request of [
      { ...frame, op: "design.canvas.apply", params: { ...target, action: { kind: "remove", id: "note" } } },
      { ...frame, op: "design.preview.live", params: { ...target, itemId: "demo", url: "http://localhost:5173/" } },
    ]) {
      expect(await f.reads.request({ workspaceId: W, instanceId: INSTANCE, keep: true, frame: request })).toEqual({ relay: "invalid" });
    }
    expect(socket.requests()).toHaveLength(1);
  }
  f.reads.dispose();
});

it.each([false, true])("negotiates interaction without sending unsupported live commands (interactive=%s)", async interactive => {
  const f = fixture({ design: true, capabilities: ["direct-design-v1", "direct-design-preview-v1",
    "direct-design-canvas-v1", "direct-design-layers-v1", "direct-design-board-v1",
    ...(interactive ? ["direct-design-interaction-v1"] : [])] });
  const socket = await opened(f);
  const params = { workspaceId: W, repository: "user/repo" };
  const catalog = { type: "WORKSPACE_REQUEST", id: W2, op: "design.preview.catalog", params };
  const input = { workspaceId: W, instanceId: INSTANCE, keep: true };
  const pending = f.reads.request({ ...input, frame: catalog });
  expect(socket.requests()).toEqual([{ ...catalog, params: { ...params, canvas: true, layers: true, board: true,
    ...(interactive ? { interaction: true } : {}) } }]);
  f.reads.cancel({ workspaceId: W, id: W2 });
  await pending;
  const frame = { ...catalog, op: "design.preview.live", params: { ...params, directory: "Design", directoryId: "design_one",
    pageId: "home", revision: "a".repeat(64), itemId: "site", url: "http://localhost:5173/", input: { kind: "open" } } };
  const live = f.reads.request({ ...input, frame });
  if (interactive) {
    expect(socket.requests().at(-1)).toEqual(frame);
    f.reads.cancel({ workspaceId: W, id: W2 });
    await live;
  } else {
    expect(await live).toEqual({ relay: "invalid" });
    expect(socket.requests()).toHaveLength(1);
  }
  f.reads.dispose();
});

describe("the desktop Design engine on a Design socket (direct-design-engine-v1)", () => {
  const KEY = `cloud://11111111-1111-4111-8111-111111111111/${W}`;
  const ENGINE = ["direct-design-v1", "direct-design-engine-v1", "design.catalog.read.v1", "design.preparation.v1", "not-a-design-capability"];
  const engineFrame = (op = "design.snapshot", workspaceId = KEY, id = W2) => ({ type: "DESIGN_ENGINE_REQUEST", id, op, params: { workspaceId } });

  it("reports the VM's Design capabilities with the dial, and none without the feature", async () => {
    const f = fixture({ design: true, capabilities: ENGINE });
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: true, instanceId: INSTANCE,
      engine: ["design.catalog.read.v1", "design.preparation.v1"] });
    // The open socket answers again with the same list.
    await expect(f.reads.dial({ workspaceId: W, revision: "1" })).resolves.toMatchObject({ engine: ["design.catalog.read.v1", "design.preparation.v1"] });
    f.reads.dispose();
    const old = fixture({ design: true, capabilities: ["direct-design-v1", "design.catalog.read.v1"] });
    await expect(old.reads.dial({ workspaceId: W, revision: "1" })).resolves.toEqual({ open: true, instanceId: INSTANCE });
    expect(await old.reads.request({ workspaceId: W, instanceId: INSTANCE, frame: engineFrame(), keep: true })).toEqual({ relay: "invalid" });
    expect(old.sockets[0]!.sent).toEqual([]);
    old.reads.dispose();
  });

  it("sends only this workspace's engine requests and settles them with the engine's reply or error", async () => {
    const f = fixture({ design: true, capabilities: ENGINE });
    await f.reads.dial({ workspaceId: W, revision: "1" });
    const socket = f.sockets.at(-1)!;
    const options = { workspaceId: W, instanceId: INSTANCE, keep: true };
    const other = `cloud://11111111-1111-4111-8111-111111111111/${W2}`;
    for (const invalid of [engineFrame("design.snapshot", other), engineFrame("git.status"), engineFrame("design.snapshot", "/repo"),
      { ...engineFrame(), extra: true }])
      expect(await f.reads.request({ ...options, frame: invalid })).toEqual({ relay: "invalid" });
    expect(await f.reads.request({ ...options, instanceId: "instance-2", frame: engineFrame() })).toEqual({ relay: "instance" });
    const pending = f.reads.request({ ...options, frame: engineFrame() });
    expect(socket.sent.map(raw => JSON.parse(raw))).toEqual([engineFrame()]);
    socket.message({ type: "DESIGN_ENGINE_RESPONSE", requestId: W2, result: { snapshot: null } });
    await expect(pending).resolves.toEqual({ frame: { type: "DESIGN_ENGINE_RESPONSE", requestId: W2, result: { snapshot: null } } });
    const failed = f.reads.request({ ...options, frame: engineFrame("design.frame.create") });
    socket.message({ type: "DESIGN_ENGINE_ERROR", requestId: W2, code: "VALIDATION_FAILED", message: "No." });
    await expect(failed).resolves.toMatchObject({ frame: { type: "DESIGN_ENGINE_ERROR", code: "VALIDATION_FAILED" } });
    f.reads.dispose();
  });

  it("admits a large edit up to the engine's request limit, and cancels on the socket", async () => {
    const f = fixture({ design: true, capabilities: ENGINE });
    await f.reads.dial({ workspaceId: W, revision: "1" });
    const socket = f.sockets.at(-1)!;
    const options = { workspaceId: W, instanceId: INSTANCE, keep: true };
    const large = { ...engineFrame("design.node.html"), params: { workspaceId: KEY, html: "x".repeat(3 * 1024 * 1024) } };
    const pending = f.reads.request({ ...options, frame: large });
    expect(socket.sent).toHaveLength(1);
    f.reads.cancel({ workspaceId: W, id: W2 });
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "DESIGN_CANCEL", id: W2 });
    await expect(pending).resolves.toEqual({ relay: "closed" });
    const tooLarge = { ...large, params: { workspaceId: KEY, html: "x".repeat(9 * 1024 * 1024) } };
    expect(await f.reads.request({ ...options, frame: tooLarge })).toEqual({ relay: "invalid" });
    f.reads.dispose();
  });
});
