import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, onTestFinished } from "vitest";
import { signRemoteAdmission, type RemoteChallenge, type RemoteIntroduction } from "@zeros/protocol/remote-pairing";
import { answerChallenge, introduce } from "@zeros/protocol/relay/admission";
import { randomToken } from "@zeros/protocol/relay/credentials";
import type { Pass } from "@zeros/protocol/relay/passes";
import { respondToOffer, verifyReply } from "@zeros/protocol/relay/replies";
import { generateDeviceKey, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { RelayIngress } from "../../../src/engine/transport/relay-ingress";
import { decodeRelayFrame } from "../../../src/engine/transport/relay-wire";
import {
  Client, HOST, PROFILE, startHarness, tempDir,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { childLinks } from "../../../src/engine/transport/__tests__/relay-child-links";
import { mf, ticket } from "../../../../../apps/relay/test/harness";
import { signed } from "../../../../../apps/relay/test/client";
import { registerDevRoom, RelayConnector } from "../relay-connector";
import { latestRelayCertificate, openDevRelay, relaySend } from "../relay-carrier";

/** `child`: the engine and its connector talk as in every shipped computer, over the channel between their processes. */
export async function relayFixture(rotateSoon = false, { child = false, ...harness }: Pick<NonNullable<Parameters<typeof startHarness>[1]>, "sessionCapabilities" | "sharedTurns" | "accessFrames" | "directory" | "hostId"> & { child?: boolean } = {}) {
  const links = child ? childLinks() : undefined;
  const dir = tempDir("zrw-");
  const { headers, slot, pair, roomId, ledger, owner } = await ticket();
  const room = { roomId, environment: "dev" as const };
  const token = randomToken(32);
  const host = generateDeviceKey().signer;
  const device = generateDeviceKey().signer;
  const roomKey = signed(pair);
  const clock = { now: Date.now() - (rotateSoon ? 1000 : 0) };
  const pin = { hostId: harness.hostId ?? HOST, profileId: PROFILE, hostKey: host.publicKey };
  let ingress!: RelayIngress;
  const h = await startHarness(dir, { ...harness, clock, device: { signer: host, relay(db, controllers) {
    return ingress = new RelayIngress({
      enabled: true, token, roomId, db, controllers, roomKey: roomKey.publicKey, invitationKey: randomBytes(32), link: links?.engine,
    });
  } } });
  const stop = new AbortController();
  const port = Number((await mf.ready).port);
  const options = { enabled: true, port, roomId, roomKey, slot, token, runtimeDir: h.runtimeDir, signal: stop.signal, link: links?.connector };
  onTestFinished(async () => {
    stop.abort();
    await h.transport.stop();
    h.pairings?.close();
    h.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await registerDevRoom(options, headers.Authorization.slice(7));
  const connector = await RelayConnector.connect(options);
  const initial = clock.now;
  if (rotateSoon) clock.now -= 90 * 86400_000 - 500;
  const cert = await ingress.publish();
  clock.now = initial;
  const opts = (pass: Pass) => ({
    enabled: true, port, roomId, certificate: cert, pin, pass, signal: stop.signal, mayAct: () => true,
  });

  async function open(pass: Pass, controller = device) {
    const messages: Array<{ frame: unknown; lane: string }> = [];
    const input = opts(pass);
    input.certificate = await latestRelayCertificate(input);
    const link = await openDevRelay(input, (bytes, lane) => messages.push({ frame: decodeRelayFrame(bytes), lane }));
    const take = async (lane = "control", timeout = 3000) => {
      await expect.poll(() => messages.length, { interval: 5, timeout }).toBeGreaterThan(0);
      const entry = messages.shift()!;
      expect(entry.lane).toBe(lane);
      return entry.frame;
    };
    const send = (frame: unknown) => relaySend(link, frame);
    const authenticate = async (given: Parameters<typeof introduce>[2]) => {
      const number = randomToken(32), identity = { ...given, number };
      const intro = introduce(link.channel, controller, identity);
      send(intro);
      const request = answerChallenge(link.channel, room, cert.generation, pin, controller, identity, intro, await take());
      send(request.frame);
      return {
        verify: (reply: unknown) => verifyReply(pin, request.transcript, reply, Date.now()),
        confirm: (offer: unknown) => respondToOffer(pin, controller, request.transcript, offer, "confirm", Date.now(), number),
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
  async function restartConnector() {
    await connector.ended;
    await expect.poll(() => ingress.connected).toBe(false);
    const replacement = await RelayConnector.connect(options);
    await ingress.publish();
    return replacement;
  }
  /** Removes the room as its owner would, or as Relay does when it expires. */
  const forget = () => ledger.remove(owner, roomId, slot);
  /** Removes the room, then registers the same room again with a new epoch and connects a new connector to it. */
  async function registerAgain() {
    await ledger.remove(owner, roomId, options.slot);
    const again = await ticket(owner, roomId, pair);
    options.slot = again.slot;
    await registerDevRoom(options, again.headers.Authorization.slice(7));
    return restartConnector();
  }
  return { h, port, ingress, connector, restartConnector, registerAgain, publish: () => ingress.publish(), device, pin, cert, authority: ingress.authority, open, opts, direct, forget };
}
