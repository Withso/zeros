import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REMOTE_PROTOCOL } from "@zeros/protocol/remote-host";
import {
  acceptRemoteChallenge,
  REMOTE_CHALLENGE_TTL_MS,
  remoteComparisonCode,
  remoteHandshakeTranscript,
  signRemoteDeviceHello,
  signRemotePairRequest,
  verifyRemotePairOffer,
  verifyRemotePairVerdict,
  verifyRemoteWelcome,
  type RemoteChallenge,
  type RemoteIntroduction,
} from "@zeros/protocol/remote-pairing";
import { deviceSigner, generateDeviceKey, HostHandshake, newRemoteNonce, nodeRemoteCrypto } from "../device-keys";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = uuid(1), PROFILE = uuid(2), BOOT = uuid(3), CONTROLLER = uuid(4), PAIRING = uuid(5);
const host = generateDeviceKey().signer;
const controller = generateDeviceKey().signer;
const pinned = { hostId: HOST, profileId: PROFILE, hostKey: host.publicKey };
const grant = { grantEpoch: 1, repositories: { web: ["read" as const, "run-agent" as const] } };
const principal = { hostId: HOST, profileId: PROFILE, controllerId: CONTROLLER, grantEpoch: 1 };

function connection(clock = { now: 1_800_000_000_000 }, versions: readonly number[] = [2]) {
  return new HostHandshake({
    identity: { hostId: HOST, profileId: PROFILE, bootId: BOOT, hostKey: host.publicKey, versions },
    signer: host,
    registeredKey: id => (id === CONTROLLER ? controller.publicKey : undefined),
    now: () => clock.now,
  });
}
const introduction = (change: Partial<RemoteIntroduction> = {}): RemoteIntroduction =>
  ({ type: "introduce", protocol: REMOTE_PROTOCOL, mode: "admit", versions: [2], nonce: newRemoteNonce(), ...change });
const size = (frame: unknown) => Buffer.byteLength(JSON.stringify(frame));
function introduce(handshake: HostHandshake, intro = introduction()) {
  const challenge = handshake.introduce(intro, size(intro));
  if (!challenge) throw new Error("no challenge");
  return { intro, challenge };
}

describe("host handshake", () => {
  it("admits a registered controller and signs a welcome the controller verifies against its pin", () => {
    const handshake = connection();
    const { intro, challenge } = introduce(handshake);
    expect(acceptRemoteChallenge(intro, challenge, pinned).ok).toBe(true);
    const admitted = handshake.hello(signRemoteDeviceHello(nodeRemoteCrypto, controller, { introduction: intro, challenge }, CONTROLLER));
    if (!admitted.ok) throw new Error(admitted.reason);
    expect(admitted.controllerId).toBe(CONTROLLER);
    const welcome = admitted.welcome({ principal, grant });
    const transcript = remoteHandshakeTranscript({ introduction: intro, challenge }, { controllerId: CONTROLLER, controllerKey: controller.publicKey });
    expect(verifyRemoteWelcome(nodeRemoteCrypto, pinned, transcript, CONTROLLER, welcome)).toEqual({ ok: true, principal, grant });
  });

  it("answers nothing to garbage, an oversized or fixture-only introduction, or a second introduction", () => {
    const good = introduction();
    for (const [frame, bytes] of [
      ["GET / HTTP/1.1", 14], [{}, 2], [{ ...good, protocol: "zeros.local" }, 120], [good, 4096], [{ ...good, versions: [1] }, size(good)],
    ] as const)
      expect(connection().introduce(frame, bytes)).toBeNull();
    const once = connection();
    expect(once.introduce(good, size(good))).not.toBeNull();
    expect(once.introduce(good, size(good))).toBeNull();
    // A host that still lists the fixture version never offers it in a device-key challenge.
    expect(connection(undefined, [1, 2]).introduce(good, size(good))?.hostVersions).toEqual([2]);
    expect(connection(undefined, [1]).introduce(good, size(good))).toBeNull();
  });

  it("refuses a hello before any challenge, a replayed hello and one past the challenge's lifetime", () => {
    expect(connection().hello({})).toEqual({ ok: false, reason: "no-challenge" });
    const handshake = connection();
    const { intro, challenge } = introduce(handshake);
    const hello = signRemoteDeviceHello(nodeRemoteCrypto, controller, { introduction: intro, challenge }, CONTROLLER);
    expect(handshake.hello(hello).ok).toBe(true);
    expect(handshake.hello(hello)).toEqual({ ok: false, reason: "challenge-used" });

    const clock = { now: 1_800_000_000_000 };
    const late = connection(clock);
    const second = introduce(late);
    clock.now += REMOTE_CHALLENGE_TTL_MS;
    expect(late.hello(signRemoteDeviceHello(nodeRemoteCrypto, controller, { introduction: second.intro, challenge: second.challenge }, CONTROLLER)))
      .toEqual({ ok: false, reason: "challenge-expired" });
  });

  it("never accepts a hello signed for another connection's challenge", () => {
    const a = connection();
    const b = connection();
    const intro = introduction();
    const first = introduce(a, intro);
    introduce(b, intro);
    const forA = signRemoteDeviceHello(nodeRemoteCrypto, controller, { introduction: first.intro, challenge: first.challenge }, CONTROLLER);
    expect(b.hello(forA)).toEqual({ ok: false, reason: "bad-signature" });
    // A's challenge was never touched, so A still admits it.
    expect(a.hello(forA).ok).toBe(true);
  });

  it("refuses a key the host did not register and a signature from the wrong key", () => {
    const stranger = generateDeviceKey().signer;
    const handshake = connection();
    const { intro, challenge } = introduce(handshake);
    expect(handshake.hello(signRemoteDeviceHello(nodeRemoteCrypto, stranger, { introduction: intro, challenge }, CONTROLLER)))
      .toEqual({ ok: false, reason: "key-mismatch" });
    const other = connection();
    const second = introduce(other);
    const forged = { ...signRemoteDeviceHello(nodeRemoteCrypto, stranger, { introduction: second.intro, challenge: second.challenge }, CONTROLLER), controllerKey: controller.publicKey };
    expect(other.hello(forged)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("pairs with proof of possession on both sides and the same comparison code on both screens", () => {
    const handshake = connection();
    const { intro, challenge } = introduce(handshake, introduction({ mode: "pair" }));
    const request = signRemotePairRequest(nodeRemoteCrypto, controller, { introduction: intro, challenge }, "Studio Mac");
    const pairing = handshake.pairRequest(request);
    if (!pairing.ok) throw new Error(pairing.reason);
    expect(pairing).toMatchObject({ controllerKey: controller.publicKey, controllerName: "Studio Mac" });
    const transcript = remoteHandshakeTranscript({ introduction: intro, challenge }, { controllerId: null, controllerKey: controller.publicKey });
    expect(verifyRemotePairOffer(nodeRemoteCrypto, challenge.hostKey, transcript, pairing.offer(PAIRING, 1_800_000_300_000)).ok).toBe(true);
    expect(pairing.comparisonCode(PAIRING)).toBe(remoteComparisonCode(nodeRemoteCrypto, transcript, PAIRING));
    const verdict = pairing.verdict(PAIRING, { kind: "approved", controllerId: CONTROLLER, grant });
    expect(verifyRemotePairVerdict(nodeRemoteCrypto, challenge.hostKey, transcript, PAIRING, verdict))
      .toEqual({ ok: true, verdict: { kind: "approved", controllerId: CONTROLLER, grant } });
    expect(handshake.pairRequest(request)).toEqual({ ok: false, reason: "challenge-used" });
    expect(handshake.hello({})).toEqual({ ok: false, reason: "challenge-used" });
  });

  it("refuses a pairing request on an admit connection and an admit hello on a pairing connection", () => {
    const admit = connection();
    const a = introduce(admit);
    expect(admit.pairRequest(signRemotePairRequest(nodeRemoteCrypto, controller, { introduction: a.intro, challenge: a.challenge }, "Mac")))
      .toEqual({ ok: false, reason: "wrong-mode" });
    const pair = connection();
    const p = introduce(pair, introduction({ mode: "pair" }));
    expect(pair.hello(signRemoteDeviceHello(nodeRemoteCrypto, controller, { introduction: p.intro, challenge: p.challenge as RemoteChallenge }, CONTROLLER)))
      .toEqual({ ok: false, reason: "wrong-mode" });
  });
});

describe("node remote crypto", () => {
  it("verifies only well-formed Ed25519 keys and signatures", () => {
    const message = new TextEncoder().encode("message");
    const signature = controller.sign(message);
    expect(nodeRemoteCrypto.verify(controller.publicKey, message, signature)).toBe(true);
    expect(nodeRemoteCrypto.verify(host.publicKey, message, signature)).toBe(false);
    expect(nodeRemoteCrypto.verify("not-a-key", message, signature)).toBe(false);
    expect(nodeRemoteCrypto.verify(controller.publicKey, message, `${signature}AA`)).toBe(false);
    expect(nodeRemoteCrypto.verify(controller.publicKey, new TextEncoder().encode("other"), signature)).toBe(false);
  });

  it("signs only with an Ed25519 private key", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(() => deviceSigner(privateKey)).toThrow(/Ed25519/);
    const ed = generateKeyPairSync("ed25519");
    expect(() => deviceSigner(ed.publicKey)).toThrow(/Ed25519/);
    expect(deviceSigner(ed.privateKey).publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
