import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { issueCertificate, randomToken } from "@zeros/protocol/relay/credentials";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { clockSkew } from "../../../src/engine/host/relay-retry";
import { HostRelaySockets, type EngineStream } from "../../../src/engine/transport/relay-sockets";
import { MAX_QUEUED, RelayRestoreRefused, sendLocal } from "../../../src/engine/transport/relay-link";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RelayConnector, RelayRefusedError, registerDevRoom } from "../relay-connector";
import { mf, start, ticket } from "../../../../../apps/relay/test/harness";
import { inspect, signed, open, request } from "../../../../../apps/relay/test/client";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const dir = tempDir("rl-");
  const runtimeDir = path.join(dir, "runtime");
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { headers, roomId, pair, slot } = await ticket();
  const abort = new AbortController();
  const token = randomToken(32);
  const options = {
    enabled: true, port: Number((await mf.ready).port), roomId, slot, runtimeDir, token, signal: abort.signal, roomKey: signed(pair),
  };
  const roomTicket = headers.Authorization.slice(7);
  const peers: EngineStream[] = [];
  const packets: Buffer[] = [];
  const closed: EngineStream[] = [];
  const start = (enabled: boolean) => HostRelaySockets.start({
    enabled, runtimeDir, roomId, roomKey: options.roomKey.publicKey, token,
    accept(peer) {
      peers.push(peer);
      return { packet: value => packets.push(Buffer.from(value)), closed: () => closed.push(peer) };
    },
  });
  await expect(start(false)).rejects.toThrow();
  expect(fs.readdirSync(runtimeDir)).toEqual([]);
  const server = await start(true);
  cleanup.push(() => server.stop());
  const connect = async () => {
    const connector = await RelayConnector.connect(options);
    cleanup.push(() => { connector.stop(); return connector.ended; });
    return connector;
  };
  const location = (file: string) => path.join(runtimeDir, "remote", file);
  return { options, abort, server, peers, packets, closed, connect, roomTicket, location };
}

function handshake(info: { stream: string; generation: number }) {
  const record = Buffer.alloc(72);
  record[0] = 4;
  record[2] = 1;
  Buffer.from(info.stream, "base64url").copy(record, 4);
  record.writeUInt32BE(info.generation, 12);
  return record;
}

it("accepts only the active launch token and never opens a relay endpoint by default", async () => {
  const { location, options, server, peers, roomTicket } = await fixture();
  await expect(registerDevRoom({ ...options, enabled: false }, roomTicket)).rejects.toThrow();
  await expect(RelayConnector.connect({ ...options, enabled: false })).rejects.toThrow();
  await expect(registerDevRoom({ ...options, slot: randomToken(16) }, roomTicket)).rejects.toThrow();
  for (const file of ["relay-control.sock", "relay.sock"]) {
    expect(fs.lstatSync(location(file)).mode & 0o777).toBe(0o600);
    const s = net.createConnection(location(file));
    let replies = 0;
    s.on("data", () => { replies++; });
    const done = new Promise<void>(resolve => s.once("close", () => resolve()));
    s.on("error", () => s.destroy());
    sendLocal(s, { kind: "connect", token: randomToken(32), roomId: options.roomId, epoch: 1 });
    await done;
    expect(replies).toBe(0);
    expect(server.connected).toBe(false);
    expect(peers).toHaveLength(0);
  }
  await expect(server.issue("session")).rejects.toThrow();
  await server.stop();
  expect(fs.readdirSync(location("."))).toEqual([]);
});

it("says why Relay refused the host: a room it no longer knows, a refused proof, and the Relay's clock", async () => {
  const { options, roomTicket } = await fixture();
  const refusal = (attempt: Promise<unknown>) => attempt.then(() => null, (error: unknown) => error);
  const unknown = await refusal(RelayConnector.connect({ ...options, roomId: randomToken(16) }));
  expect(unknown).toBeInstanceOf(RelayRefusedError);
  expect(unknown).toMatchObject({ status: 410, notice: "room-unknown" });
  await registerDevRoom(options, roomTicket);
  const proof = await refusal(RelayConnector.connect({ ...options, slot: randomToken(16) }));
  expect(proof).toMatchObject({ status: 401, notice: undefined });
  // Relay's Date header has whole seconds; this clock and the local Relay's are the same one.
  const { skewMs } = proof as RelayRefusedError;
  expect(skewMs).toBeGreaterThanOrEqual(0);
  expect(skewMs).toBeLessThan(2000);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 60_000 });
  try {
    const behind = await refusal(RelayConnector.connect(options));
    expect(behind).toMatchObject({ status: 401 });
    expect(clockSkew((behind as RelayRefusedError).skewMs)).toBe("behind");
  } finally { vi.useRealTimers(); }
  const connector = await RelayConnector.connect(options);
  connector.stop();
  await connector.ended;
});

it("keeps the signing key with Electron, waits for room acknowledgements and routes records by stream generation", async () => {
  const { options, server, roomTicket, connect, peers, packets, closed, abort } = await fixture();
  await registerDevRoom(options, roomTicket);
  const connector = await connect();
  expect(server.connected).toBe(true);
  const room = { environment: "dev" as const, roomId: options.roomId };
  const cert = issueCertificate(generateDeviceKey().signer, room, 1, randomToken(32), Date.now());
  await server.publish(cert);
  const [pass, invitation] = await Promise.all([server.issue("session"), server.issue("pairing")]);
  expect(pass.scope).toBe("session");
  expect(invitation.scope).toBe("pairing");
  const a = await open("/stream", pass);
  const ai = await a.json();
  const b = await open("/stream", invitation);
  const bi = await b.json();
  const first = handshake(ai);
  a.binary(first);
  await expect.poll(() => packets.length).toBe(1);
  expect(packets[0]).toEqual(first);
  await expect.poll(() => peers.length).toBe(2);
  const host = peers.find(p => p.info.passId === pass.passId)!;
  const pending = peers.find(p => p.info.passId === invitation.passId)!;
  expect(() => pending.send(first)).toThrow();
  expect(b.socket.readyState).toBe(1);
  b.binary(handshake(bi));
  await expect.poll(() => packets.length).toBe(2);
  const second = handshake(ai);
  second[71] = 7;
  host.send(second);
  expect(Buffer.from(await a.receive() as ArrayBuffer)).toEqual(second);
  pending.send(handshake(bi));
  await b.receive();
  await expect(host.promote("pairing-verified")).rejects.toThrow();
  await Promise.all([host.promote("admitted"), pending.promote("pairing-verified")]);
  await expect(host.promote("admitted")).rejects.toThrow();
  await server.revoke(invitation.passId);
  await expect.poll(() => closed.includes(pending)).toBe(true);
  expect((await request("/stream", invitation)).status).toBe(403);
  expect(host.closed).toBe(false);
  abort.abort();
  await connector.ended;
  await expect.poll(() => server.connected).toBe(false);
  await expect.poll(() => closed.includes(host)).toBe(true);
  await expect(server.issue("session")).rejects.toThrow();
}, 20_000);

it("reconnects with the same certificate and pass without allowing a conflicting certificate", async () => {
  const { options, server, roomTicket, connect, closed, peers } = await fixture();
  await registerDevRoom(options, roomTicket);
  const connector = await connect();
  const room = { roomId: options.roomId, environment: "dev" as const };
  const signer = generateDeviceKey().signer;
  const cert = issueCertificate(signer, room, 1, randomToken(32), Date.now());
  await server.publish(cert);
  const pass = await server.issue("session");
  const first = await open("/stream", pass);
  await first.json();
  await expect.poll(() => peers.length).toBe(1);
  const active = await server.issue("reentry");
  expect(active.roomId).toBe(room.roomId);
  connector.stop();
  await connector.ended;
  await expect.poll(() => server.connected).toBe(false);
  await expect.poll(() => closed.includes(peers[0]!)).toBe(true);
  const restarted = await connect();
  await server.publish(cert);
  expect((await request("/certificate", pass)).status).toBe(200);
  const next = await open("/stream", pass);
  expect((await next.json()).generation).toBe(2);
  await expect.poll(() => peers.length).toBe(2);
  await expect(server.publish(issueCertificate(signer, room, 1, randomToken(32), Date.now()))).rejects.toThrow();
  await restarted.ended;
  await expect.poll(() => server.connected).toBe(false);
  await expect.poll(() => closed.length).toBe(2);
  expect(closed.every(p => p.closed)).toBe(true);
  expect(await (await request("/certificate", pass)).json()).toEqual(cert);
}, 15_000);

it("refuses a stale issue and coalesces matching writes without dropping other streams", async () => {
  const { options, server, roomTicket, connect, peers } = await fixture();
  await registerDevRoom(options, roomTicket);
  await connect();
  const room = { environment: "dev" as const, roomId: options.roomId };
  const cert = issueCertificate(generateDeviceKey().signer, room, 1, randomToken(32), Date.now());
  const pass = await server.issue("session");
  const stream = await open("/stream", pass);
  await stream.json();
  await expect.poll(() => peers.length).toBe(1);
  await expect(server.issue("session", Date.now() - 1)).rejects.toThrow();
  expect(server.connected).toBe(true);
  await Promise.all([server.publish(cert), server.publish(cert)]);
  const revoked = await server.issue("pairing");
  await Promise.all([server.revoke(revoked.passId), server.revoke(revoked.passId)]);
  expect((await request("/stream", revoked)).status).toBe(403);
  expect(server.connected).toBe(true);
  expect(peers[0]!.closed).toBe(false);
});

it("replaces a pending stream at capacity and leaves all other controllers connected", async () => {
  const { options, server, roomTicket, connect, peers, packets } = await fixture();
  await registerDevRoom(options, roomTicket);
  await connect();
  const pending = await server.issue("session");
  for (let index = 0; index < 9; index++) {
    const pass = index === 5 ? pending : await server.issue(index === 4 ? "pairing" : "session");
    const client = await open("/stream", pass);
    const id = await client.json();
    await expect.poll(() => peers.length).toBe(index + 1);
    if (index < 5) {
      client.binary(handshake(id));
      await expect.poll(() => packets.length).toBe(index + 1);
      const peer = peers[index]!;
      peer.send(handshake(id));
      await client.receive();
      await peer.promote(index === 4 ? "pairing-verified" : "admitted");
    }
  }
  const replacement = await open("/stream", pending);
  await replacement.json();
  await expect.poll(() => peers.length).toBe(10);
  expect(peers[5]!.closed).toBe(true);
  expect(peers.filter(p => !p.closed)).toHaveLength(9);
  expect(server.connected).toBe(true);
}, 15_000);

it("releases the waiting promotion when the room ends an unverified stream", async () => {
  const { options, server, roomTicket, connect, peers } = await fixture();
  await registerDevRoom(options, roomTicket);
  await connect();
  const client = await open("/stream", await server.issue("session"));
  await client.json();
  await expect.poll(() => peers.length).toBe(1);
  // Deliberately ask too early. The room answers ended, never admitted.
  const refused = peers[0]!.promote("admitted").then(() => false, () => true);
  await expect.poll(() => peers[0]!.closed).toBe(true);
  await server.issue("session");
  expect(await Promise.race([refused, Promise.resolve(false)])).toBe(true);
  expect(server.connected).toBe(true);
});

it("restores a recovery pass into the room registered again, paced under its control rate, and stays connected when one is refused", async () => {
  const dir = tempDir("rr-");
  const runtimeDir = path.join(dir, "runtime");
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = await ticket();
  const { roomId, pair, owner } = first;
  const token = randomToken(32);
  const abort = new AbortController();
  const base = { enabled: true, port: Number((await mf.ready).port), roomId, runtimeDir, token, roomKey: signed(pair) };
  const rooms: { epoch: number; recovery: boolean }[] = [];
  const server = await HostRelaySockets.start({
    enabled: true, runtimeDir, roomId, roomKey: base.roomKey.publicKey, token,
    accept: () => ({ packet() {}, closed() {} }), connected: room => rooms.push(room),
  });
  cleanup.push(() => server.stop());
  const connect = async (slot: string, signal: AbortSignal) => {
    const connector = await RelayConnector.connect({ ...base, slot, signal });
    cleanup.push(() => { connector.stop(); return connector.ended; });
    return connector;
  };
  await registerDevRoom({ ...base, slot: first.slot, signal: abort.signal }, first.headers.Authorization.slice(7));
  const before = await connect(first.slot, abort.signal);
  expect(rooms).toEqual([{ epoch: expect.any(Number), recovery: true }]);
  const pass = await server.issue("recovery");
  expect(pass).toMatchObject({ scope: "recovery", epoch: rooms[0]!.epoch });
  // Nothing to restore into the registration a pass was signed under.
  await expect(server.restore(pass)).rejects.toThrow("relay-connector-offline");
  abort.abort();
  await before.ended;
  await expect.poll(() => server.connected).toBe(false);

  // The room expires after 30 idle days and the host registers the same ID and key again.
  const room = await inspect(roomId);
  await room.age(31 * 86_400_000);
  await expect.poll(async () => (await room.inspect()).binding).toBeUndefined();
  const again = await ticket(owner, roomId, pair);
  const live = new AbortController();
  await registerDevRoom({ ...base, slot: again.slot, signal: live.signal }, again.headers.Authorization.slice(7));
  await connect(again.slot, live.signal);
  await expect.poll(() => rooms.length).toBe(2);
  expect(rooms[1]!.epoch).not.toBe(pass.epoch);
  expect((await request("/stream", pass)).status).toBe(403);
  await server.restore(pass);
  const stream = await open("/stream", pass);
  expect(await stream.json()).toMatchObject({ generation: 1 });
  stream.socket.close();

  // A refusal names its reason and keeps the connection.
  const refused = await server.restore({ ...pass, exp: pass.exp - 1 }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(RelayRestoreRefused);
  expect((refused as RelayRestoreRefused).reason).toBe("conflict");
  const unknown = await server.restore({ passId: randomToken(16), epoch: pass.epoch, exp: Date.now() - 1 }).catch((error: unknown) => error);
  expect(unknown).toBeInstanceOf(Error);
  expect(server.connected).toBe(true);

  // Forty-five restores at the host's pace are more than the room's burst, and never close the socket.
  const started = Date.now();
  for (let i = 0; i < 45; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, 100));
    await server.restore({ passId: randomToken(16), epoch: pass.epoch, exp: Date.now() + 86_400_000 });
  }
  expect(Date.now() - started).toBeGreaterThanOrEqual(4400);
  expect(server.connected).toBe(true);
  await expect(server.issue("session")).resolves.toMatchObject({ scope: "session" });
}, 60_000);

it("never retries refused registrations, a stopped start or a ticket expiring before the next attempt", async () => {
  const { options, roomTicket, abort } = await fixture();
  const post = vi.spyOn(globalThis, "fetch");
  cleanup.push(() => post.mockRestore());
  for (const status of [302, 401, 403, 409, 429, 500, 502, 504]) {
    post.mockClear().mockImplementation(async () => new Response(null, { status }));
    await expect(registerDevRoom(options, roomTicket, Date.now() + 60_000)).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  }
  post.mockClear().mockImplementation(async () => new Response(null, { status: 503 }));
  await expect(registerDevRoom(options, roomTicket, Date.now() + 200)).rejects.toThrow();
  expect(post).toHaveBeenCalledTimes(1);
  post.mockClear().mockImplementation(async () => { abort.abort(); throw new TypeError("fetch failed"); });
  await expect(registerDevRoom(options, roomTicket, Date.now() + 60_000)).rejects.toThrow();
  expect(post).toHaveBeenCalledTimes(1);
});

it("keeps the nine-stream buffer limit when the room did not grant more devices", async () => {
  await mf.dispose();
  await start("1", "dev", { TEST_PREVIOUS_FEATURES: "1" });
  const { options, server, roomTicket, connect } = await fixture();
  await registerDevRoom(options, roomTicket);
  const connector = await connect();
  const backlog = vi.spyOn(connector["ws"], "bufferedAmount", "get");
  try {
    backlog.mockReturnValue(9 * MAX_QUEUED);
    await server.issue("session");
    backlog.mockReturnValue(9 * MAX_QUEUED + 1);
    await expect(server.issue("session")).rejects.toThrow();
    await connector.ended;
  } finally { backlog.mockRestore(); }
});

it("routes 32 admissions and leaves all of them up when the room refuses the next", async () => {
  await mf.dispose();
  await start();
  const { options, server, roomTicket, connect, peers, packets, closed } = await fixture();
  await registerDevRoom(options, roomTicket);
  await connect();
  const room = { environment: "dev" as const, roomId: options.roomId };
  await server.publish(issueCertificate(generateDeviceKey().signer, room, 1, randomToken(32), Date.now()));
  const admitted: string[] = [];
  for (let number = 1; number <= 33; number++) {
    await (await inspect(options.roomId)).later(200);
    const pass = await server.issue("session");
    const client = await open("/stream", pass, { "x-relay-features": "many" });
    const info = await client.json();
    const packet = handshake(info);
    client.binary(packet);
    await expect.poll(() => packets.length, { interval: 5 }).toBe(number);
    const peer = peers.find(p => p.info.passId === pass.passId)!;
    peer.send(packet);
    await client.receive();
    if (number < 33) {
      await peer.promote("admitted");
      admitted.push(pass.passId);
    } else {
      await expect(peer.promote("admitted")).rejects.toThrow();
      expect(await client.json()).toMatchObject({ kind: "relay-notice", code: "full" });
      // The refusal and the peer closing arrive on different sockets.
      await expect.poll(() => closed.includes(peer), { timeout: 10_000 }).toBe(true);
    }
  }
  expect(server.connected).toBe(true);
  expect(peers.filter(peer => !peer.closed).map(peer => peer.info.passId)).toEqual(admitted);
}, 30_000);

it("tells the engine what has left this computer, once the Relay has it", async () => {
  const { options, server, roomTicket, connect, peers, packets } = await fixture();
  await registerDevRoom(options, roomTicket);
  const connector = await connect();
  const client = await open("/stream", await server.issue("session")), hello = handshake(await client.json());
  client.binary(hello);
  await expect.poll(() => packets.length).toBe(1);
  const peer = peers[0]!, bulk = (size: number) => { const record = Buffer.alloc(size); hello.copy(record); record[1] = 1; record[2] = 0; return record; };
  peer.send(hello);
  await peer.promote("admitted");
  // Little of it isn't worth a question.
  peer.send(bulk(296));
  await client.receive(); await client.receive();
  expect(peer.onTheWay).toBe(72 + 296);
  peer.send(bulk(65_559)); peer.send(bulk(65_559));
  expect(peer.onTheWay).toBe(72 + 296 + 2 * 65_559);
  await client.receive(); await client.receive();
  await expect.poll(() => peer.onTheWay).toBe(0);
  expect(connector["asked"]).toEqual([]);
  // One that is gone has nothing on its way.
  peer.send(bulk(65_559));
  client.socket.close();
  await expect.poll(() => peer.closed).toBe(true);
  expect(server.connected).toBe(true);
});

async function heldReply(scope: "pairing" | "reentry" | "session") {
  await mf.dispose();
  await start();
  const { options, server, roomTicket, connect, peers, packets } = await fixture();
  await registerDevRoom(options, roomTicket);
  const connector = await connect();
  const client = await open("/stream", await server.issue(scope));
  const hello = handshake(await client.json());
  client.binary(hello);
  await expect.poll(() => packets.length).toBe(1);
  const peer = peers[0]!;
  peer.send(hello);
  await client.receive();
  if (scope !== "reentry") await peer.promote(scope === "pairing" ? "pairing-verified" : "admitted");
  const wait = vi.spyOn(connector["pace"]!, "wait").mockReturnValue(5000);
  const release = () => { wait.mockRestore(); connector["flush"](); };
  const reply = Buffer.alloc(296);
  hello.copy(reply);
  reply[1] = 1;
  const close = Buffer.from(reply);
  close[1] = 3;
  peer.send(reply);
  await expect.poll(() => connector["waitingBytes"]).toBe(reply.length);
  return { connector, client, peer, reply, close, release, server, peers, packets };
}

it.each(["pairing", "reentry", "session"] as const)("sends the last %s reply and clean close before ending the stream", async scope => {
  const { connector, client, peer, reply, close, release } = await heldReply(scope);
  const link = [...connector["links"].values()][0]!;
  peer.send(close);
  peer.close();
  await expect.poll(() => link.socket.destroyed).toBe(true);
  expect(connector["links"].size).toBe(1);
  expect(connector["waitingBytes"]).toBeGreaterThanOrEqual(reply.length + close.length);
  release();
  expect(Buffer.from(await client.receive() as ArrayBuffer)).toEqual(reply);
  expect(Buffer.from(await client.receive() as ArrayBuffer)).toEqual(close);
  expect(await client.json()).toMatchObject({ kind: "relay-notice", code: "ended" });
  expect(connector["links"].size).toBe(0);
  expect(connector["waitingBytes"]).toBe(0);
});

it.each(["before its last word", "after its line"])("ends a revoked device's pass once its last word left, when it is revoked %s", async when => {
  const { connector, client, peer, reply, close, release, server } = await heldReply("session");
  const revoke = () => server.revoke(peer.info.passId);
  // The two local channels don't keep an order between them.
  let revoked = when === "before its last word" ? revoke() : undefined;
  if (revoked) await expect.poll(() => [...connector["links"].values()][0]?.revocation).toBeTruthy();
  peer.send(close);
  peer.close();
  await expect.poll(() => [...connector["links"].values()][0]?.final).toBe("ending");
  revoked ??= revoke();
  await sleep(50);
  release();
  await revoked;
  expect(Buffer.from(await client.receive() as ArrayBuffer)).toEqual(reply);
  expect(Buffer.from(await client.receive() as ArrayBuffer)).toEqual(close);
  expect(await client.json()).toEqual({ kind: "relay-notice", code: "ended" });
  expect([connector["links"].size, connector["waitingBytes"], connector["admitted"], server.connected]).toEqual([0, 0, 0, true]);
});

it("sends a removed device's last word also while that device still writes", async () => {
  const { connector, client, peer, reply, close, release, server } = await heldReply("session");
  const socket = [...connector["links"].values()][0]!.socket as net.Socket;
  // The connector hasn't read the close yet, as its device writes on into the closed line.
  socket.pause();
  peer.send(close);
  peer.close();
  for (let sent = socket.bytesWritten, n = 0; n < 2; n++, sent = socket.bytesWritten) {
    client.binary(reply);
    await expect.poll(() => socket.bytesWritten).toBeGreaterThan(sent);
    await sleep(50);
  }
  socket.resume();
  const revoked = server.revoke(peer.info.passId);
  await expect.poll(() => [...connector["links"].values()][0]?.final).toBe("ending");
  release();
  await revoked;
  expect(Buffer.from(await client.receive() as ArrayBuffer)).toEqual(reply);
  expect(Buffer.from(await client.receive() as ArrayBuffer)).toEqual(close);
  expect(await client.json()).toEqual({ kind: "relay-notice", code: "ended" });
  expect([connector["links"].size, connector["waitingBytes"], server.connected]).toEqual([0, 0, true]);
});

it("sends what ends a line before another device's waiting records", async () => {
  const { connector, client, peer, reply, close, server, release, peers, packets } = await heldReply("session");
  release();
  await client.receive();
  const other = await open("/stream", await server.issue("session")), hello = handshake(await other.json());
  other.binary(hello);
  await expect.poll(() => packets.length).toBe(2);
  peers[1]!.send(hello);
  await other.receive();
  await peers[1]!.promote("admitted");
  const wait = vi.spyOn(connector["pace"]!, "wait").mockReturnValue(5_000), sent = vi.spyOn(connector["ws"], "send");
  const answer = Buffer.alloc(296);
  hello.copy(answer);
  answer[1] = 1;
  for (let i = 0; i < 4; i++) peers[1]!.send(answer);
  await expect.poll(() => connector["waitingBytes"]).toBe(4 * answer.length);
  peer.send(reply);
  peer.send(close);
  peer.close();
  await expect.poll(() => [...connector["links"].values()][0]?.final).toBe("ending");
  const revoked = server.revoke(peer.info.passId);
  await expect.poll(() => [...connector["links"].values()][0]?.revocation).toBeTruthy();
  wait.mockRestore();
  connector["flush"]();
  await revoked;
  for (let i = 0; i < 4; i++) expect(Buffer.from(await other.receive() as ArrayBuffer)).toEqual(answer);
  const order = sent.mock.calls.map(([value]) => typeof value === "string" ? (value === "ping" ? value : JSON.parse(value).kind) : (value as Buffer).equals(answer) ? "other" : (value as Buffer)[1] === 3 ? "close" : "last word");
  expect(order.filter(kind => kind !== "ping")).toEqual(["last word", "close", "ended", "revoke", "other", "other", "other", "other"]);
});

it("cuts a revoked line whose records can't leave in time, and leaves another device's alone", async () => {
  const { connector, client, peer, reply, close, server, release, peers, packets } = await heldReply("session");
  release();
  await client.receive();
  const other = await open("/stream", await server.issue("session")), hello = handshake(await other.json());
  other.binary(hello);
  await expect.poll(() => packets.length).toBe(2);
  peers[1]!.send(hello);
  await other.receive();
  await peers[1]!.promote("admitted");
  // Only the bulk lane is full. A record that waits there also holds up its own line's last word.
  const pace = connector["pace"]!, original = pace.wait.bind(pace);
  const wait = vi.spyOn(pace, "wait").mockImplementation((lane, bytes) => lane === "bulk" ? 5_000 : original(lane, bytes));
  const bulk = Buffer.from(reply);
  bulk[2] = 0;
  peer.send(bulk);
  peer.send(reply);
  peer.send(close);
  peer.close();
  const from = performance.now(), revoked = server.revoke(peer.info.passId);
  const answer = Buffer.alloc(296);
  hello.copy(answer);
  answer[1] = 1;
  let answers = 0;
  while (client.socket.readyState === 1 && performance.now() - from < 4_000) {
    peers[1]!.send(answer);
    expect(Buffer.from(await other.receive() as ArrayBuffer)).toEqual(answer);
    answers += 1;
    await sleep(100);
  }
  await revoked;
  const took = performance.now() - from;
  expect(took).toBeGreaterThan(1_900);
  expect(took).toBeLessThan(2_600);
  expect(answers).toBeGreaterThan(10);
  expect(await client.json()).toEqual({ kind: "relay-notice", code: "pass-revoked" });
  wait.mockRestore();
  // What waited is gone for good, and the other line is as before.
  connector["flush"]();
  peers[1]!.send(answer);
  expect(Buffer.from(await other.receive() as ArrayBuffer)).toEqual(answer);
  expect([connector["links"].size, connector["waitingBytes"], server.connected]).toEqual([1, 0, true]);
});

it.each(["interruption", "second close", "data after close", "partial data", "invalid close", "socket error"])("drops a waiting pairing reply on %s", async reason => {
  const { connector, client, peer, reply, close, release } = await heldReply("pairing");
  const link = [...connector["links"].values()][0]!;
  if (reason === "invalid close") {
    close[2] = 0;
    peer.send(close);
  } else if (reason === "partial data" || reason === "socket error") {
    peer.send(close);
    await expect.poll(() => link.final).toBe("close");
    if (reason === "partial data") link.socket.emit("data", Buffer.alloc(1));
    else link.socket.destroy(new Error("stream ended"));
  } else if (reason !== "interruption") {
    peer.send(close);
    peer.send(reason === "second close" ? close : reply);
  }
  peer.close();
  await expect.poll(() => connector["links"].size).toBe(0);
  release();
  expect(await client.json()).toMatchObject({ kind: "relay-notice", code: "ended" });
  expect(connector["waitingBytes"]).toBe(0);
});

it.each(["device", "connector"])("drops a clean final reply if the %s leaves before its turn", async side => {
  const { connector, client, peer, close, release } = await heldReply("reentry");
  peer.send(close);
  peer.close();
  await expect.poll(() => [...connector["links"].values()][0]?.final).toBe("ending");
  if (side === "device") client.socket.close();
  else connector.stop();
  await expect.poll(() => connector["links"].size).toBe(0);
  expect(connector["waitingBytes"]).toBe(0);
  release();
});

it("discards waiting records and commands when their peer goes away", async () => {
  await mf.dispose();
  await start();
  const { options, server, roomTicket, connect, peers, packets } = await fixture();
  await registerDevRoom(options, roomTicket);
  const connector = await connect();
  const room = { environment: "dev" as const, roomId: options.roomId };
  await server.publish(issueCertificate(generateDeviceKey().signer, room, 1, randomToken(32), Date.now()));
  const client = await open("/stream", await server.issue("session"));
  const message = handshake(await client.json());
  client.binary(message);
  await expect.poll(() => packets.length).toBe(1);
  const wait = vi.spyOn(connector["pace"]!, "wait").mockReturnValue(5_000);
  peers[0]!.send(message);
  await expect.poll(() => connector["waitingBytes"]).toBe(message.length);
  const promotion = expect(peers[0]!.promote("admitted")).rejects.toThrow();
  await expect.poll(() => connector["waitingBytes"]).toBeGreaterThan(message.length);
  client.socket.close();
  await promotion;
  await expect.poll(() => peers[0]!.closed).toBe(true);
  expect(connector["waitingBytes"]).toBe(0);
  wait.mockRestore();
  expect(server.connected).toBe(true);
});

it.each([false, true])("reports the live count at pairing only with the larger list (%s)", async expanded => {
  await mf.dispose();
  await start("1", "dev", expanded ? {} : { TEST_PREVIOUS_FEATURES: "1" });
  const { options, server, roomTicket, connect, peers, packets } = await fixture();
  await registerDevRoom(options, roomTicket);
  await connect();
  const room = await inspect(options.roomId);
  await room.fill(expanded ? 3499 : 255, false);
  const pass = await server.issue("pairing");
  const client = await open("/stream", pass);
  const packet = handshake(await client.json());
  client.binary(packet);
  await expect.poll(() => packets.length).toBe(1);
  const peer = peers[0]!;
  peer.send(packet);
  await client.receive();
  expect(await peer.promote("pairing-verified")).toBe(expanded ? 3500 : undefined);
});

it.each([false, true])("allows sixteen concurrent renewals and reserves a separate revocation only with many-passes (%s)", async modern => {
  await mf.dispose();
  await start("1", "dev", modern ? {} : { TEST_PREVIOUS_FEATURES: "1" });
  const { options, server, roomTicket, connect } = await fixture();
  await registerDevRoom(options, roomTicket);
  const connector = await connect();
  const prior = await server.issue("session");
  connector["ws"].pause();
  const pending = Promise.allSettled([
    ...Array.from({ length: 16 }, () => [server.issue("session"), server.issue("reentry")]).flat(),
    server.issue("session"),
    server.revoke(prior.passId),
  ]);
  try {
    await expect.poll(() => connector["replies"].size, { timeout: 2_000 }).toBe(modern ? 33 : 32);
  } finally { connector["ws"].resume(); }
  const answers = await pending;
  expect(answers.slice(0, 32).every(answer => answer.status === "fulfilled")).toBe(true);
  expect(answers[32]!.status).toBe("rejected");
  expect(answers[33]!.status).toBe(modern ? "fulfilled" : "rejected");
  expect(server.connected).toBe(true);
});

it("answers full publications and still revokes and publishes on the same connection", async () => {
  await mf.dispose();
  await start();
  const { options, server, roomTicket, connect } = await fixture();
  await registerDevRoom(options, roomTicket);
  await connect();
  const room = await inspect(options.roomId);
  await room.fill(3999, false);
  const pass = await server.issue("session");
  for (let i = 0; i < 33; i++) await expect(server.issue("session")).rejects.toThrow();
  await server.revoke(pass.passId);
  expect((await server.issue("session")).scope).toBe("session");
  expect(server.connected).toBe(true);
});

it("keeps the exact pair of an admitted device when the room cannot renew it", async () => {
  await mf.dispose();
  await start();
  const { options, server, roomTicket, connect, peers, packets } = await fixture();
  await registerDevRoom(options, roomTicket);
  await connect();
  const room = await inspect(options.roomId);
  await room.fill(3998, false);
  const session = await server.issue("session"), reentry = await server.issue("reentry");
  const client = await open("/stream", session);
  const packet = handshake(await client.json());
  client.binary(packet);
  await expect.poll(() => packets.length).toBe(1);
  const peer = peers[0]!;
  peer.send(packet);
  await client.receive();
  await peer.promote("admitted");
  await expect(server.issue("session")).rejects.toThrow("relay-pass-limit");
  const pair = { session: { passId: session.passId, exp: session.exp }, reentry: { passId: reentry.passId, exp: reentry.exp } };
  expect(await server.keep(pair)).toEqual({ session, reentry });
  expect(await room.ledger()).toMatchObject({ live: 4000 });
  expect(peer.closed).toBe(false);
  expect(client.socket.readyState).toBe(1);
});
