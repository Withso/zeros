import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { CloudV2ControlFrame } from "@zeros/protocol/cloud-v2-relay";
import { CLOUD_V2_MAX_FRAME_BYTES } from "@zeros/protocol/cloud-v2-relay";
import type { DesignEngineHandler } from "../design";
import { InboundBridge, type DesignEngineHost, type SyncContexts } from "../inbound-bridge";

const key = generateKeyPairSync("ed25519"), workspaceId = randomUUID(), bootId = randomUUID();
const device = "22222222-2222-4222-8222-222222222222", person = "44444444-4444-4444-8444-444444444444";
const ctx = "66666666-6666-4666-8666-666666666666";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
let clock = Date.now();
function grant(extra: Record<string, unknown>, iatOffset = 0): string {
  const now = Math.floor(clock / 1000) + iatOffset;
  const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat: now, exp: now + 60, jti: randomUUID(), ...extra })).toString("base64url")}`;
  return `${body}.${sign(null, Buffer.from(body), key.privateKey).toString("base64url")}`;
}
const readGrant = (extra: Record<string, unknown> = {}, iatOffset = 0) => grant({ scope: "read", sub: person, dev: device, ...extra }, iatOffset);
const terminalGrant = () => grant({ scope: "terminal", sub: person, dev: device });
const syncGrant = () => grant({ scope: "sync", sub: person, dev: device });
const controlGrant = () => grant({});
const READ = ["/v2/worker/read", "zeros.worker.read.v1"] as const;
const TERMINAL = ["/v2/worker/terminal", "zeros.worker.terminal.v1"] as const;
const SYNC = ["/v2/worker/sync", "zeros.worker.sync.v1"] as const;
const CONTROL = ["/v2/worker/bridge", "zeros.cloud.v2.worker"] as const;

async function fixture(contexts?: Partial<SyncContexts>, extra: Partial<ConstructorParameters<typeof InboundBridge>[0]> = {}) {
  clock = Date.now();
  const incoming: CloudV2ControlFrame[] = [], lines: string[] = [];
  const bridge = new InboundBridge({ workspaceId, bootId, port: 0, publicKeys: [key.publicKey.export({ type: "spki", format: "pem" }).toString()], now: () => clock, ...extra,
    design: async () => ({ source: "<main/>", revision: "0".repeat(64) }),
    log: line => { lines.push(line); },
    ...(contexts ? { syncContexts: { required: () => true, admit: async () => true, live: () => true, ended: () => () => {}, release: () => {}, ...contexts } } : {}) });
  const address = await bridge.start(async frame => { incoming.push(frame); });
  cleanups.push(() => bridge.dispose());
  const dial = ([path, protocol]: readonly [string, string], auth: string) => new Promise<{ ws: WebSocket; status: number; frames: unknown[] }>(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}${path}`, protocol, { headers: { "X-Zeros-Worker-Auth": auth, Cookie: "_port_auth=synthetic-port-auth-value" } });
    const frames: unknown[] = [];
    ws.on("error", () => {});
    ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
    ws.on("unexpected-response", (_request, response) => { response.resume(); resolve({ ws, status: response.statusCode!, frames }); });
    ws.on("open", () => resolve({ ws, status: 101, frames }));
  });
  const opened = async (count = 1) => {
    await expect.poll(() => incoming.filter(frame => frame.t === "open").length).toBe(count);
    return (incoming.filter(frame => frame.t === "open").at(-1) as { clientId: string }).clientId;
  };
  const requests = () => incoming.filter(frame => frame.t === "frame");
  return { bridge, incoming, lines, dial, opened, requests };
}
const closedWith = async (ws: WebSocket) => ws.readyState === WebSocket.CLOSED ? null : (await once(ws, "close") as [number])[0];
const request = (ws: WebSocket, op = "file.read", id = randomUUID()) => { ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, source: "app", timestamp: 1, op, params: { path: "a" } })); return id; };

it("opens the read path only with a read grant and protocol, and a read grant opens no other path", async () => {
  const f = await fixture();
  for (const other of [terminalGrant(), syncGrant(), controlGrant()]) expect((await f.dial(READ, other)).status).toBe(401);
  for (const path of [TERMINAL, SYNC, CONTROL]) expect((await f.dial(path, readGrant())).status).toBe(401);
  // A read grant never names a client handle: activated workspaces keep their reads on the relay.
  expect((await f.dial(READ, readGrant({ ctx }))).status).toBe(401);
  expect((await f.dial([READ[0], TERMINAL[1]], readGrant())).status).toBe(400);
  const used = readGrant();
  expect((await f.dial(READ, used)).status).toBe(101);
  expect((await f.dial(READ, used)).status).toBe(401);
  expect(f.incoming.filter(frame => frame.t === "open")).toEqual([{ t: "open", clientId: expect.any(String), reader: true }]);
});

it("refuses a read grant in an activated workspace, which requires a client handle", async () => {
  const f = await fixture({});
  expect((await f.dial(READ, readGrant())).status).toBe(401);
});

it("carries requests and the handshake in, and only replies and readiness out", async () => {
  const f = await fixture();
  const socket = await f.dial(READ, readGrant());
  const clientId = await f.opened();
  const id = request(socket.ws);
  socket.ws.send(JSON.stringify({ type: "HEARTBEAT", id: randomUUID(), source: "app", timestamp: 1 }));
  await expect.poll(() => f.requests()).toHaveLength(2);
  expect(f.requests()[0]).toMatchObject({ clientId, frame: { type: "WORKSPACE_REQUEST", id, op: "file.read" } });
  for (const frame of [{ type: "PTY_DATA", sessionId: "t1", data: "x" }, { type: "AGENT_EVENT" }, { type: "DB_CHANGED", kinds: ["chats"] }])
    expect(await f.bridge.send({ t: "frame", clientId, frame } as never)).toBe(false);
  await f.bridge.send({ t: "frame", clientId: "*", frame: { type: "DB_CHANGED", kinds: ["chats"] } } as never);
  expect(await f.bridge.send({ t: "frame", clientId, frame: { type: "ENGINE_READY" } } as never)).toBe(true);
  expect(await f.bridge.send({ t: "frame", clientId, frame: { type: "WORKSPACE_RESPONSE", requestId: id, op: "file.read", result: {} } } as never)).toBe(true);
  expect(await f.bridge.send({ t: "frame", clientId, frame: { type: "WORKSPACE_ERROR", requestId: "w", op: "file.write", code: "DIRECT_READ_REFUSED" } } as never)).toBe(true);
  await expect.poll(() => socket.frames.map(frame => (frame as { type: string }).type)).toEqual(["ENGINE_READY", "WORKSPACE_RESPONSE", "WORKSPACE_ERROR"]);
  socket.ws.send(JSON.stringify({ type: "PTY_WRITE", id: randomUUID(), sessionId: "t1", data: "ls" }));
  expect(await closedWith(socket.ws)).toBe(4003);
  await expect.poll(() => f.incoming.at(-1)).toEqual({ t: "close", clientId });
  expect(f.bridge.takeReadCensus()).toEqual({ opened: 1, closed: { "4003": 1 }, answered: { "file.read": 1 }, refused: { other: 1 } });
  expect(f.bridge.takeReadCensus()).toBeNull();
});

it("ends a read socket 60 s after its newest grant; only a newer read grant for the same person moves it, never a late one", async () => {
  const f = await fixture();
  const socket = await f.dial(READ, readGrant());
  await f.opened();
  const deadline = Math.floor(clock / 1000) * 1000 + 60_000;
  clock = deadline - 1; request(socket.ws);
  await expect.poll(() => f.requests()).toHaveLength(1);
  socket.ws.send(JSON.stringify({ t: "renew", grant: readGrant() }));
  request(socket.ws);
  await expect.poll(() => f.requests()).toHaveLength(2);
  // The renewal was signed a second before the old deadline, so it ends 59 s after that.
  clock = deadline + 58_000; request(socket.ws);
  await expect.poll(() => f.requests()).toHaveLength(3);
  clock = deadline + 61_000;
  socket.ws.send(JSON.stringify({ t: "renew", grant: readGrant() }));
  expect(await closedWith(socket.ws)).toBe(4001);
  for (const wrong of [terminalGrant(), readGrant({ sub: "55555555-5555-4555-8555-555555555555" })]) {
    const opens = f.incoming.filter(frame => frame.t === "open").length;
    const other = await f.dial(READ, readGrant());
    await f.opened(opens + 1);
    other.ws.send(JSON.stringify({ t: "renew", grant: wrong }));
    expect(await closedWith(other.ws)).toBe(4001);
  }
  expect(f.requests()).toHaveLength(3);
});

it("does not let a grant signed ahead of the worker's clock stretch the socket past 60 s from acceptance", async () => {
  const f = await fixture();
  const accepted = clock;
  const socket = await f.dial(READ, readGrant({}, 25));
  await f.opened();
  clock = accepted + 60_000 + 1; request(socket.ws);
  expect(await closedWith(socket.ws)).toBe(4001);
  expect(f.requests()).toHaveLength(0);
});

it("closes an idle socket at its deadline quietly, and logs only one that leaves a request unanswered", async () => {
  const f = await fixture();
  const idle = await f.dial(READ, readGrant());
  const idleId = await f.opened();
  request(idle.ws);
  await expect.poll(() => f.requests()).toHaveLength(1);
  await f.bridge.send({ t: "frame", clientId: idleId, frame: { type: "WORKSPACE_RESPONSE", requestId: "r", op: "file.read", result: {} } } as never);
  const busy = await f.dial(READ, readGrant());
  await f.opened(2);
  request(busy.ws);
  await expect.poll(() => f.requests()).toHaveLength(2);
  clock += 61_000;
  const closes = [once(idle.ws, "close"), once(busy.ws, "close")];
  request(idle.ws); request(busy.ws);
  expect((await Promise.all(closes)).map(([code]) => code)).toEqual([4001, 4001]);
  await expect.poll(() => f.lines.filter(line => line.startsWith("read socket closed"))).toHaveLength(1);
  expect(f.lines.filter(line => line.startsWith("read socket"))).toEqual([expect.stringMatching(/^read socket closed client=[0-9a-f]{8} code=4001 in_flight=1$/)]);
  expect(f.bridge.takeReadCensus()).toMatchObject({ opened: 2, closed: { "4001": 2 } });
});

it("caps read sockets apart from terminal sockets, and closes them when the worker acknowledges a stop", async () => {
  const f = await fixture();
  const sockets = [];
  for (let index = 0; index < 8; index++) { const socket = await f.dial(READ, readGrant()); expect(socket.status).toBe(101); sockets.push(socket); }
  expect((await f.dial(READ, readGrant())).status).toBe(503);
  expect((await f.dial(TERMINAL, terminalGrant())).status).toBe(101);
  const relay = await f.dial(CONTROL, controlGrant());
  relay.ws.send(JSON.stringify({ t: "stop", id: randomUUID() }));
  await expect.poll(() => f.incoming.find(frame => frame.t === "stop")).toBeDefined();
  expect(sockets[0]!.ws.readyState).toBe(WebSocket.OPEN);
  await f.bridge.send({ t: "stop-ack", id: (f.incoming.find(frame => frame.t === "stop") as { id: string }).id });
  expect(await closedWith(sockets[0]!.ws)).toBe(1001);
});

it("isolates Design grants and payloads from every other socket and refuses arbitrary file operations", async () => {
  const path = ["/v2/worker/design", "zeros.worker.design.v1"] as const;
  const token = () => readGrant({ scope: "design" });
  const f = await fixture();
  for (const other of [READ, TERMINAL, SYNC, CONTROL]) expect((await f.dial(other, token())).status).toBe(401);
  for (const other of [readGrant(), syncGrant(), terminalGrant(), controlGrant(), readGrant({ scope: "design", ctx })])
    expect((await f.dial(path, other)).status).toBe(401);
  const used = token();
  const { ws, frames, status } = await f.dial(path, used);
  expect(status).toBe(101);
  expect((await f.dial(path, used)).status).toBe(401);
  await expect.poll(() => frames[0]).toMatchObject({ type: "ENGINE_READY", capabilities: ["direct-design-v1", "direct-design-preview-v1", "direct-design-canvas-v1", "direct-design-sheet-v1", "direct-design-layers-v1", "direct-design-layout-v1", "direct-design-tools-v1", "direct-design-tools-v2", "direct-design-tools-v3", "direct-design-board-v1", "direct-design-interaction-v1", "direct-design-app-v1", "direct-design-edit-v1"] });
  const id = randomUUID();
  ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, op: "design.source.read",
    params: { workspaceId, repository: "owner/repo", directory: "Design", directoryId: "design_test", frameId: "home" } }));
  await expect.poll(() => frames[1]).toMatchObject({ type: "WORKSPACE_RESPONSE", requestId: id, result: { source: "<main/>" } });
  request(ws, "file.write");
  expect(await closedWith(ws)).toBe(4003);
  expect(f.incoming).toEqual([]);
  expect((await (await fixture({})).dial(path, token())).status).toBe(401);
});

it("renews Design only for the same device and user, and refuses a request at expiry", async () => {
  const path = ["/v2/worker/design", "zeros.worker.design.v1"] as const;
  const token = () => readGrant({ scope: "design", life: 300 });
  const f = await fixture();
  const { ws, frames } = await f.dial(path, token());
  await expect.poll(() => frames.length).toBe(1);
  clock += 210_000;
  ws.send(JSON.stringify({ t: "renew", grant: token() }));
  const send = () => ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: randomUUID(), op: "design.source.read",
    params: { workspaceId, repository: "owner/repo", directory: "Design", directoryId: "design_test", frameId: "home" } }));
  send();
  await expect.poll(() => frames.length).toBe(2);
  clock += 80_000;
  send();
  await expect.poll(() => frames.length).toBe(3);
  clock += 190_000;
  send();
  expect(await closedWith(ws)).toBe(4001);
  expect(frames).toHaveLength(3);
  for (const grant of [readGrant(), readGrant({ scope: "design", dev: randomUUID() }), readGrant({ scope: "design", sub: randomUUID() })]) {
    const other = await f.dial(path, token());
    other.ws.send(JSON.stringify({ t: "renew", grant }));
    expect(await closedWith(other.ws)).toBe(4001);
  }
  expect(f.incoming).toEqual([]);
});

describe("the desktop Design engine on the Design socket (direct-design-engine-v1)", () => {
  const path = ["/v2/worker/design", "zeros.worker.design.v1"] as const;
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const engine = (handle: DesignEngineHandler, organization: () => string | undefined = () => organizationId): DesignEngineHost =>
    ({ handle, organizationId: organization, capabilities: () => [], retire: () => {} });
  const engineRequest = (ws: WebSocket, op = "design.snapshot") => {
    const id = randomUUID();
    ws.send(JSON.stringify({ type: "DESIGN_ENGINE_REQUEST", id, op, params: { workspaceId: `cloud://${organizationId}/${workspaceId}` } }));
    return id;
  };
  const advertised = { type: "ENGINE_READY", capabilities: expect.arrayContaining(["direct-design-engine-v1"]) };

  it("answers a result past the frame limit with an error, and keeps the socket and its other requests", async () => {
    const f = await fixture(undefined, { designEngine: engine(async request =>
      request.op === "design.snapshot" ? { source: "x".repeat(CLOUD_V2_MAX_FRAME_BYTES) } : { ok: true }) });
    const { ws, frames } = await f.dial(path, readGrant({ scope: "design" }));
    await expect.poll(() => frames[0]).toMatchObject(advertised);
    const large = engineRequest(ws);
    await expect.poll(() => frames[1]).toEqual({ type: "DESIGN_ENGINE_ERROR", requestId: large, code: "DESIGN_TOO_LARGE", message: expect.any(String) });
    const small = engineRequest(ws, "design.status");
    await expect.poll(() => frames[2]).toEqual({ type: "DESIGN_ENGINE_RESPONSE", requestId: small, result: { ok: true } });
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("opened while the VM still configures its workspace, waits for it and then advertises the engine", async () => {
    let configured = false;
    const f = await fixture(undefined, { designEngine: engine(async () => ({ ok: true }), () => configured ? organizationId : undefined) });
    const { ws, frames } = await f.dial(path, readGrant({ scope: "design" }));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(frames).toEqual([]);
    configured = true;
    await expect.poll(() => frames[0]).toMatchObject(advertised);
    const id = engineRequest(ws);
    await expect.poll(() => frames[1]).toEqual({ type: "DESIGN_ENGINE_RESPONSE", requestId: id, result: { ok: true } });
  });

  it("closes for a retry, and never says the VM has no engine, when the workspace is not configured in time", async () => {
    const f = await fixture(undefined, { designEngine: engine(async () => ({ ok: true }), () => undefined), designConfigureWaitMs: 300 });
    const { ws, frames } = await f.dial(path, readGrant({ scope: "design" }));
    expect(await closedWith(ws)).toBe(1013);
    expect(frames).toEqual([]);
  });
});
