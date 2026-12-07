import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, expect, it } from "vitest";
import type { CloudV2ControlFrame } from "@zeros/protocol/cloud-v2-relay";
import { DIRECT_GRANT_LIFE_FEATURE } from "@zeros/protocol/workspace-sync";
import { InboundBridge } from "../inbound-bridge";
import { CLOUD_WORKER_FEATURES } from "../worker-features";

// direct-grant-life-v1: a terminal or read grant's `life` claim sets its socket's deadline, still checked per frame.
const key = generateKeyPairSync("ed25519"), workspaceId = randomUUID(), bootId = randomUUID();
const device = "22222222-2222-4222-8222-222222222222", person = "44444444-4444-4444-8444-444444444444";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
let clock = Date.now();
function grant(extra: Record<string, unknown>, iatOffset = 0): string {
  const now = Math.floor(clock / 1000) + iatOffset;
  const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat: now, exp: now + 60, jti: randomUUID(), sub: person, dev: device, ...extra })).toString("base64url")}`;
  return `${body}.${sign(null, Buffer.from(body), key.privateKey).toString("base64url")}`;
}
const KINDS = {
  read: { path: ["/v2/worker/read", "zeros.worker.read.v1"], send: (ws: WebSocket) => ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: randomUUID(), source: "app", timestamp: 1, op: "file.read", params: { path: "a" } })) },
  terminal: { path: ["/v2/worker/terminal", "zeros.worker.terminal.v1"], send: (ws: WebSocket) => ws.send(JSON.stringify({ type: "PTY_WRITE", id: randomUUID(), source: "app", timestamp: 1, sessionId: "t1", data: "ls\r" })) },
} as const;

async function fixture() {
  clock = Date.now();
  const incoming: CloudV2ControlFrame[] = [];
  const bridge = new InboundBridge({ workspaceId, bootId, port: 0, publicKeys: [key.publicKey.export({ type: "spki", format: "pem" }).toString()], now: () => clock, log: () => {} });
  const address = await bridge.start(async frame => { incoming.push(frame); });
  cleanups.push(() => bridge.dispose());
  const dial = async ([path, protocol]: readonly [string, string], auth: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}${path}`, protocol, { headers: { "X-Zeros-Worker-Auth": auth, Cookie: "_port_auth=synthetic-port-auth-value" } });
    ws.on("error", () => {});
    const status = await new Promise<number>(resolve => {
      ws.on("unexpected-response", (_request, response) => { response.resume(); resolve(response.statusCode!); });
      ws.on("open", () => resolve(101));
    });
    if (status === 101) await expect.poll(() => incoming.filter(frame => frame.t === "open").length).toBeGreaterThan(0);
    return { ws, status };
  };
  const delivered = () => incoming.filter(frame => frame.t === "frame").length;
  return { dial, delivered };
}
const closedWith = async (ws: WebSocket) => ws.readyState === WebSocket.CLOSED ? null : (await once(ws, "close") as [number])[0];

it("is advertised on hello", () => {
  expect(CLOUD_WORKER_FEATURES.split(",")).toContain(DIRECT_GRANT_LIFE_FEATURE);
});

it.each(Object.keys(KINDS) as Array<keyof typeof KINDS>)("keeps a %s socket for its grant's life less 30 s of skew, then closes it on the next frame", async kind => {
  const f = await fixture(), { path, send } = KINDS[kind];
  const socket = await f.dial(path, grant({ scope: kind, life: 300 }));
  expect(socket.status).toBe(101);
  const deadline = Math.min(Math.floor(clock / 1000) * 1000, clock) + 270_000;
  clock = deadline - 1; send(socket.ws);
  await expect.poll(f.delivered).toBe(1);
  clock = deadline; send(socket.ws);
  expect(await closedWith(socket.ws)).toBe(4001);
  expect(f.delivered()).toBe(1);
});

it.each(Object.keys(KINDS) as Array<keyof typeof KINDS>)("moves a %s socket's deadline by a renewal's life, and a renewal without one never shortens it", async kind => {
  const f = await fixture(), { path, send } = KINDS[kind];
  const socket = await f.dial(path, grant({ scope: kind }));
  const signed = Math.floor(clock / 1000) * 1000;
  clock = signed + 20_000;
  // Frames are handled in order: one sent after the renewal and delivered means the renewal was accepted.
  socket.ws.send(JSON.stringify({ t: "renew", grant: grant({ scope: kind, life: 300 }) }));
  send(socket.ws);
  await expect.poll(f.delivered).toBe(1);
  // A grant with no life (an older control plane) signed now would end within two minutes; the longer deadline stands.
  socket.ws.send(JSON.stringify({ t: "renew", grant: grant({ scope: kind }) }));
  send(socket.ws);
  await expect.poll(f.delivered).toBe(2);
  clock = signed + 20_000 + 269_000; send(socket.ws);
  await expect.poll(f.delivered).toBe(3);
  clock = signed + 20_000 + 270_000 + 1_000; send(socket.ws);
  expect(await closedWith(socket.ws)).toBe(4001);
});

it("does not let a life grant signed ahead of the worker's clock stretch the socket", async () => {
  const f = await fixture();
  const accepted = clock;
  const socket = await f.dial(KINDS.read.path, grant({ scope: "read", life: 300 }, 25));
  clock = accepted + 270_000 + 1; KINDS.read.send(socket.ws);
  expect(await closedWith(socket.ws)).toBe(4001);
  expect(f.delivered()).toBe(0);
});

it("refuses a life claim on a sync grant, or outside 60 to 300 s", async () => {
  const f = await fixture();
  expect((await f.dial(["/v2/worker/sync", "zeros.worker.sync.v1"], grant({ scope: "sync", life: 300 }))).status).toBe(401);
  for (const life of [30, 301]) expect((await f.dial(KINDS.read.path, grant({ scope: "read", life }))).status).toBe(401);
});
