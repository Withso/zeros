import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, expect, it } from "vitest";
import type { CloudV2ControlFrame } from "@zeros/protocol/cloud-v2-relay";
import { InboundBridge, type SyncContexts } from "../inbound-bridge";

const key = generateKeyPairSync("ed25519"), workspaceId = randomUUID(), bootId = randomUUID();
const device = "22222222-2222-4222-8222-222222222222", person = "44444444-4444-4444-8444-444444444444";
const ctx = "66666666-6666-4666-8666-666666666666";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
let clock = Date.now();
function grant(extra: Record<string, unknown> = { scope: "terminal", sub: person, dev: device }, iatOffset = 0): string {
  const now = Math.floor(clock / 1000) + iatOffset;
  const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat: now, exp: now + 60, jti: randomUUID(), ...extra })).toString("base64url")}`;
  return `${body}.${sign(null, Buffer.from(body), key.privateKey).toString("base64url")}`;
}
const terminalGrant = (extra: Record<string, unknown> = {}, iatOffset = 0) => grant({ scope: "terminal", sub: person, dev: device, ...extra }, iatOffset);
const syncGrant = () => grant({ scope: "sync", sub: person, dev: device });
const TERMINAL = ["/v2/worker/terminal", "zeros.worker.terminal.v1"] as const;
const SYNC = ["/v2/worker/sync", "zeros.worker.sync.v1"] as const;
const CONTROL = ["/v2/worker/bridge", "zeros.cloud.v2.worker"] as const;

async function fixture(contexts?: Partial<SyncContexts>) {
  clock = Date.now();
  const incoming: CloudV2ControlFrame[] = [], ends = new Map<string, () => void>(), released: string[] = [];
  const bridge = new InboundBridge({ workspaceId, bootId, port: 0, publicKeys: [key.publicKey.export({ type: "spki", format: "pem" }).toString()], now: () => clock,
    ...(contexts ? { syncContexts: { required: () => true, admit: async () => true, live: () => true,
      ended: (context: string, listener: () => void) => { ends.set(context, listener); return () => ends.delete(context); },
      release: (context: string) => { released.push(context); }, ...contexts } } : {}) });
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
  const opened = async () => {
    await expect.poll(() => incoming.some(frame => frame.t === "open")).toBe(true);
    return (incoming.filter(frame => frame.t === "open").at(-1) as { clientId: string }).clientId;
  };
  return { bridge, incoming, ends, released, dial, opened };
}
const closedWith = async (ws: WebSocket) => ws.readyState === WebSocket.CLOSED ? null : (await once(ws, "close") as [number])[0];
const write = (ws: WebSocket, data = "ls\r") => ws.send(JSON.stringify({ type: "PTY_WRITE", id: randomUUID(), source: "app", timestamp: 1, sessionId: "t1", data }));

it("opens the terminal path only with a terminal grant and protocol; a terminal grant opens neither sync nor control", async () => {
  const f = await fixture();
  expect((await f.dial(TERMINAL, grant({}))).status).toBe(401);
  expect((await f.dial(TERMINAL, syncGrant())).status).toBe(401);
  expect((await f.dial(SYNC, terminalGrant())).status).toBe(401);
  expect((await f.dial(CONTROL, terminalGrant())).status).toBe(401);
  expect((await f.dial([TERMINAL[0], SYNC[1]], terminalGrant())).status).toBe(400);
  const used = terminalGrant();
  expect((await f.dial(TERMINAL, used)).status).toBe(101);
  expect((await f.dial(TERMINAL, used)).status).toBe(401);
  expect((await f.dial(SYNC, syncGrant())).status).toBe(101);
});

it("gives a terminal socket one terminal client and carries only PTY frames, in and out", async () => {
  const f = await fixture();
  const socket = await f.dial(TERMINAL, terminalGrant());
  const clientId = await f.opened();
  expect(f.incoming[0]).toEqual({ t: "open", clientId, terminal: true });
  write(socket.ws);
  await expect.poll(() => f.incoming.find(frame => frame.t === "frame")).toMatchObject({ t: "frame", clientId, frame: { type: "PTY_WRITE", data: "ls\r" } });
  expect(await f.bridge.send({ t: "frame", clientId, frame: { type: "ENGINE_READY" } } as never)).toBe(false);
  expect(await f.bridge.send({ t: "frame", clientId, frame: { type: "WORKSPACE_RESPONSE", requestId: "r" } } as never)).toBe(false);
  await f.bridge.send({ t: "frame", clientId: "*", frame: { type: "DB_CHANGED", kinds: ["chats"] } } as never);
  expect(await f.bridge.send({ t: "frame", clientId, frame: { type: "PTY_DATA", sessionId: "t1", data: "out" } } as never)).toBe(true);
  await expect.poll(() => socket.frames).toEqual([{ type: "PTY_DATA", sessionId: "t1", data: "out" }]);
  socket.ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "r", op: "file.write", params: {} }));
  expect(await closedWith(socket.ws)).toBe(4003);
  expect(f.incoming.filter(frame => frame.t === "frame")).toHaveLength(1);
  await expect.poll(() => f.incoming.at(-1)).toEqual({ t: "close", clientId });
});

it("ends a terminal socket 90 s after its newest signed grant, and only a newer terminal grant for the same person moves it", async () => {
  const f = await fixture();
  const socket = await f.dial(TERMINAL, terminalGrant());
  await f.opened();
  const deadline = (Math.floor(clock / 1000) + 90) * 1000;
  clock = deadline - 1; write(socket.ws, "a");
  await expect.poll(() => f.incoming.filter(frame => frame.t === "frame")).toHaveLength(1);
  socket.ws.send(JSON.stringify({ t: "renew", grant: terminalGrant() }));
  write(socket.ws, "renewed");
  await expect.poll(() => f.incoming.filter(frame => frame.t === "frame")).toHaveLength(2);
  clock = deadline + 30_000; write(socket.ws, "b");
  await expect.poll(() => f.incoming.filter(frame => frame.t === "frame")).toHaveLength(3);
  socket.ws.send(JSON.stringify({ t: "renew", grant: syncGrant() }));
  expect(await closedWith(socket.ws)).toBe(4001);
  const other = await f.dial(TERMINAL, terminalGrant());
  await expect.poll(() => f.incoming.filter(frame => frame.t === "open")).toHaveLength(2);
  other.ws.send(JSON.stringify({ t: "renew", grant: terminalGrant({ sub: "55555555-5555-4555-8555-555555555555" }) }));
  expect(await closedWith(other.ws)).toBe(4001);
  const late = await f.dial(TERMINAL, terminalGrant());
  await expect.poll(() => f.incoming.filter(frame => frame.t === "open")).toHaveLength(3);
  clock += 90_000; write(late.ws, "late");
  expect(await closedWith(late.ws)).toBe(4001);
  expect(f.incoming.filter(frame => frame.t === "frame")).toHaveLength(3);
});

it("activated: requires the grant's context, opens the client as that person, and closes at the context's end or lapse", async () => {
  let alive = true;
  const f = await fixture({ live: () => alive });
  expect((await f.dial(TERMINAL, terminalGrant())).status).toBe(401);
  const socket = await f.dial(TERMINAL, terminalGrant({ ctx }));
  const clientId = await f.opened();
  expect(f.incoming[0]).toEqual({ t: "open", clientId, terminal: true, userId: person, contextId: ctx });
  f.ends.get(ctx)!();
  expect(await closedWith(socket.ws)).toBe(4001);
  await expect.poll(() => f.released).toEqual([ctx]);
  const lapsed = await f.dial(TERMINAL, terminalGrant({ ctx }));
  const second = await f.opened();
  alive = false;
  expect(await f.bridge.send({ t: "frame", clientId: second, frame: { type: "PTY_DATA", sessionId: "t1", data: "x" } } as never)).toBe(false);
  expect(await closedWith(lapsed.ws)).toBe(4001);
  const refused = await fixture({ admit: async () => false });
  const denied = await refused.dial(TERMINAL, terminalGrant({ ctx }));
  expect(await closedWith(denied.ws)).toBe(4001);
  expect(refused.incoming).toEqual([]);
});

it("caps terminal sockets apart from sync sockets", async () => {
  const f = await fixture();
  for (let index = 0; index < 8; index++) expect((await f.dial(TERMINAL, terminalGrant())).status).toBe(101);
  expect((await f.dial(TERMINAL, terminalGrant())).status).toBe(503);
  expect((await f.dial(SYNC, syncGrant())).status).toBe(101);
});

it("closes every terminal socket once the worker acknowledges a stop, and leaves them open without one", async () => {
  const f = await fixture();
  const socket = await f.dial(TERMINAL, terminalGrant());
  await f.opened();
  const relay = await f.dial(CONTROL, grant({}));
  const id = randomUUID();
  relay.ws.send(JSON.stringify({ t: "stop", id }));
  await expect.poll(() => f.incoming.find(frame => frame.t === "stop")).toBeDefined();
  expect(socket.ws.readyState).toBe(WebSocket.OPEN);
  const stop = f.incoming.find(frame => frame.t === "stop") as { id: string };
  await f.bridge.send({ t: "stop-ack", id: stop.id });
  expect(await closedWith(socket.ws)).toBe(1001);
});
