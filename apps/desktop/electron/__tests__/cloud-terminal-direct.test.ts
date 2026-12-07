import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TERMINAL_BRIDGE_PATH, TERMINAL_BRIDGE_PROTOCOL, TERMINAL_LIMITS } from "@zeros/protocol/cloud-v2-terminal";
import { DIRECT_TERMINAL_OPEN_BUDGET_MS, DirectTerminals, terminalGrantReason, type TerminalSocket } from "../cloud-terminal/direct";

const W = "22222222-2222-4222-8222-222222222222", W2 = "33333333-3333-4333-8333-333333333333";
const PORT_AUTH = "port-auth-secret-0123456789", GRANT = "grant.secret.value";
/** A grant as the control plane mints it: accepted for 60 s after signing; with `deadline` (direct-grant-life-v1), its
 * socket closes that long after signing. `skew`: the control plane's clock less this Mac's. */
type Life = { deadline?: number; skew?: number };
const reply = (n = 0, life: Life = {}) => {
  const signed = Date.now() + (life.skew ?? 0);
  return { url: "https://worker-abc.example.test/", portAuth: `${PORT_AUTH}${n}`, grant: `${GRANT}${n}`, expiresAt: new Date(signed + 60_000).toISOString(),
    ...(life.deadline !== undefined ? { deadlineAt: new Date(signed + life.deadline).toISOString() } : {}) };
};
const refusal = (status: number, code: string) => Object.assign(new Error(`refused ${code}`), { status, code });

class FakeSocket implements TerminalSocket {
  readyState = 0;
  sent: string[] = [];
  closed: number[] = [];
  terminated = false;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  constructor(readonly url: string, readonly protocol: string, readonly headers: Record<string, string>) {}
  on(event: string, listener: (...args: any[]) => void) { this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]); return this; }
  emit(event: string, ...args: unknown[]) { for (const listener of this.listeners.get(event) ?? []) listener(...args); }
  open() { this.readyState = 1; this.emit("open"); }
  drop(code = 1006) { this.readyState = 3; this.emit("close", code); }
  send(data: string) { this.sent.push(data); }
  close(code?: number) { this.closed.push(code ?? 1000); this.readyState = 3; }
  terminate() { this.terminated = true; this.readyState = 3; }
  pings = 0;
  /** A socket whose TCP path died answers nothing, and closes only at the worker's deadline. */
  answers = true;
  ping() { this.pings++; if (this.answers) queueMicrotask(() => this.emit("pong")); }
}

function fixture(options: { autoOpen?: boolean; network?: { up: boolean } } & Life = {}) {
  const sockets: FakeSocket[] = [];
  let mints = 0;
  const grant = vi.fn(async (_workspaceId: string) => reply(mints++, options));
  const frames: Array<{ workspaceId: string; frame: Record<string, unknown> }> = [];
  const reconnected: string[] = [], census: string[] = [], logs: string[] = [];
  const direct = new DirectTerminals({
    grant,
    dial: (url, protocol, headers) => {
      const socket = new FakeSocket(url, protocol, headers);
      sockets.push(socket);
      if (options.autoOpen !== false) queueMicrotask(() => socket.open());
      return socket;
    },
    frame: (workspaceId, frame) => frames.push({ workspaceId, frame }),
    reconnected: workspaceId => reconnected.push(workspaceId),
    census: outcome => census.push(outcome),
    log: line => logs.push(line),
    ...(options.network ? { online: () => options.network!.up } : {}),
  });
  return { direct, grant, sockets, frames, reconnected, census, logs };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("transport choice", () => {
  it("opens direct when the grant mints and the socket opens, dialing the worker's terminal path", async () => {
    const f = fixture();
    await expect(f.direct.open({ workspaceId: W, sessionId: "t1" })).resolves.toEqual({ direct: true });
    expect(f.grant).toHaveBeenCalledWith(W);
    const [socket] = f.sockets;
    expect(new URL(socket!.url)).toMatchObject({ protocol: "wss:", host: "worker-abc.example.test", pathname: TERMINAL_BRIDGE_PATH, search: "" });
    expect(socket!.protocol).toBe(TERMINAL_BRIDGE_PROTOCOL);
    expect(socket!.headers).toEqual({ Cookie: `_port_auth=${PORT_AUTH}0`, "X-Zeros-Worker-Auth": `${GRANT}0` });
    expect(f.census).toEqual(["direct"]);
  });

  it.each([
    [404, "not_found", "route_missing"],
    [409, "direct_terminals_unavailable", "workspace_unsupported"],
    [409, "worker_update_required", "update_required"],
    [409, "cloud_workspace_not_running", "not_running"],
    [403, "mac_not_connected", "not_connected"],
    [401, "session_revoked", "signed_out"],
    [409, "device_registration_changed", "device_changed"],
    [429, "rate_limited", "rate_limited"],
    [503, "cloud_workspace_unavailable", "workspace_unavailable"],
    [500, "internal", "grant_failed"],
  ])("uses the relay on a %i %s refusal", async (status, code, reason) => {
    expect(terminalGrantReason(refusal(status, code))).toBe(reason);
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(status, code));
    await expect(f.direct.open({ workspaceId: W, sessionId: "t1" })).resolves.toEqual({ direct: false, reason });
    expect(f.sockets).toHaveLength(0);
    expect(f.census).toEqual([`relay.${reason}`]);
  });

  it("uses the relay when the socket does not open within the budget, and closes it", async () => {
    const f = fixture({ autoOpen: false });
    const opened = f.direct.open({ workspaceId: W, sessionId: "t1" });
    await vi.advanceTimersByTimeAsync(DIRECT_TERMINAL_OPEN_BUDGET_MS);
    await expect(opened).resolves.toEqual({ direct: false, reason: "dial_timeout" });
    expect(f.sockets[0]!.terminated).toBe(true);
  });

  it("uses the relay when the grant does not arrive within the budget", async () => {
    const f = fixture();
    f.grant.mockImplementationOnce(() => new Promise(() => {}));
    const opened = f.direct.open({ workspaceId: W, sessionId: "t1" });
    await vi.advanceTimersByTimeAsync(DIRECT_TERMINAL_OPEN_BUDGET_MS);
    await expect(opened).resolves.toEqual({ direct: false, reason: "dial_timeout" });
    expect(f.sockets).toHaveLength(0);
  });

  it("stops asking for this app run once the control plane has no route", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(404, "not_found"));
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await expect(f.direct.open({ workspaceId: W2, sessionId: "t2" })).resolves.toEqual({ direct: false, reason: "route_missing" });
    expect(f.grant).toHaveBeenCalledTimes(1);
  });

  it("does not ask again for an unsupported workspace until it changes", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(409, "direct_terminals_unavailable"));
    await f.direct.open({ workspaceId: W, sessionId: "t1", revision: "r1" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(f.direct.open({ workspaceId: W, sessionId: "t2", revision: "r1" })).resolves.toEqual({ direct: false, reason: "workspace_unsupported" });
    expect(f.grant).toHaveBeenCalledTimes(1);
    await expect(f.direct.open({ workspaceId: W, sessionId: "t3", revision: "r2" })).resolves.toEqual({ direct: true });
    expect(f.grant).toHaveBeenCalledTimes(2);
  });

  it("waits a minute before minting again after a passing refusal", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(409, "cloud_workspace_not_running"));
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    await expect(f.direct.open({ workspaceId: W, sessionId: "t2" })).resolves.toEqual({ direct: false, reason: "not_running" });
    expect(f.grant).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(f.direct.open({ workspaceId: W, sessionId: "t3" })).resolves.toEqual({ direct: true });
  });
});

describe("one socket per workspace", () => {
  it("mints once per minute per workspace however many terminals are open", async () => {
    const f = fixture();
    await Promise.all(["t1", "t2", "t3"].map(sessionId => f.direct.open({ workspaceId: W, sessionId })));
    expect(f.grant).toHaveBeenCalledTimes(1);
    expect(f.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(2);
    expect(JSON.parse(f.sockets[0]!.sent.at(-1)!)).toEqual({ t: "renew", grant: `${GRANT}1` });
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(3);
  });

  it("a grant with a 270 s deadline renews once under 60 s remain (210 s), not every minute", async () => {
    const f = fixture({ deadline: 270_000 });
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    await vi.advanceTimersByTimeAsync(210_000 - 1);
    expect(f.grant).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.grant).toHaveBeenCalledTimes(2);
    expect(JSON.parse(f.sockets[0]!.sent.at(-1)!)).toEqual({ t: "renew", grant: `${GRANT}1` });
    // The next renewal follows the new grant's deadline.
    await vi.advanceTimersByTimeAsync(210_000);
    expect(f.grant).toHaveBeenCalledTimes(3);
  });

  it.each([["40 s ahead", -40_000], ["40 s behind", 40_000], ["10 minutes ahead", -600_000]])(
    "this Mac's clock %s of the control plane's changes nothing: the schedule runs from receipt", async (_name, skew) => {
      for (const deadline of [undefined, 270_000]) {
        const f = fixture({ skew, ...(deadline ? { deadline } : {}) });
        await f.direct.open({ workspaceId: W, sessionId: "t1" });
        const renewAt = deadline ? deadline - 60_000 : TERMINAL_LIMITS.renewEveryMs;
        await vi.advanceTimersByTimeAsync(renewAt - 1);
        expect(f.grant).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.grant).toHaveBeenCalledTimes(2);
        f.direct.reset();
      }
    });

  it("without a deadline (an older control plane, or the flag off) it renews once a minute, as before", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(3);
  });

  it("a renewal that fails every retry is tried again at the next minute's tick", async () => {
    const f = fixture({ deadline: 270_000 });
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.grant.mockRejectedValue(refusal(503, "unavailable"));
    await vi.advanceTimersByTimeAsync(210_000 + 20_000);
    expect(f.grant).toHaveBeenCalledTimes(5);
    f.grant.mockImplementation(async () => reply(9));
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs - 20_000);
    expect(f.grant).toHaveBeenCalledTimes(6);
    expect(JSON.parse(f.sockets[0]!.sent.at(-1)!)).toEqual({ t: "renew", grant: `${GRANT}9` });
  });

  it("closes the socket with the last terminal and stops renewing", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    await f.direct.open({ workspaceId: W, sessionId: "t2" });
    f.direct.detach(W, "t1");
    expect(f.sockets[0]!.closed).toEqual([]);
    f.direct.detach(W, "t2");
    expect(f.sockets[0]!.closed).toEqual([1000]);
    await vi.advanceTimersByTimeAsync(5 * TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(1);
    expect(f.direct.isOpen(W)).toBe(false);
  });

  it("forwards only terminal frames for its own sessions, both ways", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    const socket = f.sockets[0]!;
    expect(f.direct.send(W, { type: "PTY_WRITE", id: "m1", sessionId: "t1", data: "ls\r" })).toBe(true);
    expect(f.direct.send(W, { type: "PTY_WRITE", id: "m2", sessionId: "other", data: "x" })).toBe(false);
    expect(f.direct.send(W, { type: "WORKSPACE_REQUEST", id: "m3", sessionId: "t1" })).toBe(false);
    expect(f.direct.send(W2, { type: "PTY_WRITE", id: "m4", sessionId: "t1", data: "x" })).toBe(false);
    expect(socket.sent.map(raw => JSON.parse(raw).id)).toEqual(["m1"]);
    socket.emit("message", JSON.stringify({ type: "PTY_DATA", sessionId: "t1", data: "out" }), false);
    socket.emit("message", JSON.stringify({ type: "PTY_DATA", sessionId: "other", data: "x" }), false);
    socket.emit("message", JSON.stringify({ type: "ENGINE_READY", sessionId: "t1" }), false);
    expect(f.frames).toEqual([{ workspaceId: W, frame: { type: "PTY_DATA", sessionId: "t1", data: "out" } }]);
  });
});

it("ends attached terminals as a lost host when everything resets", async () => {
  const f = fixture();
  await f.direct.open({ workspaceId: W, sessionId: "t1" });
  f.direct.reset();
  expect(f.sockets[0]!.closed).toEqual([1000]);
  expect(f.frames.map(entry => entry.frame)).toEqual([{ type: "PTY_EXIT", sessionId: "t1", exitCode: null, signal: null, reason: "host-lost" }]);
  await vi.advanceTimersByTimeAsync(5 * TERMINAL_LIMITS.renewEveryMs);
  expect(f.grant).toHaveBeenCalledTimes(1);
});

describe("review fixes", () => {
  it("never dials with a grant that arrives after the open budget", async () => {
    const f = fixture();
    f.grant.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(reply(9)), DIRECT_TERMINAL_OPEN_BUDGET_MS + 2_000)));
    const opened = f.direct.open({ workspaceId: W, sessionId: "t1" });
    await vi.advanceTimersByTimeAsync(DIRECT_TERMINAL_OPEN_BUDGET_MS);
    await expect(opened).resolves.toEqual({ direct: false, reason: "dial_timeout" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.sockets).toHaveLength(0);
  });

  it("treats a 404 after any grant succeeded as that workspace's refusal, not a missing route", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1", revision: "r1" });
    f.grant.mockRejectedValueOnce(refusal(404, "not_found"));
    f.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.frames.map(entry => entry.frame)).toEqual([{ type: "PTY_EXIT", sessionId: "t1", exitCode: null, signal: null, reason: "host-lost" }]);
    expect(f.logs).toContain("ended reason=workspace_gone");
    await expect(f.direct.open({ workspaceId: W2, sessionId: "t2" })).resolves.toEqual({ direct: true });
    await expect(f.direct.open({ workspaceId: W, sessionId: "t3", revision: "r1" })).resolves.toEqual({ direct: false, reason: "workspace_gone" });
  });

  it("keeps a 404 before any grant succeeded as a missing route", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(refusal(404, "not_found"));
    await expect(f.direct.open({ workspaceId: W, sessionId: "t1" })).resolves.toEqual({ direct: false, reason: "route_missing" });
  });

  it("retries a failed renewal at about 5, 10 and 20 seconds, then stops", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.grant.mockRejectedValue(refusal(503, "cloud_workspace_unavailable"));
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.grant).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.grant).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.grant).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs - 20_000 - 1);
    expect(f.grant).toHaveBeenCalledTimes(5);
    expect(f.logs.filter(line => line.startsWith("renew_retry"))).toEqual([
      "renew_retry attempt=1 reason=workspace_unavailable", "renew_retry attempt=2 reason=workspace_unavailable",
      "renew_retry attempt=3 reason=workspace_unavailable"]);
  });

  it("stops retrying a renewal once one succeeds, and renews on the socket", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.grant.mockRejectedValueOnce(new Error("network down"));
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs + 5_000);
    expect(f.grant).toHaveBeenCalledTimes(3);
    expect(f.sockets[0]!.sent.map(raw => JSON.parse(raw).t)).toEqual(["renew"]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.grant).toHaveBeenCalledTimes(3);
  });

  it("does not retry a permanently refused renewal, or one whose socket closed", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.grant.mockRejectedValueOnce(refusal(401, "session_revoked"));
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs + 30_000);
    expect(f.grant).toHaveBeenCalledTimes(2);
    f.grant.mockRejectedValueOnce(refusal(503, "cloud_workspace_unavailable"));
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs - 30_000);
    expect(f.grant).toHaveBeenCalledTimes(3);
    f.direct.detach(W, "t1");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.grant).toHaveBeenCalledTimes(3);
  });
});

describe("a dropped socket", () => {
  it("redials with a fresh grant and asks the terminals to reattach", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.grant).toHaveBeenCalledTimes(2);
    expect(f.sockets).toHaveLength(2);
    expect(f.reconnected).toEqual([W]);
    expect(f.direct.send(W, { type: "PTY_WRITE", id: "m1", sessionId: "t1", data: "x" })).toBe(true);
    expect(f.sockets[1]!.sent).toHaveLength(1);
  });

  it("ends its terminals as a lost host when the grant is now refused, and new terminals use the relay", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1", revision: "r1" });
    await f.direct.open({ workspaceId: W, sessionId: "t2", revision: "r1" });
    f.grant.mockRejectedValueOnce(refusal(409, "worker_update_required"));
    f.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.frames.map(entry => entry.frame)).toEqual([
      { type: "PTY_EXIT", sessionId: "t1", exitCode: null, signal: null, reason: "host-lost" },
      { type: "PTY_EXIT", sessionId: "t2", exitCode: null, signal: null, reason: "host-lost" },
    ]);
    await expect(f.direct.open({ workspaceId: W, sessionId: "t3", revision: "r1" })).resolves.toEqual({ direct: false, reason: "update_required" });
  });

  it("gives up after a bounded backoff", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.grant.mockRejectedValue(refusal(503, "cloud_workspace_unavailable"));
    f.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const calls = f.grant.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(8);
    expect(f.frames.map(entry => entry.frame)).toEqual([{ type: "PTY_EXIT", sessionId: "t1", exitCode: null, signal: null, reason: "host-lost" }]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(f.grant.mock.calls.length).toBe(calls);
  });

  it("starts a new terminal on the relay while it redials", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.sockets[0]!.drop();
    await expect(f.direct.open({ workspaceId: W, sessionId: "t2" })).resolves.toEqual({ direct: false, reason: "redialing" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.reconnected).toEqual([W]);
    expect(f.direct.send(W, { type: "PTY_WRITE", id: "m1", sessionId: "t2", data: "x" })).toBe(false);
  });

  it("does not redial once its terminals have detached", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.sockets[0]!.drop();
    f.direct.detach(W, "t1");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(f.grant).toHaveBeenCalledTimes(1);
  });
});

it("logs and counts only fixed reason codes", async () => {
  const f = fixture();
  await f.direct.open({ workspaceId: W, sessionId: "t1" });
  f.grant.mockRejectedValueOnce(refusal(409, "direct_terminals_unavailable"));
  f.sockets[0]!.drop();
  await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs * 2);
  const text = [...f.logs, ...f.census].join("\n");
  expect(text).not.toMatch(/secret|worker-abc|_port_auth|https?:|wss:/);
  for (const line of f.logs) expect(line).toMatch(/^[a-z_]+(?: [a-z_]+=[a-z0-9_.]+)*$/);
});

// Run 7: renew_refused at 06:44:14, network back at 06:44:15, but the redial waited for the dead socket to close (06:44:54).
describe("the network coming back", () => {
  it("redials within a few seconds of the network returning after a refused renewal", async () => {
    const network = { up: true };
    const f = fixture({ network });
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    const dead = f.sockets[0]!;
    network.up = false; dead.answers = false;
    f.grant.mockRejectedValue(new Error("network down"));
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs + 20_000);
    expect(f.logs).toContain("renew_refused reason=grant_failed");
    expect(dead.pings).toBe(0);
    network.up = true;
    f.grant.mockImplementation(async () => reply(9));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(dead.terminated).toBe(true);
    expect(f.sockets).toHaveLength(2);
    expect(f.reconnected).toEqual([W]);
    expect(f.direct.send(W, { type: "PTY_WRITE", id: "m1", sessionId: "t1", data: "x" })).toBe(true);
  });

  it("checks the socket when the Mac comes back online between renewals", async () => {
    const network = { up: true };
    const f = fixture({ network });
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    const dead = f.sockets[0]!;
    network.up = false; dead.answers = false;
    await vi.advanceTimersByTimeAsync(10_000);
    network.up = true;
    await vi.advanceTimersByTimeAsync(7_000);
    expect(f.sockets).toHaveLength(2);
    expect(f.reconnected).toEqual([W]);
  });

  it("keeps a socket that still answers, and renews it at once after a refused renewal", async () => {
    const network = { up: true };
    const f = fixture({ network });
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    network.up = false;
    f.grant.mockRejectedValue(new Error("network down"));
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs + 20_000);
    network.up = true;
    f.grant.mockImplementation(async () => reply(9));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.sockets).toHaveLength(1);
    expect(f.sockets[0]!.terminated).toBe(false);
    expect(f.sockets[0]!.sent.map(raw => JSON.parse(raw).t)).toEqual(["renew"]);
    // Healthy again: no further pings or mints until the next renewal.
    const pings = f.sockets[0]!.pings, mints = f.grant.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.sockets[0]!.pings).toBe(pings);
    expect(f.grant.mock.calls.length).toBe(mints);
  });

  it("stops checking once the workspace's last terminal detaches", async () => {
    const network = { up: true };
    const f = fixture({ network });
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.direct.detach(W, "t1");
    network.up = false;
    await vi.advanceTimersByTimeAsync(4_000);
    network.up = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.sockets[0]!.pings).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// The grant is renewed only while a terminal view of the workspace is shown.
describe("renewing only while a terminal view is shown", () => {
  it("skips renewals with no view, and leaves the socket dormant when the worker closes it at its deadline", async () => {
    const network = { up: true };
    const f = fixture({ network });
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.direct.setViewing(W, false);
    await vi.advanceTimersByTimeAsync(3 * TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(1);
    f.sockets[0]!.drop(4001);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.sockets).toHaveLength(1);
    expect(f.grant).toHaveBeenCalledTimes(1);
    expect(f.frames).toEqual([]);
    expect(f.reconnected).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("redials and reattaches when a view comes back, and a new terminal joins that dial", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.direct.setViewing(W, false);
    f.sockets[0]!.drop(4001);
    f.direct.setViewing(W, true);
    await expect(f.direct.open({ workspaceId: W, sessionId: "t2" })).resolves.toEqual({ direct: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.grant).toHaveBeenCalledTimes(2);
    expect(f.sockets).toHaveLength(2);
    expect(f.reconnected).toEqual([W]);
    expect(f.direct.send(W, { type: "PTY_WRITE", id: "m1", sessionId: "t1", data: "x" })).toBe(true);
  });

  it("renews at once when a view returns before the socket closed", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.direct.setViewing(W, false);
    await vi.advanceTimersByTimeAsync(TERMINAL_LIMITS.renewEveryMs);
    expect(f.grant).toHaveBeenCalledTimes(1);
    f.direct.setViewing(W, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.grant).toHaveBeenCalledTimes(2);
    expect(f.sockets[0]!.sent.map(raw => JSON.parse(raw).t)).toEqual(["renew"]);
  });

  it("detaching a dormant workspace's last terminal forgets it", async () => {
    const f = fixture();
    await f.direct.open({ workspaceId: W, sessionId: "t1" });
    f.direct.setViewing(W, false);
    f.sockets[0]!.drop(4001);
    f.direct.detach(W, "t1");
    f.direct.setViewing(W, true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sockets).toHaveLength(1);
    expect(f.reconnected).toEqual([]);
  });
});
