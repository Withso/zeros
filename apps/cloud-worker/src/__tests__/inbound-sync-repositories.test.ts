import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, expect, it } from "vitest";
import type { CloudV2ControlFrame } from "@zeros/protocol/cloud-v2-relay";
import { SYNC_REPOSITORY_CLOSE_CODE } from "@zeros/protocol/workspace-sync";
import { InboundBridge, type SyncLayout } from "../inbound-bridge";

// sync-repositories-v1: each sync socket of a workspace of several repositories serves exactly the repository its grant
// names, checked on the socket, every renewal and every change of the worker's repositories.
const key = generateKeyPairSync("ed25519"), workspaceId = randomUUID(), bootId = randomUUID();
const device = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
const api = { pos: 0, id: "42", folder: "api" }, web = { pos: 1, id: "43", folder: "web" };
const asClaim = (repo: typeof api) => ({ position: repo.pos, repositoryId: repo.id, folder: repo.folder });
function grant(repo?: typeof api, extra: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const body = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: workspaceId, boot: bootId, iat: now, exp: now + 60, jti: randomUUID(),
    scope: "sync", sub: "user_1", dev: device, ...(repo ? { repo } : {}), ...extra })).toString("base64url")}`;
  return `${body}.${sign(null, Buffer.from(body), key.privateKey).toString("base64url")}`;
}
const several = (...repositories: (typeof api)[]): SyncLayout => ({ several: true, repositories: repositories.map(asClaim) });

async function fixture(initial: SyncLayout | undefined) {
  let layout = initial;
  const incoming: CloudV2ControlFrame[] = [];
  const bridge = new InboundBridge({ workspaceId, bootId, port: 0, publicKeys: [key.publicKey.export({ type: "spki", format: "pem" }).toString()],
    syncLayout: () => layout });
  const address = await bridge.start(async frame => { incoming.push(frame); });
  cleanups.push(() => bridge.dispose());
  const dial = (auth: string) => new Promise<{ ws: WebSocket; status: number; closed: Promise<number> }>(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/v2/worker/sync`, "zeros.worker.sync.v1", { headers: { "X-Zeros-Worker-Auth": auth } });
    const closed = once(ws, "close").then(([code]) => code as number);
    ws.on("error", () => {});
    ws.on("unexpected-response", (_request, response) => { response.resume(); resolve({ ws, status: response.statusCode!, closed }); });
    ws.on("open", () => resolve({ ws, status: 101, closed }));
  });
  const opened = (repo?: typeof api) => incoming.filter(frame => frame.t === "open"
    && JSON.stringify((frame as { repository?: unknown }).repository) === JSON.stringify(repo && asClaim(repo)));
  return { bridge, incoming, dial, opened, change: (next: SyncLayout) => { layout = next; bridge.syncLayoutChanged(); } };
}
const request = (ws: WebSocket, id: string) => ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, op: "sync.snapshot", params: {} }));

it("opens one passive client per repository named, and closes only the socket whose repository's folder changed", async () => {
  const f = await fixture(several(api, web));
  const first = await f.dial(grant(api)), second = await f.dial(grant(web));
  expect([first.status, second.status]).toEqual([101, 101]);
  await expect.poll(() => [f.opened(api).length, f.opened(web).length]).toEqual([1, 1]);
  expect(f.opened(api)[0]).toMatchObject({ t: "open", passive: true, device, repository: asClaim(api) });
  // The second repository's folder is renamed: that socket closes with the repository code, and only it.
  f.change(several(api, { ...web, folder: "web-app" }));
  expect(await second.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
  request(first.ws, "still");
  await expect.poll(() => f.incoming.some(frame => frame.t === "frame" && (frame as { frame: { id?: string } }).frame.id === "still")).toBe(true);
  expect(first.ws.readyState).toBe(WebSocket.OPEN);
  // A grant for the old folder now opens nothing; the new folder's does.
  const stale = await f.dial(grant(web));
  expect(await stale.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
  expect(f.opened(web)).toHaveLength(1);
  expect((await f.dial(grant({ ...web, folder: "web-app" }))).status).toBe(101);
});

it("closes a removed repository's socket, and a renewal that names another repository or one that left", async () => {
  const f = await fixture(several(api, web));
  const first = await f.dial(grant(api)), second = await f.dial(grant(web));
  await expect.poll(() => f.opened(web).length).toBe(1);
  f.change(several(api));
  expect(await second.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
  first.ws.send(JSON.stringify({ t: "renew", grant: grant(api) }));
  request(first.ws, "renewed");
  await expect.poll(() => f.incoming.some(frame => frame.t === "frame" && (frame as { frame: { id?: string } }).frame.id === "renewed")).toBe(true);
  first.ws.send(JSON.stringify({ t: "renew", grant: grant(web) }));
  expect(await first.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
  const third = await f.dial(grant(api));
  third.ws.send(JSON.stringify({ t: "renew", grant: grant() }));
  expect(await third.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
});

it("never serves the first repository for a grant that names none on a workspace of several, nor a named one on one repository", async () => {
  const f = await fixture(several(api, web));
  const unnamed = await f.dial(grant());
  expect(await unnamed.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
  expect(f.incoming.filter(frame => frame.t === "open")).toHaveLength(0);
  f.change({ several: false, repositories: [] });
  const named = await f.dial(grant(api));
  expect(await named.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
  // One repository: today's grant opens as before.
  const today = await f.dial(grant());
  expect(today.status).toBe(101);
  await expect.poll(() => f.opened(undefined).length).toBe(1);
  expect(f.opened(undefined)[0]).not.toHaveProperty("repository");
});

it("checks a socket accepted before the worker's first configuration once its repositories arrive", async () => {
  const f = await fixture(undefined);
  const early = await f.dial(grant()), named = await f.dial(grant(web));
  expect([early.status, named.status]).toEqual([101, 101]);
  f.change(several(api, web));
  expect(await early.closed).toBe(SYNC_REPOSITORY_CLOSE_CODE);
  request(named.ws, "kept");
  await expect.poll(() => f.incoming.some(frame => frame.t === "frame" && (frame as { frame: { id?: string } }).frame.id === "kept")).toBe(true);
});

it("allows four sockets per repository, not four for the whole workspace", async () => {
  const f = await fixture(several(api, web));
  for (let index = 0; index < 4; index++) expect((await f.dial(grant(api))).status).toBe(101);
  expect((await f.dial(grant(api))).status).toBe(503);
  expect((await f.dial(grant(web))).status).toBe(101);
});
