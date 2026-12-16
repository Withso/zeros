import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished } from "vitest";
import { signRemoteAdmission, type RemoteChallenge, type RemoteIntroduction } from "@zeros/protocol/remote-pairing";
import { answerChallenge, introduce } from "@zeros/protocol/relay/admission";
import { randomToken } from "@zeros/protocol/relay/credentials";
import type { Pass } from "@zeros/protocol/relay/passes";
import { respondToOffer, verifyReply } from "@zeros/protocol/relay/replies";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import { generateDeviceKey, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { principalOf } from "../../../src/engine/host/controllers";
import { RelayIngress } from "../../../src/engine/transport/relay-ingress";
import { decodeRelayFrame } from "../../../src/engine/transport/relay-wire";
import {
  Client, FULL, HOST, PROFILE, answerRequest, operation, repoDestination, startHarness, tempDir, workspaceDestination,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { mf, ticket } from "../../../../../apps/relay/test/harness";
import { inspect, signed } from "../../../../../apps/relay/test/client";
import { registerDevRoom, RelayConnector } from "../relay-connector";
import { latestRelayCertificate, openDevRelay, relaySend } from "../relay-carrier";

async function fixture() {
  const dir = tempDir("zrw-");
  const { headers, slot, pair, roomId } = await ticket();
  const room = { roomId, environment: "dev" as const };
  const token = randomToken(32);
  const host = generateDeviceKey().signer;
  const device = generateDeviceKey().signer;
  const roomKey = signed(pair);
  const keys = new RelayKeys(host, room);
  const pin = { hostId: HOST, profileId: PROFILE, hostKey: host.publicKey };
  let ingress!: RelayIngress;
  const h = await startHarness(dir, { clock: { now: Date.now() }, device: { signer: host, relay(db, controllers) {
    return ingress = new RelayIngress({
      enabled: true, token, roomId, db, controllers, roomKey: roomKey.publicKey, keys, invitationKey: randomBytes(32),
    });
  } } });
  const stop = new AbortController();
  const port = Number((await mf.ready).port);
  const options = { enabled: true, port, roomId, roomKey, slot, token, runtimeDir: h.runtimeDir, signal: stop.signal };
  onTestFinished(async () => {
    stop.abort();
    await h.transport.stop();
    h.pairings?.close();
    h.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await registerDevRoom(options, headers.Authorization.slice(7));
  const connector = await RelayConnector.connect(options);
  const cert = await ingress.publish();
  const opts = (pass: Pass) => ({
    enabled: true, port, roomId, certificate: cert, pin, pass, signal: stop.signal, mayAct: () => true,
  });

  async function open(pass: Pass) {
    const messages: Array<{ frame: unknown; lane: string }> = [];
    const input = opts(pass);
    input.certificate = await latestRelayCertificate(input);
    const link = await openDevRelay(input, (bytes, lane) => messages.push({ frame: decodeRelayFrame(bytes), lane }));
    const take = async (lane = "control") => {
      await expect.poll(() => messages.length, { interval: 5, timeout: 3000 }).toBeGreaterThan(0);
      const entry = messages.shift()!;
      expect(entry.lane).toBe(lane);
      return entry.frame;
    };
    const send = (frame: unknown) => relaySend(link, frame);
    const authenticate = async (identity: Parameters<typeof introduce>[2]) => {
      const intro = introduce(link.channel, device, identity);
      send(intro);
      const request = answerChallenge(link.channel, room, cert.generation, pin, device, identity, intro, await take());
      send(request.frame);
      return {
        verify: (reply: unknown) => verifyReply(pin, request.transcript, reply, Date.now()),
        confirm: (offer: unknown) => respondToOffer(pin, device, request.transcript, offer, "confirm", Date.now()),
      };
    };
    return { take, send, link, messages, authenticate };
  }
  async function direct(controllerId: string) {
    const client = await Client.connect(h.socketPath);
    const intro: RemoteIntroduction = { type: "introduce", protocol: "zeros.remote", mode: "admit", nonce: randomToken(32), versions: [3] };
    client.send(intro);
    const challenge = await client.waitFor(f => f.type === "challenge") as unknown as RemoteChallenge;
    const answer = signRemoteAdmission(nodeRemoteCrypto, device, intro, challenge, pin, controllerId);
    if (!answer.ok) throw new Error(answer.reason);
    client.send(answer.hello);
    await client.waitFor(f => f.type === "welcome");
    return client;
  }
  return { h, connector, device, pin, cert, authority: ingress.authority, open, opts, direct };
}

it("pairs on local workerd, switches to direct SSH admission and back with the same cursor, receipts and grant", async () => {
  const { h, cert, authority, open, direct } = await fixture();
  const invitation = await authority.invite(cert);
  const pair = await open(invitation.pass);
  const owner = await pair.authenticate({
    mode: "pair", invitationId: invitation.invitationId, secret: invitation.secret, controllerName: "Dev Mac",
  });
  const confirm = owner.confirm(await pair.take());
  pair.send(confirm.frame);
  await expect.poll(() => authority.review()).toMatchObject({ confirmed: true });
  authority.approve(confirm.frame.pairingId, confirm.code, { repositories: { web: FULL } });
  const verdict = owner.verify(await pair.take());
  if (verdict.type !== "pair-verdict") throw new Error("pairing refused");
  await pair.link.ended;
  const { controllerId } = verdict;
  const principal = principalOf(h.controllers.grant(controllerId)!);
  const admit = async (pass: Pass) => {
    const connection = await open(pass);
    const proof = await connection.authenticate({ mode: "admit", controllerId });
    const welcome = proof.verify(await connection.take());
    if (welcome.type !== "welcome") throw new Error("admission refused");
    connection.link.admit();
    return { ...connection, proof, welcome };
  };
  const a = await admit(verdict.session);
  a.send({ id: "sync", type: "snapshot" });
  const snapshot = await a.take("bulk") as { result: { result: { cursor: unknown } } };
  const cursor = snapshot.result.result.cursor;
  const create = operation(principal, "workspace.create", repoDestination("web"), {});
  a.send({ type: "operate", id: "create", ...create });
  const created = await a.take("bulk") as { result: { result: { workspaceId: string } } };
  const { workspaceId } = created.result.result;
  a.link.close();
  const ssh = await direct(controllerId);
  expect(await ssh.call("operate", create)).toMatchObject({ ok: true, replayed: true, result: { workspaceId } });
  expect(h.port.workspaces.size).toBe(1);
  const destination = workspaceDestination(workspaceId);
  const chatId = "88fc28d0-d7ea-4e2c-b4e7-6e52592bead5";
  expect(await ssh.call("operate", operation(principal, "chats.upsert", destination, { chat: { chatId } }))).toMatchObject({ ok: true });
  const prompt = operation(principal, "AGENT_PROMPT", destination, { chatId, prompt: "fixture" });
  const started = await ssh.call("operate", prompt);
  const { turnId } = started.result as { turnId: string };
  h.port.text(turnId, "from a direct session");
  await ssh.close();
  const b = await admit(a.welcome.session);
  b.send({ type: "resume", id: "resume", cursor, bootId: h.bootId });
  expect(await b.take("bulk")).toMatchObject({ type: "event", event: { text: "from a direct session" } });
  expect(await b.take("bulk")).toMatchObject({ type: "result", result: { ok: true, result: { replayed: 1 } } });
  b.send({ type: "operate", id: "again", ...prompt });
  expect(await b.take("bulk")).toMatchObject({ result: { ok: true, replayed: true, result: { turnId } } });
  expect(h.port.starts).toBe(1);
  h.port.permission(turnId);
  expect(await b.take()).toEqual({ type: "prompt-pending" });
  const permission = await b.take("bulk") as { event: Parameters<typeof answerRequest>[1] };
  expect(permission.event.kind).toBe("permission");
  b.send({ type: "answer", id: "deny", ...answerRequest(principal, permission.event, "deny") });
  expect(await b.take()).toMatchObject({ id: "deny", result: { ok: true } });
  expect(h.port.answers).toMatchObject([{ response: { decision: "deny" } }]);
  b.send({ type: "operate", id: "stop", ...operation(principal, "AGENT_CANCEL", destination, { chatId, turnId }) });
  expect(await b.take()).toMatchObject({ result: { ok: true } });
  expect(h.port.cancels).toEqual([turnId]);
  expect(await b.take("bulk")).toMatchObject({ type: "event", event: { kind: "done" } });
  h.controllers.revoke(controllerId);
  expect(b.proof.verify(await b.take())).toMatchObject({ type: "access-ended", reason: "revoked" });
  await b.link.ended;
}, 20_000);

it("does not challenge v3 on the relay, and keeps SSH working after connector loss", async () => {
  const { authority, open, cert, connector, direct, h, device } = await fixture();
  const invitation = await authority.invite(cert);
  const a = await open(invitation.pass);
  a.send({ type: "introduce", protocol: "zeros.remote", mode: "pair", nonce: randomToken(32), versions: [3] });
  await a.link.ended;
  expect(a.messages).toEqual([]);
  expect(authority.review()).toBeUndefined();
  connector.stop();
  await connector.ended;
  const grant = h.controllers.register({ deviceKey: device.publicKey, displayName: "Mac", repositories: { web: FULL } });
  const ssh = await direct(grant.controllerId);
  expect(await ssh.call("snapshot", {})).toMatchObject({ ok: true });
  await ssh.close();
});

it("refuses an invalid pin and a disabled or suspended controller before a tunnel starts", async () => {
  const { authority, cert, opts } = await fixture();
  const target = opts((await authority.invite(cert)).pass);
  for (const change of [
    { enabled: false }, { mayAct: () => false }, { signal: AbortSignal.abort() }, { port: 99999 },
    { pin: { ...target.pin, hostKey: generateDeviceKey().signer.publicKey } },
  ]) {
    await expect(openDevRelay({ ...target, ...change }, () => undefined)).rejects.toThrow();
  }
});

it("cuts off an existing relay session synchronously on removal without touching the SSH grant", async () => {
  const { authority, open, h, device, direct } = await fixture();
  const grant = h.controllers.register({ deviceKey: device.publicKey, displayName: "Mac", repositories: { web: FULL } });
  const { session } = await authority.issueFor(grant, () => true);
  const ssh = await direct(grant.controllerId);
  const connection = await open(session);
  const proof = await connection.authenticate({ mode: "admit", controllerId: grant.controllerId });
  expect(proof.verify(await connection.take())).toMatchObject({ type: "welcome" });
  connection.link.admit();
  expect(h.transport.connected(grant.controllerId)).toBe(2);
  authority.removeCarrier(grant.controllerId);
  expect(h.transport.connected(grant.controllerId)).toBe(1);
  expect(await ssh.call("snapshot", {})).toMatchObject({ ok: true });
  expect(h.controllers.grant(grant.controllerId)).toEqual(grant);
  await connection.link.ended;
  await ssh.close();
});

it("keeps stale and offline room evidence separate from a signed end of access", async () => {
  const { authority, cert, open, opts, h, device } = await fixture();
  const grant = h.controllers.register({ deviceKey: device.publicKey, displayName: "Mac", repositories: { web: FULL } });
  const active = await open((await authority.issueFor(grant, () => true)).session);
  const input = opts((await authority.issueFor(grant, () => true)).session);
  const room = await inspect(cert.roomId);
  await room.impair("stale");
  await expect(openDevRelay(input, () => undefined)).rejects.toMatchObject({
    evidence: { kind: "relay-notice", code: "host-stale" },
  });
  expect(await active.link.ended).toEqual({ kind: "relay-notice", code: "host-stale" });
  await expect(openDevRelay(input, () => undefined)).rejects.toMatchObject({
    evidence: { kind: "relay-notice", code: "host-offline" },
  });
  expect(h.controllers.grant(grant.controllerId)).toEqual(grant);
});
