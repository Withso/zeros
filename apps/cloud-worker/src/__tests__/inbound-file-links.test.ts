// file-link-v1: a link client opens on a control connection only through `link-open` and the single-use grant the
// control plane signed for exactly its paths; a newer access epoch ends the link clients of an older one.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, expect, it } from "vitest";
import { InboundBridge, LINK_CLIENT_LIFE_MS } from "../inbound-bridge";
import type { CloudV2ControlFrame } from "@zeros/protocol/cloud-v2-relay";

const key = generateKeyPairSync("ed25519"), workspaceId = randomUUID(), bootId = randomUUID();
const userId = randomUUID(), linkId = randomUUID(), paths = ["docs/b.md", "a.md"];
const digest = createHash("sha256").update(JSON.stringify(["a.md", "docs/b.md"])).digest("hex");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
function token(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat: now, exp: now + 60, jti: randomUUID(), ...claims }))
    .toString("base64url")}`;
  return `${body}.${sign(null, Buffer.from(body), key.privateKey).toString("base64url")}`;
}
const grant = (patch: Record<string, unknown> = {}) => token({ scope: "link", sub: userId, link: linkId, role: "source", epoch: "3", paths: digest, ...patch });
type Open = Extract<CloudV2ControlFrame, { t: "open" }>;

async function fixture(now?: () => number) {
  const incoming: CloudV2ControlFrame[] = [];
  const listener = new InboundBridge({ workspaceId, bootId, port: 0, publicKeys: [key.publicKey.export({ type: "spki", format: "pem" }).toString()],
    ...(now ? { now } : {}) });
  const address = await listener.start(async frame => { incoming.push(frame); });
  cleanups.push(() => listener.dispose());
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/v2/worker/bridge`, "zeros.cloud.v2.worker", { headers: { "X-Zeros-Worker-Auth": token() } });
    ws.on("error", () => {});
    const frames: Array<Record<string, any>> = [];
    let features = "", closed: number | undefined;
    ws.on("upgrade", response => { features = String(response.headers["x-zeros-worker-features"] ?? ""); });
    ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
    ws.on("close", code => { closed = code; });
    await once(ws, "open");
    return { ws, frames, features: () => features, closed: () => closed };
  };
  const opens = () => incoming.filter((frame): frame is Open => frame.t === "open");
  return { listener, incoming, connect, opens };
}

it("opens a link client for a valid grant with what it binds, and routes its frames and close", async () => {
  const f = await fixture(), cp = await f.connect(), clientId = randomUUID();
  expect(cp.features().split(",")).toContain("file-link-v1");
  cp.ws.send(JSON.stringify({ t: "link-open", clientId, grant: grant({ repo: { pos: 1, id: "43", folder: "api" } }), paths }));
  await expect.poll(() => f.opens().length).toBe(1);
  const open = f.opens()[0]!;
  expect(open).toEqual({ t: "open", clientId: expect.any(String), authorityClientId: clientId,
    link: { id: linkId, role: "source", userId, epoch: "3", paths, repository: { position: 1, repositoryId: "43", folder: "api" } } });
  expect(open.clientId).not.toBe(clientId);
  cp.ws.send(JSON.stringify({ t: "frame", clientId, frame: { request: 1 } }));
  await expect.poll(() => f.incoming.length).toBe(2);
  expect(f.incoming[1]).toEqual({ t: "frame", clientId: open.clientId, frame: { request: 1 } });
  await f.listener.send({ t: "frame", clientId: open.clientId, frame: { type: "ENGINE_READY" } as never });
  await expect.poll(() => cp.frames.length).toBe(1);
  expect(cp.frames[0]).toEqual({ t: "frame", clientId, frame: { type: "ENGINE_READY" } });
  cp.ws.send(JSON.stringify({ t: "close", clientId }));
  await expect.poll(() => f.incoming.at(-1)).toEqual({ t: "close", clientId: open.clientId });
});

it("refuses a replayed, mismatched or foreign grant on that client without opening it, and keeps the connection", async () => {
  const f = await fixture(), cp = await f.connect(), used = grant();
  cp.ws.send(JSON.stringify({ t: "link-open", clientId: randomUUID(), grant: used, paths }));
  await expect.poll(() => f.opens().length).toBe(1);
  const refused = [
    { grant: used, paths }, { grant: grant(), paths: ["a.md"] }, { grant: grant(), paths: [...paths, "c.md"] },
    { grant: grant({ role: "owner" }), paths }, { grant: grant({ boot: randomUUID() }), paths },
    { grant: token(), paths }, { grant: token({ scope: "sync", sub: userId, dev: randomUUID() }), paths },
  ].map(value => ({ ...value, clientId: randomUUID() }));
  for (const value of refused) cp.ws.send(JSON.stringify({ t: "link-open", ...value }));
  await expect.poll(() => cp.frames.length).toBe(refused.length);
  expect(cp.frames.map(frame => [frame.clientId, frame.frame.type])).toEqual(refused.map(value => [value.clientId, "CONNECTION_REJECTED"]));
  expect(f.opens()).toHaveLength(1);
  expect(cp.closed()).toBeUndefined();
});

it("never takes a link client from a plain open, and closes a connection that sends a malformed link-open", async () => {
  const f = await fixture(), cp = await f.connect();
  cp.ws.send(JSON.stringify({ t: "open", clientId: randomUUID(), link: { id: linkId, role: "destination", userId, epoch: "3", paths } }));
  await expect.poll(() => cp.closed()).toBe(4003);
  const other = await f.connect();
  other.ws.send(JSON.stringify({ t: "link-open", clientId: randomUUID(), grant: grant(), paths: ["../escape"] }));
  await expect.poll(() => other.closed()).toBe(4003);
  expect(f.opens()).toEqual([]);
});

it("ends link clients of an older access epoch when a newer one opens, and refuses an older one after it", async () => {
  const f = await fixture(), cp = await f.connect(), first = randomUUID(), second = randomUUID(), late = randomUUID();
  cp.ws.send(JSON.stringify({ t: "link-open", clientId: first, grant: grant({ epoch: "3" }), paths }));
  await expect.poll(() => f.opens().length).toBe(1);
  const old = f.opens()[0]!.clientId;
  cp.ws.send(JSON.stringify({ t: "link-open", clientId: second, grant: grant({ epoch: "4", role: "destination" }), paths }));
  await expect.poll(() => f.opens().length).toBe(2);
  // The older client is told and closed on the worker; the newer one stays.
  await expect.poll(() => f.incoming.some(frame => frame.t === "close" && frame.clientId === old)).toBe(true);
  expect(cp.frames).toContainEqual({ t: "frame", clientId: first, frame: expect.objectContaining({ type: "CONNECTION_REJECTED" }) });
  expect(f.incoming.some(frame => frame.t === "close" && frame.clientId === f.opens()[1]!.clientId)).toBe(false);
  // A grant naming the older epoch is refused from now on.
  cp.ws.send(JSON.stringify({ t: "link-open", clientId: late, grant: grant({ epoch: "3" }), paths }));
  await expect.poll(() => cp.frames.some(frame => frame.clientId === late)).toBe(true);
  expect(f.opens()).toHaveLength(2);
});

it("ends a link client at the end of its life, whatever the control plane sends, and passes it nothing more", async () => {
  let clock = Date.now();
  const f = await fixture(() => clock), cp = await f.connect(), clientId = randomUUID();
  cp.ws.send(JSON.stringify({ t: "link-open", clientId, grant: grant(), paths }));
  await expect.poll(() => f.opens().length).toBe(1);
  const local = f.opens()[0]!.clientId;
  clock += LINK_CLIENT_LIFE_MS - 1;
  cp.ws.send(JSON.stringify({ t: "frame", clientId, frame: { request: 1 } }));
  await expect.poll(() => f.incoming.length).toBe(2);
  clock += 1;
  // Past it: a request is dropped and the client ends on the worker; a reply to it is never sent.
  cp.ws.send(JSON.stringify({ t: "frame", clientId, frame: { request: 2 } }));
  await expect.poll(() => f.incoming.at(-1)).toEqual({ t: "close", clientId: local });
  expect(f.incoming.filter(frame => frame.t === "frame")).toHaveLength(1);
  await expect.poll(() => cp.frames.at(-1)).toEqual({ t: "frame", clientId, frame: expect.objectContaining({ type: "CONNECTION_REJECTED" }) });
  expect(await f.listener.send({ t: "frame", clientId: local, frame: { type: "WORKSPACE_RESPONSE" } as never })).toBe(false);
  expect(cp.closed()).toBeUndefined();
});
