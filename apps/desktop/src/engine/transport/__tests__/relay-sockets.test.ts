import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { afterEach, expect } from "vitest";
import { posixOnly as it } from "../../host/__tests__/profile-fixtures";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { PassBook } from "@zeros/protocol/relay/passes";
import { generateDeviceKey } from "../../host/device-keys";
import { HostRelaySockets, type EngineStream } from "../relay-sockets";
import { encodeRemoteFrame } from "../remote-frames";
import { Client, tempDir } from "./remote-host-fixtures";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const dir = fs.realpathSync(tempDir("zrl-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const token = randomToken(32);
  const roomId = randomToken(16);
  const signer = generateDeviceKey().signer;
  let drains = 0;
  const peers: EngineStream[] = [];
  const received: Buffer[] = [];
  const server = await HostRelaySockets.start({
    enabled: true, runtimeDir: dir, token, roomId, roomKey: signer.publicKey,
    accept(peer) {
      peers.push(peer);
      return { drain() { drains++; }, packet(data) { received.push(Buffer.from(data)); }, closed() {} };
    },
  });
  cleanup.push(() => server.stop());
  const open = async (name: string) => {
    const c = await Client.connect(path.join(dir, "remote", name));
    cleanup.push(() => c.close());
    return c;
  };
  const hello = { kind: "connect", token, roomId, epoch: 8 };
  const connect = async () => {
    const control = await open("relay-control.sock");
    control.send(hello);
    const response = await control.waitFor(f => f.kind === "connected");
    return { control, dataToken: response.token as string };
  };
  return { drained: () => drains, peers, server, received, hello, open, connect, signer };
}

it("binds data sockets to one authenticated connector and rejects stale local tokens before delivering bytes", async () => {
  const { server, peers, connect, open, hello } = await fixture();
  const a = await connect();
  const second = await open("relay-control.sock");
  second.send(hello);
  await second.done;
  expect(second.bytes).toBe(0);
  expect(server.connected).toBe(true);
  const inFlight = server.issue("pairing");
  const refused = expect(inFlight).rejects.toThrow("relay-connector-offline");
  await a.control.waitFor(f => f.kind === "issue");
  await a.control.close();
  await refused;
  const b = await connect();
  expect(a.dataToken === b.dataToken).toBe(false);
  const start = { kind: "attach", scope: "pairing", stream: randomBytes(8).toString("base64url"), generation: 1, passId: randomToken(16) };
  for (const token of [a.dataToken, hello.token]) {
    const stale = await open("relay.sock");
    stale.send({ ...start, token });
    await stale.done;
    expect(stale.bytes).toBe(0);
  }
  expect(peers).toHaveLength(0);
  expect(server.connected).toBe(true);
});

it("reassembles fragmented and coalesced records, dropping a stream on the wrong generation or a bogus length", async () => {
  const { server, received, peers, connect, open, drained } = await fixture();
  const { dataToken } = await connect();
  const client = await open("relay.sock");
  const start = { kind: "attach", token: dataToken, scope: "session", stream: randomBytes(8).toString("base64url"), generation: 5, passId: randomToken(16) };
  const prefix = encodeRemoteFrame(start);
  const frame = Buffer.alloc(76);
  frame.writeUInt32BE(72);
  frame[4] = 4;
  Buffer.from(start.stream, "base64url").copy(frame, 8);
  frame.writeUInt32BE(start.generation, 16);
  client.raw(prefix.subarray(0, 2));
  client.raw(Buffer.concat([prefix.subarray(2), frame, frame.subarray(0, 7)]));
  client.raw(frame.subarray(7));
  await expect.poll(() => received.length).toBe(2);
  expect(received[0]).toEqual(frame.subarray(4));
  expect(received[1]).toEqual(received[0]);
  // Several small writes can together reach the connector budget before
  // any one socket reaches its Node high-water mark.
  const output: Buffer[] = [];
  client.socket.removeAllListeners("data").on("data", bytes => output.push(bytes));
  peers[0].send(received[0]);
  await expect.poll(drained, { timeout: 600 }).toBeGreaterThan(0);
  await expect.poll(() => Buffer.concat(output)).toEqual(frame);
  const duplicate = await open("relay.sock");
  duplicate.send(start);
  await duplicate.done;
  expect(peers).toHaveLength(1);
  frame.writeUInt32BE(6, 16);
  client.raw(frame);
  await client.done;
  expect(received).toHaveLength(2);
  const oversized = await open("relay.sock");
  oversized.raw(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await oversized.done;
  expect(server.connected).toBe(true);
});

it("refuses a pass for a different scope, room, epoch or signer and ends on an unsolicited reply", async () => {
  const { server, signer, hello, connect } = await fixture();
  const { control } = await connect();
  const room = hello.roomId;
  const wrong = [
    new PassBook(signer, room, 8).issue("reentry", Date.now()),
    new PassBook(signer, randomToken(16), 8).issue("session", Date.now()),
    new PassBook(signer, room, 9).issue("session", Date.now()),
    new PassBook(generateDeviceKey().signer, room, 8).issue("session", Date.now()),
  ];
  const seen = new Set<string>();
  for (const pass of wrong) {
    const ask = server.issue("session");
    const command = await control.waitFor(f => f.kind === "issue" && !seen.has(f.id!));
    seen.add(command.id!);
    control.send({ kind: "ack", id: command.id, pass });
    await expect(ask).rejects.toThrow("relay-connector-offline");
  }
  control.send({ kind: "ack", id: randomUUID() });
  await control.done;
  expect(server.connected).toBe(false);
});

it("leaves an unsent promotion retryable and rejects the ack if the peer closed before it arrived", async () => {
  const { server, connect, open, peers } = await fixture();
  const { dataToken, control } = await connect();
  const client = await open("relay.sock");
  client.send({ kind: "attach", token: dataToken, scope: "session", stream: randomBytes(8).toString("base64url"), generation: 1, passId: randomToken(16) });
  await expect.poll(() => peers.length).toBe(1);
  const peer = peers[0]!;
  const requests = Array.from({ length: 32 }, () => server.revoke(randomToken(16)));
  const load = Promise.allSettled(requests);
  await expect(peer.promote("admitted")).rejects.toThrow();
  const request = await control.waitFor(f => f.kind === "revoke");
  control.send({ kind: "ack", id: request.id });
  await Promise.race(requests);
  const retry = peer.promote("admitted");
  const refused = expect(retry).rejects.toThrow();
  const sent = await control.waitFor(f => f.kind === "admitted");
  peer.close();
  control.send({ kind: "ack", id: sent.id });
  await refused;
  await control.close();
  await load;
});
