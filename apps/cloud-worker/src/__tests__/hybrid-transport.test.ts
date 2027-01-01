import { getEventListeners } from "node:events";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { HybridTransport } from "../hybrid-transport";
import { InboundBridge } from "../inbound-bridge";
import { config } from "./worker-fixtures";
import * as workerToken from "../worker-token";
import { PromptInbox } from "../prompt-inbox";
import type { Agents } from "../agents";
import type { SessionStore } from "../sessions/session-store";
import * as relayProtocol from "@zeros/protocol/cloud-v2-relay";
import * as notifyProtocol from "@zeros/protocol/notify-user";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.useRealTimers(); });
async function fixture(options: { programActivity?: boolean; agentProgress?: boolean; firstWordsUntil?: number; hello?: Promise<void>; onFrame?: (frame: any) => void; heartbeatPhase?: number; config?: Record<string, unknown>; batch?: boolean;
  eventResult?: (event: any) => unknown; batchStatus?: (body: any, encoding: string | null) => number | undefined; activityStatus?: (body: any) => number | undefined;
  wakeSample?: () => Promise<{ loadedMs: number }>;
  activityPrompts?: boolean; waitingConfirmed?: (body: any) => boolean;
  /** The control plane is unreachable: every route answers 503 (the request is still recorded, with `down`). */
  down?: () => boolean; retryMaxMs?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hybrid-transport-")), tokenFile = join(directory, "token");
  let expected = "synthetic-worker-token", revision = "0", failHistory = false, lostReply = false;
  await writeFile(tokenFile, expected, { mode: 0o600 });
  const requests: Array<{ path: string; body: any; authorized: boolean; encoding?: string; bytes?: number; down?: boolean }> = [], incoming: any[] = [];
  const keys = generateKeyPairSync("ed25519");
  const publicKeys = [keys.publicKey.export({ type: "spki", format: "pem" }).toString()];
  const start = InboundBridge.prototype.start;
  let port = 0;
  vi.spyOn(InboundBridge.prototype, "start").mockImplementationOnce(async function (this: InboundBridge, receive) {
    const address = await start.call(this, receive); port = address.port; return address;
  });
  const fetcher: typeof fetch = vi.fn(async (url, init) => {
    const path = new URL(String(url)).pathname.split("/").at(-1)!;
    const encoding = new Headers(init?.headers).get("content-encoding");
    const raw = init?.body ? encoding === "gzip" ? gunzipSync(init.body as Uint8Array).toString("utf8") : String(init.body) : null;
    const body = raw === null ? null : JSON.parse(raw);
    requests.push({ path, body, authorized: new Headers(init?.headers).get("authorization") === `Bearer ${expected}`, ...(encoding ? { encoding } : {}),
      ...(path === "batch" ? { bytes: typeof init!.body === "string" ? Buffer.byteLength(init!.body) : (init!.body as Uint8Array).byteLength } : {}) });
    if (options.down?.()) { requests.at(-1)!.down = true; return new Response(null, { status: 503 }); }
    if (path === "hello") await options.hello;
    if (path === "hello" || path === "config") return Response.json({ programActivity: options.programActivity, agentProgress: options.agentProgress, firstWordsUntil: options.firstWordsUntil, config: { ...config, ...options.config, loginRevision: revision } });
    const activityStatus = path === "activity" && options.activityStatus?.(body);
    if (activityStatus) return new Response(null, { status: activityStatus });
    if (path === "activity") return Response.json({ state: "running", loginRevision: revision,
      ...(options.activityPrompts ? { prompts: true } : {}),
      ...(body.waiting && (options.waitingConfirmed?.(body) ?? true) ? { waiting: body.waiting.seq } : {}) });
    if (path === "bot-reply") return Response.json({ ok: true });
    if (path === "bot-source") return Response.json({ projects: [], total: 0 });
    if (path === "pull") return Response.json({ prompts: [], stops: [] });
    if (path === "history") {
      if (lostReply) { lostReply = false; throw new Error("Lost committed response"); }
      return failHistory ? new Response(null, { status: 503 }) : Response.json({ sequence: body.sequence });
    }
    if (path === "batch" && options.batchStatus?.(body, encoding)) return Response.json({ error: { code: "invalid_request" } }, { status: options.batchStatus(body, encoding)! });
    if (path === "batch" && options.batch) {
      if (lostReply) { lostReply = false; throw new Error("Lost committed response"); }
      return Response.json({ sequence: body.sequence + body.frames.length - 1,
        ...(body.events ? { events: body.events.map((event: any) => options.eventResult?.(event) ?? { ok: true, value: event.t === "outcome" ? { state: event.outcome.state } : { retired: true } }) } : {}) });
    }
    if (path === "outcome") return Response.json({ state: body.state });
    if (path === "retired") return Response.json({ retired: true });
    if (path === "github-token") return Response.json({ token: "synthetic-github-token", expiresAt: Date.now() + 60_000 });
    return new Response(null, { status: 404 });
  });
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64),
    // The first safety heartbeat is a full minute away: no test sees an unplanned activity.
    ...(options.wakeSample && { wakeSample: options.wakeSample }),
    tokenFile, publicKeys, port: 0, fetch: fetcher, retryBaseMs: 10, retryMaxMs: options.retryMaxMs ?? 20, heartbeatPhase: options.heartbeatPhase ?? Date.now() });
  transport.start({ open: async () => {}, close: () => {}, frame: async frame => { incoming.push(frame); options.onFrame?.(frame); } });
  cleanups.push(async () => { await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
  await expect.poll(() => options.hello ? requests.length > 0 : incoming.some(frame => frame.t === "config")).toBe(true);
  return { transport, requests, incoming, fetcher, port, keys, revise: (next: string) => { revision = next; },
    rotate: async () => { expected = "synthetic-rotated-worker-token"; await writeFile(tokenFile, expected, { mode: 0o600 }); },
    failHistory: (value: boolean) => { failHistory = value; }, loseReply: () => { lostReply = true; } };
}

async function connectRelay(f: Awaited<ReturnType<typeof fixture>>) {
  const now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: config.workspace.id, boot: f.transport.bootId,
    iat: now, exp: now + 60, jti: randomUUID() })).toString("base64url");
  const payload = `v1.${claims}`;
  const grant = `${payload}.${sign(null, Buffer.from(payload), f.keys.privateKey).toString("base64url")}`;
  const socket = new WebSocket(`ws://127.0.0.1:${f.port}/v2/worker/bridge`, "zeros.cloud.v2.worker", { headers: { "X-Zeros-Worker-Auth": grant } });
  cleanups.push(async () => { socket.terminate(); });
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  return socket;
}

const socketBoundary = (socket: WebSocket) => new Promise<void>((resolve, reject) => {
  const closed = () => { socket.off("pong", pong); reject(new Error("Socket closed before boundary")); };
  const pong = () => { socket.off("close", closed); resolve(); };
  socket.once("pong", pong); socket.once("close", closed); socket.ping();
});

async function idleInbox(usage = false) {
  let hint = () => {}, parked!: () => void;
  let waiting = new Promise<void>(resolve => { parked = resolve; });
  const f = await fixture({ ...(usage ? { config: { planUsage: 1 }, activityPrompts: true } : {}), onFrame: frame => { if (frame.t === "prompts") hint(); } });
  const socket = await connectRelay(f);
  socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
  const store = { onChange: () => () => {}, outboxEntries: () => [] } as unknown as SessionStore;
  const agents = { setOutboxDispatch: () => {} } as unknown as Agents;
  const inbox = new PromptInbox(store, agents, async (operation, body, signal) => {
    if (operation === "pull" && (body as { waitMs: number }).waitMs) parked();
    return f.transport.promptRequest(operation, body, signal);
  });
  hint = () => inbox.hint();
  cleanups.push(() => inbox.dispose());
  inbox.start(); await waiting;
  return { ...f, socket, inbox, wait: () => waiting, nextWait: () => { waiting = new Promise<void>(resolve => { parked = resolve; }); } };
}

it("parks idle HTTPS pulls and uses only relay activity after a negotiated push offer", async () => {
  const f = await fixture(), socket = await connectRelay(f), frames: any[] = [];
  socket.on("message", raw => {
    const frame = JSON.parse(String(raw)); frames.push(frame);
    if (frame.t === "activity") socket.send(JSON.stringify({ t: "activity-reply", id: frame.id,
      loginRevision: "0", state: "running", prompts: false }));
  });
  socket.send(JSON.stringify({ t: "push", prompts: true }));
  const received = new Promise<void>(resolve => {
    socket.once("pong", () => resolve()); socket.once("close", () => resolve());
  });
  socket.ping(); await received;
  const controller = new AbortController();
  const pending = f.transport.promptRequest("pull", { waitMs: 25_000, held: [] }, controller.signal).catch(() => {});
  try {
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => frames.some(frame => frame.t === "activity") || f.requests.some(request => request.path === "activity")).toBe(true);
    console.info("Negotiated idle HTTP requests", f.requests.filter(request => ["activity", "pull"].includes(request.path)).length);
    expect(f.requests.filter(request => ["activity", "pull"].includes(request.path))).toEqual([]);
    expect(frames.filter(frame => frame.t === "activity")).toHaveLength(1);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  } finally { controller.abort(); await pending; }
});

it("drains on hints and repairs a missed hint from the safety status reply", async () => {
  const f = await idleInbox();
  expect(f.requests.filter(request => request.path === "pull").map(request => request.body.waitMs)).toEqual([0]);
  f.nextWait(); f.socket.send(JSON.stringify({ t: "prompts" })); await f.wait();
  expect(f.requests.filter(request => request.path === "pull").map(request => request.body.waitMs)).toEqual([0, 0]);
  f.socket.on("message", raw => {
    const frame = JSON.parse(String(raw));
    if (frame.t === "activity") f.socket.send(JSON.stringify({ t: "activity-reply", id: frame.id,
      loginRevision: "0", state: "running", prompts: true }));
  });
  f.nextWait(); await f.transport.send({ t: "idle", idle: true }); await f.wait();
  expect(f.requests.filter(request => request.path === "pull").map(request => request.body.waitMs)).toEqual([0, 0, 0]);
  expect(f.requests.some(request => request.path === "activity")).toBe(false);
});

it.each(["listener-gap", "socket-close"])("resumes HTTPS promptly after %s and drains on a new subscription", async loss => {
  const f = await idleInbox();
  f.nextWait();
  if (loss === "listener-gap") f.socket.send(JSON.stringify({ t: "push", prompts: false }));
  else f.socket.terminate();
  await f.wait();
  await expect.poll(() => f.requests.some(request => request.path === "pull" && request.body.waitMs === 25_000)).toBe(true);
  const socket = loss === "socket-close" ? await connectRelay(f) : f.socket;
  f.nextWait(); socket.send(JSON.stringify({ t: "push", prompts: true })); await f.wait();
  expect(f.requests.filter(request => request.path === "pull").at(-1)!.body.waitMs).toBe(0);
});

it("keeps one safety pulse per minute at a stable random boot phase without idle HTTPS work", async () => {
  const f = await fixture(), socket = await connectRelay(f), pulses: number[] = [];
  socket.on("message", raw => {
    const frame = JSON.parse(String(raw));
    if (frame.t !== "activity") return;
    pulses.push(Date.now());
    socket.send(JSON.stringify({ t: "activity-reply", id: frame.id, loginRevision: "0", state: "running", prompts: false }));
  });
  socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => pulses.length).toBe(1); await socketBoundary(socket);
  const started = Date.now();
  for (let count = 2; count <= 7; count++) {
    await vi.advanceTimersToNextTimerAsync();
    await expect.poll(() => pulses.length).toBe(count); await socketBoundary(socket);
  }
  expect(pulses[1]! - started).toBeGreaterThan(0);
  expect(pulses[1]! - started).toBeLessThanOrEqual(60_000);
  expect(pulses.slice(2).map((at, index) => at - pulses[index + 1]!)).toEqual(Array(5).fill(60_000));
  expect(f.requests.filter(request => request.path === "activity")).toEqual([]);
});

it("R1 push-signals-v1: once accepted, the safety pulse runs every 5 min (no 1-min pulse) and busy repeats every 5 min", async () => {
  const f = await fixture(), socket = await connectRelay(f), pulses: number[] = [];
  socket.on("message", raw => {
    const frame = JSON.parse(String(raw));
    if (frame.t !== "activity") return;
    pulses.push(Date.now());
    socket.send(JSON.stringify({ t: "activity-reply", id: frame.id, loginRevision: "0", state: "running", prompts: false }));
  });
  socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
  f.transport.setPushSignals(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => pulses.length).toBe(1); await socketBoundary(socket);
  for (let count = 2; count <= 4; count++) {
    await vi.advanceTimersToNextTimerAsync();
    await expect.poll(() => pulses.length).toBe(count); await socketBoundary(socket);
  }
  expect(pulses.slice(2).map((at, index) => at - pulses[index + 1]!)).toEqual(Array(2).fill(300_000));
});

// A control-plane outage loses a busy worker's reports; the control plane's silent-worker stop reads their absence. The
// first busy report after reconnecting must not wait for the next 5-minute pulse, nor behind reports that failed.
it("reports busy at once on reconnecting after an outage, whatever reports failed during it", async () => {
  let down = false;
  const f = await fixture({ down: () => down, retryMaxMs: 30_000 });
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  f.transport.setPushSignals(true);
  const busy = () => f.requests.filter(request => request.path === "activity" && request.body.idle === false);
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => busy().length).toBe(1);
  down = true;
  // The 5-minute busy pulse fails, then its retries; the worker's own busy repeat during the outage fails too.
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
  await f.transport.send({ t: "idle", idle: false });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(busy().filter(request => request.down).length).toBeGreaterThanOrEqual(1);
  down = false;
  const before = f.requests.length;
  for (let waited = 0; waited < 31 && !f.requests.slice(before).some(request => request.path === "config"); waited++) await vi.advanceTimersByTimeAsync(1_000);
  const reconnected = f.requests.findIndex((request, index) => index >= before && request.path === "config");
  expect(reconnected).toBeGreaterThanOrEqual(before);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.requests.slice(reconnected + 1).filter(request => request.path === "activity" && !request.down).map(request => request.body))
    .toEqual([{ idle: false }]);
});

it("reports nothing extra on reconnecting while idle", async () => {
  let down = false;
  const f = await fixture({ down: () => down, retryMaxMs: 30_000 });
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  f.transport.setPushSignals(true);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => f.requests.some(request => request.path === "activity")).toBe(true);
  down = true;
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
  down = false;
  const before = f.requests.length;
  for (let waited = 0; waited < 31 && !f.requests.slice(before).some(request => request.path === "config"); waited++) await vi.advanceTimersByTimeAsync(1_000);
  const reconnected = f.requests.findIndex((request, index) => index >= before && request.path === "config");
  expect(reconnected).toBeGreaterThanOrEqual(before);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.requests.slice(reconnected + 1).filter(request => request.path === "activity")).toEqual([]);
});

it("falls back to authenticated HTTPS after losing the activity ACK socket", async () => {
  const f = await fixture(), socket = await connectRelay(f);
  socket.on("message", raw => { if (JSON.parse(String(raw)).t === "activity") socket.terminate(); });
  socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
  await f.rotate(); await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => f.requests.filter(request => request.path === "activity")).toEqual([{ path: "activity", body: { idle: false }, authorized: true }]);
});

it("uses HTTPS during a slow relay activity without detaching the app or adopting its late reply", async () => {
  const f = await fixture(), socket = await connectRelay(f), frames: any[] = [];
  socket.on("message", raw => { frames.push(JSON.parse(String(raw))); });
  socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => frames.filter(frame => frame.t === "activity").length).toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  await expect.poll(() => f.requests.filter(request => request.path === "activity").length).toBe(1);
  expect(socket.readyState).toBe(WebSocket.OPEN);
  await socketBoundary(socket);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => f.requests.filter(request => request.path === "activity").length).toBe(2);
  expect(f.requests.filter(request => request.path === "activity").every(request => request.authorized)).toBe(true);
  expect(frames.filter(frame => frame.t === "activity")).toHaveLength(1);
  socket.send(JSON.stringify({ t: "activity-reply", id: frames.find(frame => frame.t === "activity").id,
    loginRevision: "99", state: "stopped", prompts: true }));
  await socketBoundary(socket);
  expect(f.requests.some(request => request.path === "config")).toBe(false);
  expect(f.incoming.filter(frame => frame.t === "prompts")).toHaveLength(1);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => frames.filter(frame => frame.t === "activity").length).toBe(2);
  const next = frames.filter(frame => frame.t === "activity")[1];
  socket.send(JSON.stringify({ t: "activity-reply", id: next.id, loginRevision: "0", state: "running", prompts: false }));
  await socketBoundary(socket);
  expect(socket.readyState).toBe(WebSocket.OPEN);
  expect(f.requests.filter(request => request.path === "activity")).toHaveLength(2);
});

it("repairs a missed login notification from the relay status without a second activity request", async () => {
  const f = await fixture(), socket = await connectRelay(f); f.revise("4");
  socket.on("message", raw => {
    const frame = JSON.parse(String(raw));
    if (frame.t === "activity") socket.send(JSON.stringify({ t: "activity-reply", id: frame.id,
      loginRevision: "4", state: "running", prompts: false }));
  });
  socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => f.incoming.at(-1)?.loginRevision).toBe("4");
  expect(f.requests.some(request => request.path === "config")).toBe(true);
  expect(f.requests.some(request => request.path === "activity")).toBe(false);
});
it("authenticates a checkout failure with the current worker token and boot, without source or error text", async () => {
  const f = await fixture();
  const original = vi.mocked(f.fetcher).getMockImplementation()!;
  vi.mocked(f.fetcher).mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname.endsWith("/checkout-failed")) {
      expect(new Headers(init?.headers).get("x-zeros-worker-boot")).toBe(f.transport.bootId);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-rotated-worker-token");
      expect(JSON.parse(String(init?.body))).toEqual({});
      return Response.json({ ok: true });
    }
    return original(url, init);
  });
  await f.rotate();
  await expect(f.transport.reportCheckoutFailure()).resolves.toBeUndefined();
  expect(vi.mocked(f.fetcher).mock.calls.some(([url]) => new URL(String(url)).pathname.endsWith("/checkout-failed"))).toBe(true);
});

it("tolerates an old control plane without the checkout failure endpoint", async () => {
  const f = await fixture();
  await expect(f.transport.reportCheckoutFailure()).resolves.toBeUndefined();
  expect(f.requests.find(request => request.path === "checkout-failed")).toEqual({ path: "checkout-failed", body: {}, authorized: true });
});

it("names the checkout failure's closed cause only to a control plane that offered it", async () => {
  const cause = { step: "switch", reason: "local_changes" } as const;
  const old = await fixture();
  await old.transport.reportCheckoutFailure(cause);
  expect(old.requests.find(request => request.path === "checkout-failed")?.body).toEqual({});
  const offered = await fixture({ config: { checkoutFailureCause: 1 } });
  await offered.transport.reportCheckoutFailure(cause);
  expect(offered.requests.find(request => request.path === "checkout-failed")?.body).toEqual(cause);
});

it("retries an unacknowledged checkout failure before requesting another configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hybrid-checkout-failure-")), tokenFile = join(directory, "token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  let reports = 0, configurations = 0, configReads = 0, finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  const keys = generateKeyPairSync("ed25519");
  const publicKeys = [keys.publicKey.export({ type: "spki", format: "pem" }).toString()];
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id,
    runtimeSha256: "a".repeat(64), tokenFile, publicKeys, port: 0, retryBaseMs: 10, retryMaxMs: 10,
    onStatus: status => { if (status === "stopped") finish(); },
    fetch: async url => {
      const path = new URL(String(url)).pathname.split("/").at(-1);
      if (path === "checkout-failed") return ++reports === 1 ? new Response(null, { status: 503 }) : Response.json({ ok: true });
      if (path === "config") configReads++;
      return Response.json({ config });
    },
  });
  cleanups.push(async () => { await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
  transport.start({ open: async () => {}, close: () => {}, frame: async frame => {
    if ((frame as { t: string }).t !== "config") return;
    configurations++;
    await transport.reportCheckoutFailure().catch(() => {});
    throw new Error("Checkout failed");
  } });
  await stopped;
  expect(reports).toBe(2);
  expect(configurations).toBe(1);
  expect(configReads).toBe(0);
});

it("holds dial-in config and app admission until the initial HTTPS hello has been applied", async () => {
  let release!: () => void;
  const hello = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ hello });
  const now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: config.workspace.id, boot: f.transport.bootId, iat: now, exp: now + 60, jti: randomUUID() })).toString("base64url");
  const payload = `v1.${claims}`;
  const grant = `${payload}.${sign(null, Buffer.from(payload), f.keys.privateKey).toString("base64url")}`;
  const socket = new WebSocket(`ws://127.0.0.1:${f.port}/v2/worker/bridge`, "zeros.cloud.v2.worker", { headers: { "X-Zeros-Worker-Auth": grant } });
  try {
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.send(JSON.stringify({ ...config, loginRevision: "1" }));
    socket.send(JSON.stringify({ t: "open", clientId: randomUUID() }));
    // The pong follows both data frames, proving the listener has seen them.
    const pong = new Promise(resolve => socket.once("pong", resolve)); socket.ping(); await pong;
    expect(f.incoming).toEqual([]);
    release();
    await expect.poll(() => f.incoming.map(frame => frame.t)).toEqual(["config", "config", "open"]);
    expect(f.incoming.filter(frame => frame.t === "config").map(frame => frame.loginRevision)).toEqual(["0", "1"]);
  } finally { release(); socket.terminate(); }
});
it("sends one authenticated first-words notice only when invited, and tolerates a missing route", async () => {
  const { transport, requests } = await fixture({ firstWordsUntil: 90_000 });
  const deliveryId = randomUUID();
  expect(transport.firstWordsUntil).toBe(90_000);
  transport.reportFirstWords(deliveryId);
  transport.reportFirstWords(randomUUID());
  await expect.poll(() => requests.filter(r => r.path === "first-words"))
    .toEqual([{ path: "first-words", body: { deliveryId }, authorized: true }]);
  const legacy = await fixture();
  expect(legacy.transport.firstWordsUntil).toBeUndefined();
  legacy.transport.reportFirstWords(deliveryId);
  await legacy.transport.promptRequest("pull", { waitMs: 0 });
  expect(legacy.requests.some(r => r.path === "first-words")).toBe(false);
});

it("registers its process boot and rereads the worker credential on every HTTP call", async () => {
  const f = await fixture();
  expect(f.requests[0]).toMatchObject({ path: "hello", body: { protocol: 2, runtimeSha256: "a".repeat(64) }, authorized: true });
  expect(f.requests[0]!.body.bootId).toEqual(expect.any(String));
  await f.rotate();
  const id = randomUUID(); await f.transport.send({ t: "request", id, kind: "github-token" });
  await expect.poll(() => f.incoming.some(frame => frame.t === "reply" && frame.id === id)).toBe(true);
  expect(f.requests.every(request => request.authorized)).toBe(true);
});
it("finishes a replacement hello slower than ten seconds without abandoning its boot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hybrid-slow-hello-")), tokenFile = join(directory, "token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const keys = generateKeyPairSync("ed25519"), statuses: string[] = [];
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const open = vi.fn(async () => {}), frame = vi.fn(async () => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    entered();
    await new Promise<void>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("Hello timed out")), { once: true });
      void held.then(resolve);
    });
    return Response.json({ config });
  });
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id,
    runtimeSha256: "a".repeat(64), tokenFile, port: 0, publicKeys: [keys.publicKey.export({ type: "spki", format: "pem" }).toString()],
    runtimeHandoff: { id: randomUUID(), bootId: randomUUID() }, fetch: fetcher, onStatus: status => statuses.push(status) });
  cleanups.push(async () => { release(); await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
  transport.start({ open, frame, close: () => {} });
  await waiting;
  await vi.advanceTimersByTimeAsync(11_000);
  expect(statuses).toEqual([]);
  release();
  await expect.poll(() => statuses).toEqual(["connected"]);
  expect(open).toHaveBeenCalledOnce(); expect(frame).toHaveBeenCalledExactlyOnceWith(config);
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each(["finish", "cancel", "deadline"])("bounds a slow private-ready request including token I/O (%s)", async outcome => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let reading!: () => void, releaseToken!: () => void, fetching!: () => void, releaseFetch!: () => void;
  const tokenRead = new Promise<void>(resolve => { reading = resolve; }), tokenHeld = new Promise<void>(resolve => { releaseToken = resolve; });
  const fetched = new Promise<void>(resolve => { fetching = resolve; }), fetchHeld = new Promise<void>(resolve => { releaseFetch = resolve; });
  const read = vi.spyOn(workerToken, "readWorkerToken").mockImplementationOnce(async () => { reading(); await tokenHeld; return "synthetic-worker-token"; });
  const id = randomUUID(), controller = new AbortController();
  vi.mocked(f.fetcher).mockImplementationOnce(async (_url, init) => {
    fetching();
    await new Promise<void>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("Ready cancelled")), { once: true });
      void fetchHeld.then(resolve);
    });
    return Response.json({ status: "completed", id });
  });
  const pending = f.transport.runtimeUpdate({ op: "ready", id }, controller.signal);
  const result = pending.then(value => ({ value }), () => ({ refused: true }));
  try {
    await tokenRead; await vi.advanceTimersByTimeAsync(2000); releaseToken(); await fetched;
    await vi.advanceTimersByTimeAsync(9000);
    if (outcome === "cancel") controller.abort();
    else if (outcome === "deadline") await vi.advanceTimersByTimeAsync(19_000);
    else releaseFetch();
    expect(await result).toEqual(outcome === "finish" ? { value: { status: "completed", id } } : { refused: true });
  } finally { releaseToken(); releaseFetch(); read.mockRestore(); }
});

it.each(["cancel", "deadline", "dispose"])("ends a private-ready wait while the credential read is still held (%s)", async outcome => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const read = vi.spyOn(workerToken, "readWorkerToken").mockImplementationOnce(async () => { entered(); await held; return "synthetic-worker-token"; });
  const controller = new AbortController(), refused = vi.fn(), before = vi.mocked(f.fetcher).mock.calls.length;
  const pending = f.transport.runtimeUpdate({ op: "ready", id: randomUUID() }, controller.signal).catch(refused);
  try {
    await waiting;
    if (outcome === "deadline") await vi.advanceTimersByTimeAsync(30_000);
    else if (outcome === "cancel") controller.abort();
    else await f.transport.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledOnce();
    expect(vi.mocked(f.fetcher).mock.calls).toHaveLength(before);
  } finally { release(); await pending; read.mockRestore(); }
  expect(vi.mocked(f.fetcher).mock.calls).toHaveLength(before);
});
it("allows a credential response slower than ten seconds and retains its typed refusal", async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let release!: () => void, observed = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(f.fetcher).mockImplementationOnce(async (_url, init) => {
    observed = true;
    await new Promise<void>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("request timeout")), { once: true });
      void held.then(resolve);
    });
    return Response.json({ token: "fixture-slow", expiresAt: Date.now() + 120_000 });
  });
  const id = randomUUID();
  await f.transport.send({ t: "request", id, kind: "github-token" });
  await expect.poll(() => observed).toBe(true);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(f.incoming.filter(frame => frame.id === id)).toEqual([]);
  release();
  await expect.poll(() => f.incoming.some(frame => frame.t === "reply" && frame.id === id)).toBe(true);
  vi.mocked(f.fetcher).mockImplementationOnce(async () => Response.json({ error: {
    code: "github_token_unavailable", reason: "connection-expired", message: "PRIVATE_DETAIL" }, debug: "PRIVATE_DETAIL" }, { status: 409 }));
  const refused = randomUUID();
  await f.transport.send({ t: "request", id: refused, kind: "github-token" });
  await expect.poll(() => f.incoming.some(frame => frame.id === refused)).toBe(true);
  expect(f.incoming.find(frame => frame.id === refused)).toEqual({ t: "refusal", id: refused, code: "connection-expired" });
});
it("includes worker credential reads in the remaining HTTP request budget", async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let release!: () => void, reading = false, fetching = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(workerToken, "readWorkerToken").mockImplementationOnce(async () => { reading = true; await held; return "synthetic-worker-token"; });
  vi.mocked(f.fetcher).mockImplementationOnce(async (_url, init) => {
    fetching = true;
    return new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true }); });
  });
  const id = randomUUID();
  await f.transport.send({ t: "request", id, kind: "github-token" }, { timeoutMs: 3000 });
  await expect.poll(() => reading).toBe(true);
  await vi.advanceTimersByTimeAsync(2000); release();
  await expect.poll(() => fetching).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.incoming.find(frame => frame.id === id)).toEqual({ t: "refusal", id, code: "unavailable" });
});
it.each([
  { status: 409, code: "mcp_auth_required", reason: "sign-in-required" },
  { status: 403, code: "mcp_access_denied", reason: "sign-in-refused" },
  { status: 503, code: "upstream_unavailable", reason: "server-error" },
  { status: 401, code: "unauthorized", reason: "unreachable" },
  { status: 409, code: "unrecognized_failure", reason: "server-error" },
])("retains only the confirmed MCP $reason category from HTTP $status/$code", async ({ status, code, reason }) => {
  const f = await fixture(), serverId = randomUUID();
  vi.mocked(f.fetcher).mockImplementationOnce(async () => Response.json({ error: { code,
    message: "PRIVATE_CONTROL_PLANE_DIAGNOSTIC" }, debug: { secret: "PRIVATE_CONTROL_PLANE_DIAGNOSTIC" } }, { status }));
  const failure = await f.transport.mcpAuthorization(serverId).catch(error => error);
  expect(failure).toMatchObject({ cloud: { source: "mcp", serverId, reason } });
  expect(failure.message).not.toContain("PRIVATE_CONTROL_PLANE_DIAGNOSTIC");
  expect(JSON.stringify(failure)).not.toContain("PRIVATE_CONTROL_PLANE_DIAGNOSTIC");
});
it("reports one wake sample after setup without waiting for systemd or retrying an old server", async () => {
  let resolve!: (sample: { loadedMs: number }) => void;
  const promise = new Promise<{ loadedMs: number }>(done => { resolve = done; });
  const f = await fixture({ wakeSample: () => promise });
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => f.requests.some(request => request.path === "activity")).toBe(true);
  expect(f.requests.some(request => request.path === "wake-sample")).toBe(false);
  resolve({ loadedMs: 170 });
  await expect.poll(() => f.requests.filter(request => request.path === "wake-sample")).toMatchObject([
    { body: { loadedMs: 170 }, authorized: true },
  ]);
  expect(f.requests.filter(request => request.path === "hello")).toHaveLength(1);
});

it("bounds optional timing reports per phase and ignores an older control plane's missing endpoint", async () => {
  const f = await fixture();
  for (let i = 0; i < 20; i++) f.transport.reportTiming({ phase: "worker_checkout", durationMs: 10 });
  await expect.poll(() => f.requests.filter(request => request.path === "timing").length).toBe(1);
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => f.requests.some(request => request.path === "activity")).toBe(true);
  expect(f.requests.filter(request => request.path === "hello")).toHaveLength(1);
  expect(f.requests.find(request => request.path === "timing")).toMatchObject({ body: { phase: "worker_checkout", durationMs: 10 }, authorized: true });
});
it("reports a failed turn's closed words once, and nothing else", async () => {
  const f = await fixture();
  const failure = { agent: "codex", kind: "protocol-error", step: "prompt_failed", reason: "provider_error", code: "unsupported_effort", status: 400, answered: false } as const;
  f.transport.reportTurnFailure(failure);
  f.transport.reportTurnFailure({ ...failure, kind: "Free text of a provider" });
  await expect.poll(() => f.requests.filter(request => request.path === "turn-failed")).toMatchObject([{ body: failure, authorized: true }]);
});
it("ignores an older control plane that rejects a newer timing phase", async () => {
  const f = await fixture();
  let rejected = 0;
  vi.mocked(f.fetcher).mockImplementationOnce(async () => { rejected++; return Response.json({ error: { code: "invalid_input" } }, { status: 400 }); });
  f.transport.reportTiming({ phase: "worker_workspace_watch", durationMs: 12 });
  await expect.poll(() => rejected).toBe(1);
  f.transport.reportTiming({ phase: "worker_workspace_watch", durationMs: 12 });
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => f.requests.some(request => request.path === "activity")).toBe(true);
  expect(rejected).toBe(1);
  expect(f.requests.filter(request => request.path === "timing")).toHaveLength(0);
});
it("advertises outbox support without changing the strict hello body, and rereads credentials on pull", async () => {
  const f = await fixture();
  expect(new Headers(vi.mocked(f.fetcher).mock.calls[0]![1]?.headers).get("x-zeros-worker-features")).toBe("quiet-report-v1,small-backup-v2,cut-revision-v1,attachment-resume-v1,file-sizes-v1,interaction-result-v1,merge-preview-v1,setup-rerun-v1,mcp-form-fields-v1,context-compact-v1,repository-behavior-v1,prompt-outbox-v1,mcp-v1,workspace-setup-v1,checkout-v2,agent-interactions-v1,plan-review-v1,answer-receipts-v1,github-pr-v1,git-identity-v1,github-user-token-v1,code-review-v1,history-replace-v1,workspace-environment-v1,repository-setup-v1,runtime-update-v1,worker-push-v1,workspace-api-v1,session-name-v1,chat-edit-v1,local-commands-v1,setup-status-v1,notify-user-v1,sync-v1,local-commands-reason-v1,acting-user-v1,sync-context-v1,creator-agent-logins-v1,creator-agent-models-v1,creator-commit-identity-v1,push-signals-v1,recovery-quiesce-v1,history-digest-v1,history-digest-deletions-v1,boot-timings-v1,message-authority-v1,history-batch-v1,begin-lease-v1,turn-events-v1,workspace-repositories-v1,workspace-submodules-v1,setup-newer-code-v1,repository-names-v1,checkout-source-v1,workspace-environment-reload-v1,shared-turn-follow-ups-v1,prompt-activity-v1,prompt-speed-v1,dev-fixture-git-v1,live-waiting-v1,plan-usage-v1,mcp-keep-running-v1,mcp-off-here-v1,mcp-tool-permissions-v1,mcp-member-tool-rules-v1,mcp-always-allow-v1,mcp-tool-account-v1,checkout-failure-cause-v1,checkout-upstream-v1,direct-terminals-v1,direct-reads-v1,direct-grant-life-v1,direct-github-v1,github-token-hold-v1,history-cadence-v1,history-gzip-v1,prompt-begin-ack-v1,github-token-hold-v2,prompt-sender-name-v1,review-effort-v1,repository-run-actions-v1,bot-parent-v1,bot-projects-v1,bot-claude-56-v1,bot-claude-reply-v1,sync-repositories-v1,file-link-v1,file-link-v2,device-commands-v1,workspace-commands-v1,agent-handovers-v1,drive-v1");
  expect(Object.keys(f.requests[0]!.body).sort()).toEqual(["bootId", "protocol", "runtimeSha256"]);
  await f.rotate();
  vi.mocked(f.fetcher).mockImplementationOnce(async (_url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-rotated-worker-token");
    expect(new Headers(init?.headers).get("x-zeros-worker-boot")).toBe(f.transport.bootId);
    return Response.json({ prompts: [], stops: [] });
  });
  expect(await f.transport.promptRequest("pull", { waitMs: 25_000 })).toEqual({ prompts: [], stops: [] });
});

it("offers an existing turn context in a header while keeping the strict begin body", async () => {
  const f = await fixture();
  const contextId = randomUUID();
  const body = { userMessageId: "prompt", deliveryId: randomUUID(), dispatchId: randomUUID() };
  vi.mocked(f.fetcher).mockImplementationOnce(async (_url, init) => {
    expect(new Headers(init?.headers).get("x-zeros-turn-context")).toBe(contextId);
    expect(JSON.parse(String(init?.body))).toEqual(body);
    return Response.json({ dispatch: false, state: "cancelled" });
  });
  expect(await f.transport.promptRequest("begin", body, undefined, contextId)).toEqual({ dispatch: false, state: "cancelled" });
});

it("sends a person's Stop with a header, so that an earlier control plane still takes it", async () => {
  const f = await fixture(), seen: [string | null, unknown][] = [];
  vi.mocked(f.fetcher).mockImplementation(async (_url, init) => {
    seen.push([new Headers(init?.headers).get("x-zeros-stopped-by-person"), JSON.parse(String(init?.body))]);
    return Response.json({ chatId: "chat", epoch: "1" });
  });
  for (const byPerson of [{ byPerson: true }, {}]) await f.transport.promptRequest("stop", { chatId: "chat", throughEpoch: "0", ...byPerson });
  expect(seen).toEqual([["1", { chatId: "chat", throughEpoch: "0" }], [null, { chatId: "chat", throughEpoch: "0" }]]);
});
it("history-batch-v1: a batch takes consecutive sequences and a single frame continues after it", async () => {
  const f = await fixture({ batch: true });
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }, { t: "history", messages: { chatId: "a", rows: [] } },
    { t: "history", chats: [{ id: "b" }] }])).toBe(true);
  const batch = f.requests.find(request => request.path === "batch")!.body;
  expect(batch).toMatchObject({ sequence: 1 });
  expect(batch.frames).toHaveLength(3);
  expect(batch.frames.every((frame: object) => !("t" in frame))).toBe(true);
  expect(await f.transport.send({ t: "history", chatDeletions: ["c"] })).toBe(true);
  expect(f.requests.filter(request => request.path === "history").at(-1)!.body.sequence).toBe(4);
});

describe("history-gzip-v1", () => {
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const frames = (chat: string) => [{ t: "history" as const, chats: [{ id: chat }] }, { t: "history" as const, messages: { chatId: chat, rows: Array.from({ length: 20 }, (_, index) => ({
    msgId: `${chat}-${index}`, kind: "text", createdAt: index, payload: JSON.stringify({ id: `${chat}-${index}`, kind: "text", role: "assistant", text: `Edited ${digest(`${chat}-${index}-a`)} and ${digest(`${chat}-${index}-b`)}. `.repeat(4) }) })) } }];

  it("sends batches gzipped only once offered, with the same JSON, and never other routes", async () => {
    const f = await fixture({ batch: true });
    expect(await f.transport.sendHistoryBatch(frames("a"))).toBe(true);
    f.transport.setHistoryGzip(true);
    expect(await f.transport.sendHistoryBatch(frames("b"))).toBe(true);
    expect(await f.transport.send({ t: "history", chatDeletions: ["c"] })).toBe(true);
    const [plain, gzipped] = f.requests.filter(request => request.path === "batch");
    expect(plain!.encoding).toBeUndefined(); expect(gzipped!.encoding).toBe("gzip");
    const bare = (chat: string) => frames(chat).map(({ t: _t, ...frame }) => frame);
    expect(plain!.body).toEqual({ bootId: plain!.body.bootId, sequence: 1, frames: bare("a") });
    expect(gzipped!.body).toEqual({ bootId: plain!.body.bootId, sequence: 3, frames: bare("b") });
    expect(gzipped!.bytes! * 2).toBeLessThan(plain!.bytes!);
    expect(f.requests.filter(request => request.path !== "batch").every(request => request.encoding === undefined)).toBe(true);
    f.transport.setHistoryGzip(false);
    expect(await f.transport.sendHistoryBatch(frames("d"))).toBe(true);
    expect(f.requests.filter(request => request.path === "batch").at(-1)!.encoding).toBeUndefined();
  });

  it.each([400, 413, 415])("a %s to a gzip batch resends the same batch plain, then stays plain this boot", async status => {
    const f = await fixture({ batch: true, batchStatus: (_body, encoding) => encoding === "gzip" ? status : undefined });
    f.transport.setHistoryGzip(true);
    expect(await f.transport.sendHistoryBatch(frames("a"))).toBe(true);
    const sent = f.requests.filter(request => request.path === "batch");
    expect(sent.map(request => request.encoding)).toEqual(["gzip", undefined]);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(await f.transport.sendHistoryBatch(frames("b"))).toBe(true);
    expect(f.requests.filter(request => request.path === "batch").map(request => request.encoding)).toEqual(["gzip", undefined, undefined]);
    expect(f.requests.filter(request => request.path === "batch").at(-1)!.body.sequence).toBe(3);
  });

  it("a 429 (another batch of this boot still on the server) backs off and resends the same batch gzipped, keeping gzip on", async () => {
    let busy = 1;
    const f = await fixture({ batch: true, batchStatus: (_body, encoding) => encoding === "gzip" && busy-- > 0 ? 429 : undefined });
    f.transport.setHistoryGzip(true);
    expect(await f.transport.sendHistoryBatch(frames("a"))).toBe(false);
    await expect.poll(() => f.requests.filter(request => request.path === "batch").length).toBe(2);
    const [refused, retried] = f.requests.filter(request => request.path === "batch");
    expect([refused!.encoding, retried!.encoding]).toEqual(["gzip", "gzip"]);
    expect(retried!.body).toEqual(refused!.body);
    expect(await f.transport.sendHistoryBatch(frames("b"))).toBe(true);
    const sent = f.requests.filter(request => request.path === "batch");
    expect(sent.at(-1)).toMatchObject({ encoding: "gzip", body: { sequence: 3 } });
    expect(f.requests.filter(request => request.path === "history")).toHaveLength(0);
  });

  it("sends a batch past the shared compression ratio plain, without a refusal, and keeps gzip for ordinary batches", async () => {
    const f = await fixture({ batch: true });
    f.transport.setHistoryGzip(true);
    const dense = [{ t: "history" as const, messages: { chatId: "a", rows: [{ msgId: "dense", kind: "text", createdAt: 1, payload: "x".repeat(900_000) }] } }];
    expect(await f.transport.sendHistoryBatch(dense)).toBe(true);
    expect(await f.transport.sendHistoryBatch(frames("b"))).toBe(true);
    expect(f.requests.filter(request => request.path === "batch").map(request => request.encoding)).toEqual([undefined, "gzip"]);
    expect(relayProtocol.CLOUD_V2_HISTORY_GZIP_MAX_RATIO).toBe(32);
  });

  it("keeps other gzip failures on the ordinary retry, still gzipped", async () => {
    const f = await fixture({ batch: true });
    f.transport.setHistoryGzip(true);
    f.loseReply();
    expect(await f.transport.sendHistoryBatch(frames("a"))).toBe(false);
    await expect.poll(() => f.requests.filter(request => request.path === "batch").length).toBe(2);
    const [lost, replay] = f.requests.filter(request => request.path === "batch");
    expect(lost!.encoding).toBe("gzip"); expect(replay!.encoding).toBe("gzip");
    expect(replay!.body).toEqual(lost!.body);
  });

});

const CONTEXT = "11111111-1111-4111-8111-111111111111", MESSAGE = "22222222-2222-4222-8222-222222222222", DISPATCH = "33333333-3333-4333-8333-333333333333";
const outcome = (state = "completed") => ({ userMessageId: MESSAGE, dispatchId: DISPATCH, state });
const retirement = { retirementId: "44444444-4444-4444-8444-444444444444", reason: "outcome", processes: 0 };

it.each([false, true])("keeps Bot login failures out of the strict outcome body (batch=%s)", async batch => {
  const f = await fixture({ batch });
  f.transport.setTurnEvents(batch);
  const seen: unknown[] = [];
  vi.mocked(f.fetcher).mockImplementation(async (url, init) => {
    seen.push([new URL(String(url)).pathname, new Headers(init?.headers).get("x-zeros-bot-failure-reason"), JSON.parse(String(init?.body))]);
    return Response.json({ state: "failed" });
  });
  await f.transport.promptRequest("outcome", { ...outcome("failed"), botFailureReason: "auth-required" });
  expect(seen).toEqual([[expect.stringMatching(/\/prompts\/outcome$/), "auth-required", outcome("failed")]]);
});

it.each([false, true])("sends overload separately from the released worker body (batch=%s)", async batch => {
  const f = await fixture({ batch });
  f.transport.setTurnEvents(batch);
  const seen: [string, string | null, unknown][] = [];
  vi.mocked(f.fetcher).mockImplementation(async (url, init) => {
    seen.push([new URL(String(url)).pathname, new Headers(init?.headers).get("x-zeros-model-overloaded"), JSON.parse(String(init?.body))]);
    return Response.json({ state: "failed" });
  });
  await f.transport.promptRequest("outcome", { ...outcome("failed"), modelOverloaded: true });
  expect(seen).toEqual([[expect.stringMatching(/\/prompts\/outcome$/), "1", outcome("failed")]]);
});

it("turn-events-v1: a turn's outcome and retirement ride in one history batch, and each answers as its route would", async () => {
  const f = await fixture({ batch: true }); f.transport.setTurnEvents(true);
  const [state, retired] = await Promise.all([f.transport.promptRequest("outcome", outcome()), f.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement)]);
  expect(state).toEqual({ state: "completed" });
  expect(retired).toEqual({ retired: true });
  const batches = f.requests.filter(request => request.path === "batch");
  expect(batches).toHaveLength(1);
  expect(batches[0]!.body).toEqual({ bootId: f.transport.bootId, sequence: 1, frames: [],
    events: [{ t: "outcome", outcome: outcome() }, { t: "retired", contextId: CONTEXT, retired: retirement }] });
  expect(f.requests.some(request => request.path === "outcome" || request.path === "retired")).toBe(false);
  // History after an events-only batch keeps its sequence: nothing was consumed.
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }])).toBe(true);
  expect(f.requests.filter(request => request.path === "batch").at(-1)!.body).toMatchObject({ sequence: 1 });
});

it("turn-events-v1: a refused event rejects with its route's status and closed code; the others still settle", async () => {
  const f = await fixture({ batch: true, eventResult: event => event.t === "retired" ? { ok: false, status: 409, code: "actor_changed" } : undefined });
  f.transport.setTurnEvents(true);
  const [state, retired] = await Promise.allSettled([f.transport.promptRequest("outcome", outcome()), f.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement)]);
  expect(state).toEqual({ status: "fulfilled", value: { state: "completed" } });
  expect(retired.status).toBe("rejected");
  expect((retired as PromiseRejectedResult).reason).toMatchObject({ status: 409, contextCode: "actor_changed" });
});

it("turn-events-v1: a lost reply sends the events again through their own routes (a duplicate is harmless), not later with the batch", async () => {
  const f = await fixture({ batch: true }); f.transport.setTurnEvents(true); f.loseReply();
  expect(await f.transport.promptRequest("outcome", outcome())).toEqual({ state: "completed" });
  expect(f.requests.filter(request => request.path === "batch")).toHaveLength(1);
  expect(f.requests.filter(request => request.path === "outcome").map(request => request.body)).toEqual([outcome()]);
  // Events stay on: the next ones ride in a batch again.
  expect(await f.transport.promptRequest("outcome", outcome("failed"))).toEqual({ state: "failed" });
  expect(f.requests.filter(request => request.path === "batch")).toHaveLength(2);
});

it("turn-events-v1: an N-1 control plane refusing events (400) gets the frames alone and each event through its own route, then no more events", async () => {
  const f = await fixture({ batch: true, batchStatus: body => body.events || !body.frames.length ? 400 : undefined }); f.transport.setTurnEvents(true);
  const sent = f.transport.promptRequest("outcome", outcome());
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }])).toBe(true);
  expect(await sent).toEqual({ state: "completed" });
  expect(f.requests.filter(request => request.path === "outcome")).toHaveLength(1);
  const accepted = f.requests.filter(request => request.path === "batch" && !request.body.events);
  expect(accepted.at(-1)!.body).toMatchObject({ sequence: 1, frames: [{ chats: [{ id: "a" }] }] });
  expect(await f.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement)).toEqual({ retired: true });
  expect(f.requests.filter(request => request.path === "retired")).toHaveLength(1);
});

it("turn-events-v1: an outcome never waits behind a failing history batch", async () => {
  const f = await fixture({ batch: true, batchStatus: body => body.frames.length ? 409 : undefined }); f.transport.setTurnEvents(true);
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }])).toBe(false);
  expect(await f.transport.promptRequest("outcome", outcome())).toEqual({ state: "completed" });
});

it("turn-events-v1: the caller's abort and dispose settle queued and in-flight events; a batch-level 401 reaches the caller", async () => {
  const aborted = await fixture({ batch: true, batchStatus: () => 503 }); aborted.transport.setTurnEvents(true);
  const controller = new AbortController();
  const pending = aborted.transport.promptRequest("outcome", outcome(), controller.signal);
  await expect.poll(() => aborted.requests.filter(request => request.path === "batch").length).toBeGreaterThan(0);
  controller.abort();
  await expect(Promise.race([pending.then(() => "resolved", () => "rejected"), new Promise(resolve => setTimeout(() => resolve("pending"), 500))])).resolves.not.toBe("pending");
  const disposed = await fixture({ batch: true, batchStatus: body => body.frames.length ? 503 : undefined }); disposed.transport.setTurnEvents(true);
  void disposed.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }]);
  const waiting = disposed.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement);
  await disposed.transport.dispose();
  await expect(Promise.race([waiting.then(() => "resolved", () => "rejected"), new Promise(resolve => setTimeout(() => resolve("pending"), 500))])).resolves.not.toBe("pending");
  const unauthorized = await fixture({ batch: true, batchStatus: () => 401 }); unauthorized.transport.setTurnEvents(true);
  await expect(unauthorized.transport.promptRequest("outcome", outcome())).rejects.toMatchObject({ status: 401 });
});

const settledWithin = (promise: Promise<unknown>, ms = 600) => Promise.race([promise.then(() => "resolved", () => "rejected"), new Promise(resolve => setTimeout(() => resolve("pending"), ms))]);

it("turn-events-v1 (review 2, A): a 404 batch carrying events, then a failing per-frame history: the event must not wait", async () => {
  const f = await fixture(); f.transport.setTurnEvents(true); f.failHistory(true);
  const waiting = f.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement);
  await new Promise(resolve => setTimeout(resolve, 60));
  void f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }]);
  const state = await settledWithin(waiting);
  expect(state).not.toBe("pending");
});

it("turn-events-v1 (review 2, A2): same, event queued in the same tick as the frames", async () => {
  const f = await fixture(); f.transport.setTurnEvents(true); f.failHistory(true);
  const waiting = f.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement);
  const sent = f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }]);
  expect(await sent).toBe(false);
  const state = await settledWithin(waiting);
  expect(state).not.toBe("pending");
});

it("turn-events-v1 (review 2, B): more than 50 events behind a failing events-only batch all settle", async () => {
  const f = await fixture({ batch: true, batchStatus: () => 503 }); f.transport.setTurnEvents(true);
  const all = Array.from({ length: 51 }, () => f.transport.promptRequest("outcome", outcome()));
  const states = await Promise.all(all.map(p => settledWithin(p, 1500)));
  expect(states.filter(s => s === "pending")).toHaveLength(0);
});

it("turn-events-v1 (review 2, B2): more than 50 events, batch with frames failing 503", async () => {
  const f = await fixture({ batch: true, batchStatus: () => 503 }); f.transport.setTurnEvents(true);
  const all = Array.from({ length: 51 }, () => f.transport.promptRequest("outcome", outcome()));
  void f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }]);
  const states = await Promise.all(all.map(p => settledWithin(p, 1500)));
  expect(states.filter(s => s === "pending")).toHaveLength(0);
});

it("turn-events-v1 (review 2, B3): more than 50 events, batch-level 401", async () => {
  const f = await fixture({ batch: true, batchStatus: () => 401 }); f.transport.setTurnEvents(true);
  const all = Array.from({ length: 51 }, () => f.transport.promptRequest("outcome", outcome()));
  const states = await Promise.all(all.map(p => settledWithin(p, 1500)));
  expect(states.filter(s => s === "pending")).toHaveLength(0);
});

it("turn-events-v1 (review 2, C): a settled event leaves no abort listener on the caller's long-lived signal", async () => {
  const f = await fixture({ batch: true }); f.transport.setTurnEvents(true);
  const lifetime = new AbortController();
  for (let i = 0; i < 12; i++) await f.transport.promptRequest("outcome", outcome(), lifetime.signal);
  expect(getEventListeners(lifetime.signal, "abort")).toHaveLength(0);
});

it("turn-events-v1 (review 2, D): detached events go one after another: a hung outcome route delays the retirement", async () => {
  const f = await fixture({ batch: true, batchStatus: () => 503 }); f.transport.setTurnEvents(true);
  const original = vi.mocked(f.fetcher).getMockImplementation()!;
  vi.mocked(f.fetcher).mockImplementation((url, init) => {
    if (String(url).endsWith("/prompts/outcome")) { f.requests.push({ path: "outcome", body: null, authorized: true });
      return new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true })); }
    return original(url, init);
  });
  void f.transport.promptRequest("outcome", outcome()).catch(() => {});
  const retired = f.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement);
  const state = await settledWithin(retired, 1000);
  expect(state).not.toBe("pending");
});

it("turn-events-v1 (review 2, E): events wait behind a hanging (not yet failed) batch on the wire", async () => {
  const f = await fixture({ batch: true }); f.transport.setTurnEvents(true);
  const original = vi.mocked(f.fetcher).getMockImplementation()!;
  let hang = true;
  vi.mocked(f.fetcher).mockImplementation((url, init) => {
    if (hang && String(url).endsWith("/history/batch")) { f.requests.push({ path: "batch", body: JSON.parse(String(init!.body)), authorized: true });
      return new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true })); }
    return original(url, init);
  });
  void f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }]);
  await new Promise(resolve => setTimeout(resolve, 20));
  const sent = f.transport.promptRequest("outcome", outcome());
  // The bound behind a batch on the wire is 3 s, well before that batch's own 10 s timeout.
  const state = await settledWithin(sent, 4000);
  expect(state).not.toBe("pending");
});

it("turn-events-v1 (review 2, F): a persistent 400 on every batch: request counts stay bounded by the backoff, events are sent once", async () => {
  const f = await fixture({ batch: true, batchStatus: () => 400 }); f.transport.setTurnEvents(true);
  const sent = f.transport.promptRequest("outcome", outcome());
  const first = f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }]);
  expect(await first).toBe(false);
  expect(await sent).toEqual({ state: "completed" });
  await new Promise(resolve => setTimeout(resolve, 400));
  const batches = f.requests.filter(r => r.path === "batch");
  expect(batches.filter(r => r.body.events)).toHaveLength(1);
});

it("turn-events-v1 (review 2, G): an acknowledgement without event results (frames committed): frames replay at the same sequence, next history is +1", async () => {
  const f = await fixture({ batch: true }); f.transport.setTurnEvents(true);
  const original = vi.mocked(f.fetcher).getMockImplementation()!;
  vi.mocked(f.fetcher).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/history/batch")) { const body = JSON.parse(String(init!.body)); f.requests.push({ path: "batch", body, authorized: true });
      return Response.json({ sequence: body.sequence + body.frames.length - 1 }); }
    return original(url, init);
  });
  const sent = f.transport.promptRequest("outcome", outcome());
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }, { t: "history", chats: [{ id: "b" }] }])).toBe(true);
  expect(await sent).toEqual({ state: "completed" });
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "c" }] }])).toBe(true);
  const batches = f.requests.filter(r => r.path === "batch").map(r => ({ s: r.body.sequence, n: r.body.frames.length, e: r.body.events?.length ?? 0 }));
  expect(batches).toEqual([{ s: 1, n: 2, e: 1 }, { s: 1, n: 2, e: 0 }, { s: 3, n: 1, e: 0 }]);
});

it("turn-events-v1 (review 2, H): a lost reply for frames+events: frames replay alone at the same sequence, events once through their routes", async () => {
  const f = await fixture({ batch: true }); f.transport.setTurnEvents(true); f.loseReply();
  const sent = f.transport.promptRequest("outcome", outcome());
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }])).toBe(false);
  expect(await sent).toEqual({ state: "completed" });
  await expect.poll(() => f.requests.filter(r => r.path === "batch").length).toBe(2);
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "c" }] }])).toBe(true);
  const batches = f.requests.filter(r => r.path === "batch").map(r => ({ s: r.body.sequence, n: r.body.frames.length, e: r.body.events?.length ?? 0 }));
  expect(batches).toEqual([{ s: 1, n: 1, e: 1 }, { s: 1, n: 1, e: 0 }, { s: 2, n: 1, e: 0 }]);
});

it("turn-events-v1: off (not offered) or refused by the control plane (404), each event goes through its own route", async () => {
  const off = await fixture({ batch: true });
  expect(await off.transport.promptRequest("outcome", outcome())).toEqual({ state: "completed" });
  expect(off.requests.map(request => request.path)).toContain("outcome");
  expect(off.requests.some(request => request.path === "batch")).toBe(false);
  const rolledBack = await fixture(); rolledBack.transport.setTurnEvents(true);
  expect(await rolledBack.transport.contextRequest(`execution-leases/${CONTEXT}/retired`, retirement)).toEqual({ retired: true });
  expect(rolledBack.requests.filter(request => request.path === "batch")).toHaveLength(1);
  expect(rolledBack.requests.filter(request => request.path === "retired")).toHaveLength(1);
  expect(rolledBack.transport.historyBatchRefused).toBe(true);
  expect(await rolledBack.transport.promptRequest("outcome", outcome("accepted"))).toEqual({ state: "accepted" });
  expect(rolledBack.requests.filter(request => request.path === "batch")).toHaveLength(1);
});

it("history-batch-v1: a rolled-back control plane (404) gets the same frames at the same sequences, then no more batches", async () => {
  const f = await fixture();
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "a" }] }, { t: "history", chats: [{ id: "b" }] }])).toBe(true);
  expect(f.requests.filter(request => request.path === "batch")).toHaveLength(1);
  expect(f.requests.filter(request => request.path === "history").map(request => request.body.sequence)).toEqual([1, 2]);
  expect(f.transport.historyBatchRefused).toBe(true);
  expect(await f.transport.sendHistoryBatch([{ t: "history", chats: [{ id: "c" }] }])).toBe(true);
  expect(f.requests.filter(request => request.path === "batch")).toHaveLength(1);
  expect(f.requests.filter(request => request.path === "history").at(-1)!.body.sequence).toBe(3);
});

it("retries a lost history acknowledgement with the same boot, sequence and rows before sending a new snapshot", async () => {
  const f = await fixture(); f.loseReply();
  expect(await f.transport.send({ t: "history", chats: [{ id: "chat" }] })).toBe(false);
  await expect.poll(() => f.requests.filter(request => request.path === "history").length).toBe(2);
  const writes = f.requests.filter(request => request.path === "history");
  expect(writes[0]!.body).toEqual(writes[1]!.body);
  expect(writes[0]!.body.sequence).toBe(1);
  await f.transport.send({ t: "history", chatDeletions: ["other"] });
  expect(f.requests.filter(request => request.path === "history").at(-1)!.body.sequence).toBe(2);
  expect(f.incoming.filter(frame => frame.t === "config").length).toBeGreaterThan(1);
});
it("repairs missed login pushes through activity and replaces credentials with the latest revision", async () => {
  const f = await fixture(); f.revise("4");
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => f.incoming.at(-1)?.loginRevision).toBe("4");
  expect(f.requests.some(request => request.path === "config")).toBe(true);
});
it("retains a history retry whose timer fires during an earlier configuration repair", async () => {
  const f = await fixture(), original = vi.mocked(f.fetcher).getMockImplementation()!;
  let release!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(f.fetcher).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/config") && !held) { held = true; await gate; }
    return original(url, init);
  });
  try {
    f.loseReply();
    expect(await f.transport.send({ t: "history", chats: [{ id: "first" }] })).toBe(false);
    await expect.poll(() => held).toBe(true);
    f.loseReply();
    expect(await f.transport.send({ t: "history", chats: [{ id: "second" }] })).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 40));
    release();
    await expect.poll(() => f.requests.filter(request => request.path === "history" && request.body.sequence === 2).length).toBe(2);
  } finally { release(); }
});
describe("live-waiting-v1", () => {
  const reports = (f: Awaited<ReturnType<typeof fixture>>) => f.requests.filter(request => request.path === "activity").map(request => request.body);
  it("sends the waiting set once per change, never on busy repeats or the pulse, and not unless offered", async () => {
    const f = await fixture();
    vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    // An older control plane offers nothing: the set never leaves the worker.
    f.transport.setWaiting(["a"]);
    await f.transport.send({ t: "idle", idle: false });
    await expect.poll(() => reports(f)).toEqual([{ idle: false }]);
    f.transport.setLiveWaiting(true);
    await expect.poll(() => reports(f).length).toBe(2);
    expect(reports(f)[1]).toEqual({ idle: false, waiting: { seq: 1, chats: ["a"] } });
    for (let i = 0; i < 20; i++) await f.transport.send({ t: "idle", idle: false });
    f.transport.setWaiting(["a"]);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect.poll(() => reports(f).length).toBeGreaterThan(2);
    expect(reports(f).slice(2).every(body => !("waiting" in body))).toBe(true);
    const before = reports(f).length;
    // A change inside the busy-repeat window still goes at once, whole and sorted.
    f.transport.setWaiting(["b", "a", "b"]);
    await expect.poll(() => reports(f).length).toBe(before + 1);
    expect(reports(f).at(-1)).toEqual({ idle: false, waiting: { seq: 2, chats: ["a", "b"] } });
    f.transport.setWaiting([]);
    await expect.poll(() => reports(f).at(-1)).toEqual({ idle: false, waiting: { seq: 3, chats: [] } });
  });

  it("folds a change into the idle report it accompanies", async () => {
    const f = await fixture();
    f.transport.setLiveWaiting(true);
    await expect.poll(() => reports(f)).toEqual([{ idle: true, waiting: { seq: 0, chats: [] } }]);
    f.transport.setWaiting(["a"], false);
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => reports(f).length).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reports(f)).toEqual([{ idle: true, waiting: { seq: 0, chats: [] } }, { idle: true, waiting: { seq: 1, chats: ["a"] } }]);
  });

  it("resends after a refused report and once after reconnecting, until the control plane confirms it", async () => {
    let refuse = 1;
    const f = await fixture({ activityStatus: body => body.waiting && refuse-- > 0 ? 503 : undefined });
    f.transport.setLiveWaiting(true);
    await expect.poll(() => reports(f).filter(body => "waiting" in body).length).toBe(2);
    expect(reports(f).filter(body => "waiting" in body)).toEqual([{ idle: true, waiting: { seq: 0, chats: [] } }, { idle: true, waiting: { seq: 0, chats: [] } }]);
    expect(f.requests.filter(request => request.path === "config").length).toBeGreaterThanOrEqual(1);
  });

  it("keeps a set the control plane did not confirm pending, and resends it only with its next ordinary report", async () => {
    let confirm = false;
    const f = await fixture({ waitingConfirmed: () => confirm });
    vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    f.transport.setWaiting(["a"]);
    f.transport.setLiveWaiting(true);
    await expect.poll(() => reports(f).filter(body => "waiting" in body).length).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reports(f)).toEqual([{ idle: true, waiting: { seq: 1, chats: ["a"] } }]);
    // An ordinary report carries it again; busy repeats inside the window do not hurry it.
    await f.transport.send({ t: "idle", idle: false });
    await expect.poll(() => reports(f).length).toBe(2);
    for (let i = 0; i < 20; i++) await f.transport.send({ t: "idle", idle: false });
    await vi.advanceTimersByTimeAsync(100);
    expect(reports(f)).toEqual([{ idle: true, waiting: { seq: 1, chats: ["a"] } }, { idle: false, waiting: { seq: 1, chats: ["a"] } }]);
    // Once a report lands where it is offered, it is confirmed and not sent again.
    confirm = true;
    await vi.advanceTimersByTimeAsync(60_000);
    const landed = reports(f).findIndex((body, i) => i >= 2 && "waiting" in body);
    expect(landed).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reports(f).slice(landed + 1).every(body => !("waiting" in body))).toBe(true);
  });

  it("carries the set over the relay's activity frame", async () => {
    const f = await fixture(), socket = await connectRelay(f), frames: any[] = [];
    socket.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.t !== "activity") return;
      frames.push(frame);
      socket.send(JSON.stringify({ t: "activity-reply", id: frame.id, loginRevision: "0", state: "running", prompts: false, waiting: frame.waiting?.seq }));
    });
    socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
    f.transport.setLiveWaiting(true);
    f.transport.setWaiting(["a"]);
    await expect.poll(() => frames.map(frame => frame.waiting)).toContainEqual({ seq: 1, chats: ["a"] });
    expect(f.requests.filter(request => request.path === "activity")).toEqual([]);
  });
});

it("throttles busy activity and still heartbeats while idle", async () => {
  const f = await fixture();
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  // Sending idle also schedules the unconditional heartbeat after bootstrap.
  await f.transport.send({ t: "idle", idle: false });
  for (let i = 0; i < 100; i++) await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => f.requests.filter(request => request.path === "activity").length).toBe(1);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => f.requests.filter(request => request.path === "activity").length).toBe(2);
  await new Promise(resolve => setImmediate(resolve));
  const before = f.requests.filter(request => request.path === "activity").length;
  await vi.advanceTimersByTimeAsync(60_000);
  await expect.poll(() => f.requests.filter(request => request.path === "activity").length).toBeGreaterThan(before);
});
it.each([false, true])("refreshes the sleep clock once after work ends (push signals: %s)", async pushSignals => {
  const f = await fixture();
  f.transport.setPushSignals(pushSignals);
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  const reports = () => f.requests.filter(request => request.path === "activity").map(request => request.body.idle);
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(reports).toEqual([false]);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(reports).toEqual([false, false]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(reports().at(-1)).toBe(true);
  expect(reports().filter(idle => !idle)).toHaveLength(2);
});
// After "nothing is going on" the server counts five minutes instead of fifteen, so new work may not wait for the busy repeat.
it("tells new work at once when the last word was that nothing is going on", async () => {
  // The pulse that says so comes 100 seconds from now.
  const f = await fixture({ heartbeatPhase: Date.now() - 200_000 });
  f.transport.setPushSignals(true);
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const reports = () => f.requests.filter(request => request.path === "activity").map(request => request.body.idle);
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(reports).toEqual([false]);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(reports).toEqual([false, false]);
  // Nothing was said yet: work that goes on is repeated after five minutes as before.
  await f.transport.send({ t: "idle", idle: false });
  await new Promise(resolve => setImmediate(resolve));
  expect(reports()).toEqual([false, false]);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(reports).toEqual([false, false, false]);
  await vi.advanceTimersByTimeAsync(101_000);
  await expect.poll(reports).toEqual([false, false, false, true]);
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(reports).toEqual([false, false, false, true, false]);
  await f.transport.send({ t: "idle", idle: false });
  await new Promise(resolve => setImmediate(resolve));
  expect(reports()).toHaveLength(5);
});
it.each(["answered", "lost"])("tells work that starts while that word is still on its way (%s)", async outcome => {
  const f = await fixture(), socket = await connectRelay(f), reports: boolean[] = [];
  let word: { id: string } | undefined;
  const answer = (id: string) => socket.send(JSON.stringify({ t: "activity-reply", id, loginRevision: "0", state: "running", prompts: false }));
  socket.on("message", raw => {
    const frame = JSON.parse(String(raw));
    if (frame.t !== "activity") return;
    reports.push(frame.idle);
    if (frame.idle && !word) word = frame; else answer(frame.id);
  });
  socket.send(JSON.stringify({ t: "push", prompts: true })); await socketBoundary(socket);
  f.transport.setPushSignals(true);
  await f.transport.send({ t: "idle", idle: false });
  await expect.poll(() => reports).toEqual([false]);
  await f.transport.send({ t: "idle", idle: true });
  await expect.poll(() => reports).toEqual([false, false]);
  await socketBoundary(socket);
  void f.transport["activity"]();
  await expect.poll(() => word).toBeDefined();
  await f.transport.send({ t: "idle", idle: false });
  if (outcome === "answered") answer(word!.id); else socket.terminate();
  const told = () => [...reports, ...f.requests.filter(request => request.path === "activity").map(request => request.body.idle)];
  await expect.poll(() => told().at(-1), { timeout: 8_000 }).toBe(false);
  expect(told().filter(idle => !idle)).toHaveLength(3);
});
it("requires HTTPS away from loopback and rejects credentials or query parameters in API URLs", () => {
  for (const apiUrl of ["http://elsewhere.test", "https://user:password@api.test", "https://api.test?token=synthetic", "https://api.test/p/zd-1/#fragment"])
    expect(() => new HybridTransport({ apiUrl, workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64) })).toThrow("Invalid worker API URL");
});
it.each([
  // A Zeros Dev preview's router strips /p/<slot>/<lease> before the control plane sees the request.
  ["https://dev-api.example.test/p/zd-1/0123456789ab", "https://dev-api.example.test/p/zd-1/0123456789ab/v2/cloud/worker/hello"],
  ["https://dev-api.example.test/p/zd-1/0123456789ab/", "https://dev-api.example.test/p/zd-1/0123456789ab/v2/cloud/worker/hello"],
  ["https://api.example.test", "https://api.example.test/v2/cloud/worker/hello"],
  ["https://api.example.test/", "https://api.example.test/v2/cloud/worker/hello"],
])("keeps the API base %s's path when it calls the control plane", async (apiUrl, expected) => {
  const directory = await mkdtemp(join(tmpdir(), "hybrid-base-path-")), tokenFile = join(directory, "token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const urls: string[] = [];
  const transport = new HybridTransport({ apiUrl, workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64), tokenFile,
    publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0,
    retryBaseMs: 10, retryMaxMs: 10, fetch: async url => { urls.push(String(url)); return new Response(null, { status: 503 }); } });
  cleanups.push(async () => { await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
  transport.start({ open: async () => {}, close: () => {}, frame: async () => {} });
  await expect.poll(() => urls.length).toBeGreaterThan(0);
  expect(urls[0]).toBe(expected);
});
it("asks the control plane for an activated context's own GitHub credential: the request keeps its contextId", async () => {
  const f = await fixture();
  const contextId = randomUUID(), id = randomUUID();
  await f.transport.send({ t: "request", id, kind: "github-token", purpose: "git", contextId });
  await expect.poll(() => f.incoming.some(frame => frame.t === "reply" && frame.id === id)).toBe(true);
  expect(f.requests.find(request => request.path === "github-token")!.body).toEqual({ purpose: "git", contextId });
});
it("sends its safety heartbeat at its phase: a phase due now adds exactly one more activity", async () => {
  // The flake's mechanism, made deterministic: a random boot phase could fall inside a test.
  const f = await fixture({ heartbeatPhase: Date.now() - 59_950 });
  await expect.poll(() => f.requests.filter(request => request.path === "activity").length, { timeout: 3_000 }).toBeGreaterThanOrEqual(1);
});

/** Transport parity (PR #1055): an activated GitHub request lost its contextId only on the real HTTP carrier. Every
 * worker → control-plane request the protocol lets carry a context must reach the HTTP body unchanged. The set is
 * enumerated from the protocol's schemas, so a new context-carrying schema fails here until it is classified. */
describe("worker → control plane context parity", () => {
  const contextual = () => {
    const found = new Set<string>();
    const walk = (schema: any, label: string, seen = new Set<unknown>()): void => {
      if (!schema?._zod || seen.has(schema)) return; seen.add(schema);
      const def = schema._zod.def;
      if (def.type === "object") {
        const keys = Object.keys(def.shape);
        const t = def.shape.t?._zod?.def?.values ? `[t=${[...def.shape.t._zod.def.values].join("|")}]` : "";
        if (keys.includes("contextId") || keys.includes("contextIds")) found.add(`${label}${t}`);
        for (const [key, value] of Object.entries(def.shape)) walk(value, `${label}.${key}`, seen);
      } else if (def.type === "union") for (const option of def.options) walk(option, label, seen);
      else for (const key of ["in", "out", "innerType", "element"]) if (def[key]) walk(def[key], label, seen);
    };
    for (const [name, value] of Object.entries({ ...relayProtocol, ...notifyProtocol })) walk(value, name);
    return found;
  };
  const C = "66666666-6666-4666-8666-666666666666", M = "77777777-7777-4777-8777-777777777777";
  /** Control plane → worker shapes (replies and control frames): nothing to forward. */
  const INBOUND = new Set(["CloudV2BeginActiveReplySchema", "CloudV2BootstrapLeaseSchema", "CloudV2ClientLeaseSchema", "CloudV2ControlFrameSchema[t=open]",
    "CloudV2ControlFrameSchema[t=revoke-context]", "CloudV2RenewReplySchema.leases", "CloudV2TerminalLeaseSchema", "CloudV2TurnLeaseSchema", "CloudV2AuthorityReplySchema.ended"]);
  type Case = { schema: any; sample: Record<string, unknown>; framing?: string[]; path: string; send: (transport: HybridTransport, sample: any) => Promise<unknown>;
    /** Where the sample sits in the request body when it is not the body itself. */
    within?: (body: any) => unknown };
  const REQUESTS: Record<string, Case> = {
    "CloudV2WorkerActivitySchema.planUsage": { get schema() { return relayProtocol.CloudV2WorkerActivitySchema.shape.planUsage.unwrap().element; }, path: "activity",
      sample: { provider: "codex", loginRevision: "0", contextId: C, observedAt: 1800014400000, plan: "plus", windows: null },
      send: (transport, sample) => { transport.reportPlanUsage(sample); return transport.send({ t: "idle", idle: true }); },
      within: body => body.planUsage[0] },
    "CloudV2WorkerFrameSchema[t=request]": { schema: relayProtocol.CloudV2WorkerFrameSchema, framing: ["t", "id", "kind"], path: "github-token",
      sample: { t: "request", id: M, kind: "github-token", purpose: "gh", failedTokenSha256: "a".repeat(64), contextId: C, repository: "withso/web" },
      send: (transport, sample) => transport.send(sample) },
    "CloudV2BootstrapLeaseRequestSchema": { schema: relayProtocol.CloudV2BootstrapLeaseRequestSchema, path: "bootstrap-lease", sample: { contextId: C },
      send: (transport, sample) => transport.contextRequest("bootstrap-lease", sample) },
    "CloudV2AuthorityRequestSchema": { schema: relayProtocol.CloudV2AuthorityRequestSchema, path: "authority", sample: { acked: "3", contextIds: [C, M], check: true },
      send: (transport, sample) => transport.contextRequest("execution-leases/authority", sample) },
    "CloudV2RenewRequestSchema": { schema: relayProtocol.CloudV2RenewRequestSchema, path: "renew", sample: { contextIds: [C, M] },
      send: (transport, sample) => transport.contextRequest("execution-leases/renew", sample) },
    "CloudV2TurnLeaseRequestSchema": { schema: relayProtocol.CloudV2TurnLeaseRequestSchema, path: "turn-lease",
      sample: { chatId: "chat", userMessageId: M, dispatchId: M, generation: "1", contextId: C },
      send: (transport, sample) => transport.contextRequest("turn-lease", sample) },
    "CloudV2TurnEventSchema[t=retired]": { schema: relayProtocol.CloudV2TurnEventSchema, path: "batch",
      sample: { t: "retired", contextId: C, retired: { retirementId: M, reason: "operation_done", processes: 0 } },
      send: (transport, sample) => { transport.setTurnEvents(true); return transport.contextRequest(`execution-leases/${C}/retired`, sample.retired); },
      within: body => body.events[0] },
    "NotifyUserWorkerRequestSchema": { schema: notifyProtocol.NotifyUserWorkerRequestSchema, path: "notifications",
      sample: { title: "Done", message: "Ready", kind: "review", notificationId: M, chatId: "chat", userMessageId: M, executionId: "execution", contextId: C },
      send: (transport, sample) => transport.notifyUser(sample) },
  };

  it("classifies every context-carrying protocol schema as forwarded (with a case below) or control plane → worker", () => {
    const found = contextual();
    expect([...found].filter(label => !INBOUND.has(label) && !REQUESTS[label])).toEqual([]);
    expect([...INBOUND, ...Object.keys(REQUESTS)].filter(label => !found.has(label))).toEqual([]);
  });

  it.each(Object.keys(REQUESTS))("forwards %s to the control plane with every field, contextId included", async label => {
    const { schema, sample, framing = [], path, send, within = (body: unknown) => body } = REQUESTS[label]!;
    expect(schema.safeParse(sample).success).toBe(true);
    const shape = (schema._zod.def.type === "object" ? schema : schema._zod.def.options.find((option: any) => [...(option._zod.def.shape.t?._zod.def.values ?? [])].includes(sample.t)))._zod.def.shape;
    // The sample sets every field the schema allows, so a new field is compared too.
    expect(Object.keys(shape).filter(key => !(key in sample))).toEqual([]);
    const f = await fixture(path === "activity" ? { config: { planUsage: 1 } } : {});
    await send(f.transport, sample).catch(() => {});
    await expect.poll(() => f.requests.find(request => request.path === path)).toBeDefined();
    const expected = Object.fromEntries(Object.entries(sample).filter(([key]) => !framing.includes(key)));
    expect(within(f.requests.find(request => request.path === path)!.body)).toEqual(expected);
  });

  it("forwards the context of the requests whose shapes live outside the protocol: terminal, client and retirement leases, local commands, MCP authorization", async () => {
    const f = await fixture();
    const cases: Array<[string, () => Promise<unknown>, Record<string, unknown>]> = [
      ["terminal-lease", () => f.transport.contextRequest("terminal-lease", { clientId: M, terminalId: "t", requestId: "r" }), { clientId: M, terminalId: "t", requestId: "r" }],
      ["client-lease", () => f.transport.contextRequest("client-lease", { clientId: M, requestId: "r", operation: "git.push" }), { clientId: M, requestId: "r", operation: "git.push" }],
      ["retired", () => f.transport.contextRequest(`execution-leases/${C}/retired`, { retirementId: M, reason: "operation_done", processes: 0 }), { retirementId: M, reason: "operation_done", processes: 0 }],
      ["authorization", () => f.transport.mcpAuthorization(M, true, undefined, C), { force: true, contextId: C }],
    ];
    for (const [path, send, body] of cases) {
      await send().catch(() => {});
      await expect.poll(() => f.requests.find(request => request.path === path)?.body).toEqual(body);
    }
    const controller = new AbortController();
    const local = f.transport.localCommand({ chatId: "chat", executionId: "execution", input: { command: "pwd" } as never, contextId: C }, controller.signal).catch(() => {});
    await expect.poll(() => f.requests.find(request => request.path === "local-commands")?.body).toMatchObject({ chatId: "chat", executionId: "execution", contextId: C });
    controller.abort(); await local;
  });
});

it("R1: a negotiated 60 s pull keeps its HTTP request open past 35 s and is bounded just past its wait", async () => {
  const f = await fixture();
  let abortedAt: number | undefined;
  const started = { at: 0 };
  let requestStarted!: () => void;
  const ready = new Promise<void>(resolve => { requestStarted = resolve; });
  vi.mocked(f.fetcher).mockImplementationOnce(async (_url, init) => new Promise<Response>((_, reject) => {
    started.at = Date.now();
    init!.signal!.addEventListener("abort", () => { abortedAt = Date.now(); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    requestStarted();
  }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const pending = f.transport.promptRequest("pull", { waitMs: 60_000, held: [] }).catch(() => "aborted");
    await ready;
    expect(started.at).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(abortedAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(abortedAt! - started.at).toBeGreaterThanOrEqual(60_000);
    expect(abortedAt! - started.at).toBeLessThanOrEqual(75_000);
    expect(await pending).toBe("aborted");
  } finally { vi.useRealTimers(); }
});

it("history-digest-v1: the digests read is authenticated exactly like the history POST", async () => {
  const f = await fixture();
  vi.mocked(f.fetcher).mockImplementationOnce(async (url, init) => {
    expect(new URL(String(url)).pathname).toBe("/v2/cloud/worker/history/digests");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-worker-token");
    expect(new Headers(init?.headers).get("x-zeros-worker-boot")).toBe(f.transport.bootId);
    return Response.json({ chats: [] });
  });
  expect(await f.transport.historyDigests()).toEqual({ chats: [] });
});

describe("boot-timings-v1 (one wake on one timing line)", () => {
  const bootPhases = ["worker_listening", "worker_hello_sent", "worker_hello_acked", "worker_applied_ready", "worker_first_inbound"];
  const timings = (f: Awaited<ReturnType<typeof fixture>>) => f.requests.filter(request => request.path === "timing");
  const records = (f: Awaited<ReturnType<typeof fixture>>) => timings(f).flatMap(request => request.body?.records ?? [request.body]);
  const boot = (f: Awaited<ReturnType<typeof fixture>>) => records(f).filter(record => bootPhases.includes(record?.phase));

  it("opted in, startup goes as ONE batch after applied-ready (marks and durations), and the first accepted relay as a later batch", async () => {
    let transport!: HybridTransport;
    const f = await fixture({ config: { bootTimings: 1 }, onFrame: frame => {
      // A duration measured during configuration joins the startup batch.
      if (frame.t === "config") transport.reportTiming({ phase: "worker_configure", durationMs: 42 });
    } });
    transport = f.transport;
    await expect.poll(() => timings(f).length).toBe(1);
    const startup = timings(f)[0]!.body;
    expect(relayProtocol.CloudV2WorkerTimingRequestSchema.parse(startup)).toEqual(startup);
    expect(startup.records.map((record: { phase: string }) => record.phase).sort())
      .toEqual(["worker_applied_ready", "worker_configure", "worker_hello_acked", "worker_hello_sent", "worker_listening"]);
    await connectRelay(f); await connectRelay(f);
    await expect.poll(() => timings(f).length).toBe(2);
    const by = Object.fromEntries(boot(f).map(record => [record.phase, record]));
    for (const phase of bootPhases)
      expect(relayProtocol.CloudV2WorkerBootTimingSchema.parse(by[phase])).toMatchObject({ bootId: f.transport.bootId, helloSequence: 1 });
    expect(by.worker_listening.uptimeMs).toBeLessThanOrEqual(by.worker_hello_sent.uptimeMs);
    expect(by.worker_hello_sent.uptimeMs).toBeLessThanOrEqual(by.worker_hello_acked.uptimeMs);
    expect(by.worker_hello_acked.uptimeMs).toBeLessThanOrEqual(by.worker_applied_ready.uptimeMs);
    expect(by.worker_first_inbound).toMatchObject({ firstStatus: 101, refusedBefore: 0 });
    expect(f.requests.find(request => request.path === "hello")?.body).not.toHaveProperty("bootTimings");
  });

  it("an older control plane (no config.bootTimings) gets no boot mark and keeps single duration posts", async () => {
    const f = await fixture();
    await connectRelay(f);
    f.transport.reportTiming({ phase: "worker_checkout", durationMs: 10 });
    await f.transport.send({ t: "idle", idle: false });
    await expect.poll(() => f.requests.some(request => request.path === "activity")).toBe(true);
    await expect.poll(() => timings(f).length).toBe(1);
    expect(timings(f)[0]!.body).toEqual({ phase: "worker_checkout", durationMs: 10 });
    expect(boot(f)).toEqual([]);
  });

  it("a failed timing batch never reconnects or re-registers", async () => {
    const f = await fixture({ config: { bootTimings: 1 } });
    await expect.poll(() => timings(f).length).toBe(1);
    let releaseTiming!: () => void, timingReadStarted!: () => void;
    const timingToken = new Promise<string>(resolve => { releaseTiming = () => resolve("synthetic-worker-token"); });
    const timingRead = new Promise<void>(resolve => { timingReadStarted = resolve; });
    // Independent token reads may let activity reach fetch before the timing batch.
    vi.spyOn(workerToken, "readWorkerToken").mockImplementationOnce(() => { timingReadStarted(); return timingToken; });
    const failures: string[] = [];
    const fetcher = vi.mocked(f.fetcher).getMockImplementation()!;
    vi.mocked(f.fetcher).mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname !== "/v2/cloud/worker/timing") return fetcher(url, init);
      failures.push(new URL(String(url)).pathname.split("/").at(-1)!);
      return new Response(null, { status: 503 });
    });
    try {
      await connectRelay(f); await timingRead;
      await f.transport.send({ t: "idle", idle: false });
      await expect.poll(() => vi.mocked(f.fetcher).mock.calls.some(([url]) => new URL(String(url)).pathname.endsWith("/activity"))).toBe(true);
      releaseTiming();
      await expect.poll(() => vi.mocked(f.fetcher).mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith("/timing"))).toHaveLength(2);
      expect(failures).toEqual(["timing"]);
      expect(f.requests.some(request => request.path === "activity")).toBe(true);
      expect(f.requests.filter(request => request.path === "hello")).toHaveLength(1);
      expect(f.requests.filter(request => request.path === "config")).toHaveLength(0);
    } finally { releaseTiming(); }
  });

  it("tells the first accepted relay apart from refusals before it", async () => {
    const f = await fixture({ config: { bootTimings: 1 } });
    const refused = new WebSocket(`ws://127.0.0.1:${f.port}/v2/worker/bridge`, "zeros.cloud.v2.worker", { headers: { "X-Zeros-Worker-Auth": "v1.bad.bad" } });
    await new Promise<void>(resolve => { refused.once("error", () => resolve()); refused.once("unexpected-response", () => resolve()); });
    refused.terminate();
    await connectRelay(f);
    await expect.poll(() => boot(f).find(record => record.phase === "worker_first_inbound")).toMatchObject({ firstStatus: 401, refusedBefore: 1 });
  });

  it("a listener that cannot start for a missing key file logs a distinct line instead of binding late silently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hybrid-transport-keys-")), tokenFile = join(directory, "token");
    await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
    const lines: string[] = [];
    const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64),
      tokenFile, publicKeysFile: join(directory, "missing-worker-auth.json"), port: 0, fetch: vi.fn(async () => new Response(null, { status: 404 })),
      retryBaseMs: 10, retryMaxMs: 20, heartbeatPhase: Date.now(), log: line => lines.push(line) });
    cleanups.push(async () => { await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
    transport.start({ open: async () => {}, close: () => {}, frame: async () => {} });
    await expect.poll(() => lines.some(line => /^boot listener-failed reason=missing uptime=\d+ boot=[0-9a-f-]{36}$/.test(line))).toBe(true);
  });
});

it("sends private replies on the authenticated worker path with the current boot", async () => {
  const { transport, requests, fetcher } = await fixture();
  const reply = { chatId: randomUUID(), userMessageId: randomUUID(), deliveryId: randomUUID(), text: "Done" };
  await transport.botReply(reply, new AbortController().signal);
  expect(requests).toContainEqual(expect.objectContaining({ path: "bot-reply", authorized: true, body: reply }));
  const call = vi.mocked(fetcher).mock.calls.find(([url]) => String(url).endsWith("/v2/cloud/worker/bot-reply"))!;
  expect(call[1]?.method).toBe("POST");
  expect(new Headers(call[1]?.headers).get("X-Zeros-Worker-Boot")).toBe(transport.bootId);
});

it("posts project reads with the authenticated worker boot and delivery", async () => {
  const { transport, requests, fetcher } = await fixture();
  const body = { chatId: randomUUID(), userMessageId: randomUUID(), deliveryId: randomUUID(), query: { kind: "projects" as const } };
  await expect(transport.botSource(body, new AbortController().signal)).resolves.toEqual({ projects: [], total: 0 });
  expect(requests).toContainEqual(expect.objectContaining({ path: "bot-source", authorized: true, body }));
  const call = vi.mocked(fetcher).mock.calls.find(([url]) => String(url).endsWith("/v2/cloud/worker/bot-source"))!;
  expect(call[1]?.method).toBe("POST");
  expect(new Headers(call[1]?.headers).get("X-Zeros-Worker-Boot")).toBe(transport.bootId);
});

describe("plan-usage-v1", () => {
  const reading = { loginRevision: "0", provider: "claude" as const, observedAt: Date.now(), plan: null,
    windows: [{ id: "five-hour", usedPercent: 90, resetsAt: null }] };
  it.each([false, true])("sends observations once over private activity only with an offer (%s)", async offered => {
    const f = await fixture({ config: offered ? { planUsage: 1 } : {} });
    f.transport.reportPlanUsage(reading);
    await f.transport.send({ t: "idle", idle: true });
    const reports = () => f.requests.filter(r => r.path === "activity").map(r => r.body);
    await expect.poll(reports).toEqual([offered ? { idle: true, planUsage: [reading] } : { idle: true }]);
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => reports().length).toBe(2);
    expect(reports()[1]).toEqual({ idle: true });
  });

  it("keeps a sparse weekly window through a burst of updates and never sends it to the relay", async () => {
    const f = await fixture({ config: { planUsage: 1 } });
    const socket = await connectRelay(f), frames: unknown[] = [];
    socket.on("message", raw => frames.push(JSON.parse(String(raw))));
    socket.send(JSON.stringify({ t: "push", prompts: true }));
    await socketBoundary(socket);
    const weekly = { ...reading, windows: [{ id: "weekly", usedPercent: 5, resetsAt: null }] };
    f.transport.reportPlanUsage(weekly);
    for (let n = 0; n <= 90; n++) f.transport.reportPlanUsage({ ...reading, windows: [{ ...reading.windows[0]!, usedPercent: n }] });
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => f.requests.find(r => r.path === "activity")?.body.planUsage).toEqual([weekly, reading]);
    expect(JSON.stringify(frames)).not.toMatch(/usedPercent|planUsage/);
  });

  it("keeps the plan's own observation time when the next Codex update only has a window", async () => {
    const f = await fixture({ config: { planUsage: 1 } });
    const early = { ...reading, provider: "codex" as const, plan: "plus" };
    const later = { ...early, plan: null, observedAt: early.observedAt + 1000 };
    f.transport.reportPlanUsage(early);
    f.transport.reportPlanUsage(later);
    f.transport.reportPlanUsage({ ...later, windows: null });
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => f.requests.some(r => r.path === "activity")).toBe(true);
    expect(f.requests.find(r => r.path === "activity")?.body.planUsage)
      .toEqual(expect.arrayContaining([{ ...early, windows: null }, later]));
  });

  it("repairs a missed push when a reading takes the safety pulse over HTTP", async () => {
    const f = await idleInbox(true);
    const pulls = () => f.requests.filter(request => request.path === "pull").map(request => request.body.waitMs);
    f.nextWait(); f.socket.send(JSON.stringify({ t: "prompts" })); await f.wait();
    expect(pulls()).toEqual([0, 0]);
    f.transport.reportPlanUsage(reading);
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(pulls, { timeout: 2000 }).toEqual([0, 0, 0]);
    expect(f.requests.find(r => r.path === "activity")?.body.planUsage).toEqual([reading]);
  });

  it.each([false, true])("retries a 503 with the original timestamp unless superseded (%s)", async supersede => {
    let attempts = 0;
    const f = await fixture({ config: { planUsage: 1 }, activityStatus: () => ++attempts === 1 ? 503 : undefined });
    const first = { ...reading, windows: [{ ...reading.windows[0]!, usedPercent: 99 }] };
    const next = { ...reading, observedAt: first.observedAt + 1 };
    const reports = () => f.requests.filter(r => r.path === "activity").map(r => r.body.planUsage);
    f.transport.reportPlanUsage(first);
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => reports().length).toBe(1);
    if (supersede) f.transport.reportPlanUsage(next);
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => reports().length).toBe(2);
    expect(reports()).toEqual([[first], [supersede ? next : first]]);
    await f.transport.send({ t: "idle", idle: true });
    await expect.poll(() => reports().length).toBe(3);
    expect(reports()[2]).toBeUndefined();
  });

  it("retries ordinary activity without readings on a rolled-back control plane", async () => {
    const f = await fixture({ config: { planUsage: 1 }, activityStatus: body => body.planUsage ? 400 : undefined });
    f.transport.reportPlanUsage(reading);
    await f.transport.send({ t: "idle", idle: false });
    await expect.poll(() => f.requests.filter(r => r.path === "activity").map(r => r.body))
      .toEqual([{ idle: false, planUsage: [reading] }, { idle: false }]);
  });
});

it.each([10, -40])("sends progress without the machine clock when it is %i minutes off", async minutes => {
  expect((await fixture()).transport.reportAgentProgress).toBeUndefined();
  const { transport, requests } = await fixture({ agentProgress: true });
  const deliveryId = randomUUID();
  const now = Date.now, clock = vi.spyOn(Date, "now").mockImplementation(() => now() + minutes * 60_000);
  try {
    transport.reportAgentProgress!(deliveryId);
    await expect.poll(() => requests.filter(r => r.path === "agent-progress"))
      .toEqual([{ path: "agent-progress", body: { deliveryId }, authorized: true }]);
  } finally { clock.mockRestore(); }
});

it("reports only an empty, authenticated program observation after opt-in", async () => {
  expect((await fixture()).transport.reportProgramActivity).toBeUndefined();
  const { transport, requests } = await fixture({ programActivity: true });
  transport.reportProgramActivity!();
  await expect.poll(() => requests.filter(r => r.path === "program-activity"))
    .toEqual([{ path: "program-activity", body: {}, authorized: true }]);
});

it.each([false, true])("requests a single boot-bound Drive ticket with private=%s", async (privateDrive) => {
  const f = await fixture(),
    project = randomUUID(),
    signal = new AbortController().signal;
  vi.mocked(f.fetcher).mockImplementationOnce(async (url, init) => {
    expect(String(url)).toMatch(/\/drive\/ticket$/);
    expect(new Headers(init?.headers).get("x-zeros-worker-boot")).toBe(f.transport.bootId);
    expect(JSON.parse(String(init?.body))).toEqual({
      projects: [{ project, kind: privateDrive ? "both" : "project" }],
    });
    return Response.json({ ticket: "fixture" });
  });
  expect(await f.transport.driveTicket({ project, private: privateDrive }, signal)).toEqual({ ticket: "fixture" });
  vi.mocked(f.fetcher).mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await f.transport.driveTicket({ project, private: privateDrive }, signal)).toEqual({ refused: 403 });
});
