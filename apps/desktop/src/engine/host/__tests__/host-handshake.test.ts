import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REMOTE_PROTOCOL } from "@zeros/protocol/remote-host";
import {
  REMOTE_CHALLENGE_TTL_MS,
  REMOTE_SIGNATURE_CONTEXTS,
  remoteComparisonCode,
  remoteHandshakeTranscript,
  remoteSignedMessage,
  signRemoteAdmission,
  signRemotePairCancel,
  signRemotePairConfirm,
  signRemotePairRequest,
  verifyRemoteAccessEnded,
  verifyRemotePairOffer,
  verifyRemotePairVerdict,
  verifyRemoteWelcome,
  type RemoteChallenge,
  type RemoteDeviceSigner,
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

/** Counts every signature, so a test can prove the host signed nothing. */
function spy(inner: RemoteDeviceSigner): RemoteDeviceSigner & { calls: number } {
  const counted = { publicKey: inner.publicKey, calls: 0, sign: (message: Uint8Array) => { counted.calls += 1; return inner.sign(message); } };
  return counted;
}
function connection(clock = { now: 1_800_000_000_000 }, versions: readonly number[] = [2], signer: RemoteDeviceSigner = host) {
  return new HostHandshake({
    identity: { hostId: HOST, profileId: PROFILE, bootId: BOOT, hostKey: host.publicKey, versions },
    signer,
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
/** The controller's validated admission signature for a challenge. */
function admit(c: { intro: RemoteIntroduction; challenge: RemoteChallenge }, key: RemoteDeviceSigner = controller) {
  const signed = signRemoteAdmission(nodeRemoteCrypto, key, c.intro, c.challenge, pinned, CONTROLLER);
  if (!signed.ok) throw new Error(signed.reason);
  return signed.hello;
}
/** Unvalidated signing, for negative cases the validated entry point refuses to produce. */
function forgeHello(c: { intro: RemoteIntroduction; challenge: RemoteChallenge }, key: RemoteDeviceSigner) {
  const transcript = remoteHandshakeTranscript({ introduction: c.intro, challenge: c.challenge }, { controllerId: CONTROLLER, controllerKey: key.publicKey });
  return { type: "hello", controllerId: CONTROLLER, controllerKey: key.publicKey,
    signature: key.sign(remoteSignedMessage(nodeRemoteCrypto, REMOTE_SIGNATURE_CONTEXTS.controllerHello, transcript, null)) };
}
function forgePairRequest(c: { intro: RemoteIntroduction; challenge: RemoteChallenge }, key: RemoteDeviceSigner, controllerName: string) {
  const transcript = remoteHandshakeTranscript({ introduction: c.intro, challenge: c.challenge }, { controllerId: null, controllerKey: key.publicKey });
  return { type: "pair-request", controllerKey: key.publicKey, controllerName,
    signature: key.sign(remoteSignedMessage(nodeRemoteCrypto, REMOTE_SIGNATURE_CONTEXTS.controllerPairRequest, transcript, { controllerName })) };
}
function pair(handshake: HostHandshake) {
  const c = introduce(handshake, introduction({ mode: "pair" }));
  const signed = signRemotePairRequest(nodeRemoteCrypto, controller, c.intro, c.challenge, null, "Studio Mac");
  if (!signed.ok) throw new Error(signed.reason);
  return { ...c, request: signed.request, transcript: signed.transcript };
}

describe("host handshake", () => {
  it("admits a registered controller and signs a welcome the controller verifies against its pin", () => {
    const handshake = connection();
    const { intro, challenge } = introduce(handshake);
    const admitted = handshake.hello(admit({ intro, challenge }));
    if (!admitted.ok) throw new Error(admitted.reason);
    expect(admitted).toMatchObject({ controllerId: CONTROLLER, controllerKey: controller.publicKey });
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
    const hello = admit({ intro, challenge });
    expect(handshake.hello(hello).ok).toBe(true);
    expect(handshake.hello(hello)).toEqual({ ok: false, reason: "challenge-used" });

    const clock = { now: 1_800_000_000_000 };
    const late = connection(clock);
    const second = introduce(late);
    clock.now += REMOTE_CHALLENGE_TTL_MS;
    expect(late.hello(admit(second)))
      .toEqual({ ok: false, reason: "challenge-expired" });
  });

  it("never accepts a hello signed for another connection's challenge", () => {
    const a = connection();
    const b = connection();
    const intro = introduction();
    const first = introduce(a, intro);
    introduce(b, intro);
    const forA = admit(first);
    expect(b.hello(forA)).toEqual({ ok: false, reason: "bad-signature" });
    // A's challenge was never touched, so A still admits it.
    expect(a.hello(forA).ok).toBe(true);
  });

  it("refuses a key the host did not register and a signature from the wrong key", () => {
    const stranger = generateDeviceKey().signer;
    const handshake = connection();
    const { intro, challenge } = introduce(handshake);
    expect(handshake.hello(admit({ intro, challenge }, stranger)))
      .toEqual({ ok: false, reason: "key-mismatch" });
    const other = connection();
    const second = introduce(other);
    const forged = { ...forgeHello(second, stranger), controllerKey: controller.publicKey };
    expect(other.hello(forged)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("pairs with proof of possession on both sides and the same comparison code on both screens", () => {
    const handshake = connection();
    const { intro, challenge, request } = pair(handshake);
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

  it("issues no challenge and signs nothing when its signer does not hold the advertised host key", () => {
    const wrong = spy(generateDeviceKey().signer);
    for (const mode of ["admit", "pair"] as const) {
      const handshake = connection(undefined, [2], wrong);
      const intro = introduction({ mode });
      expect(handshake.introduce(intro, size(intro))).toBeNull();
      expect(handshake.hello({})).toEqual({ ok: false, reason: "no-challenge" });
      expect(handshake.pairRequest({})).toEqual({ ok: false, reason: "no-challenge" });
    }
    expect(wrong.calls).toBe(0);
    // The same spy around the right key signs exactly once per welcome.
    const right = spy(host);
    const handshake = connection(undefined, [2], right);
    const admitted = handshake.hello(admit(introduce(handshake)));
    if (!admitted.ok) throw new Error(admitted.reason);
    expect(right.calls).toBe(0);
    admitted.welcome({ principal, grant });
    expect(right.calls).toBe(1);
  });

  it("verifies the controller's signed confirmation and cancellation for this pairing only", () => {
    const handshake = connection();
    const { request, transcript } = pair(handshake);
    const pairing = handshake.pairRequest(request);
    if (!pairing.ok) throw new Error(pairing.reason);
    expect(pairing.decision(PAIRING, signRemotePairConfirm(nodeRemoteCrypto, controller, transcript, PAIRING))).toEqual({ ok: true, kind: "confirm" });
    expect(pairing.decision(PAIRING, signRemotePairCancel(nodeRemoteCrypto, controller, transcript, PAIRING))).toEqual({ ok: true, kind: "cancel" });
    expect(pairing.decision(PAIRING, signRemotePairConfirm(nodeRemoteCrypto, controller, transcript, uuid(6))))
      .toEqual({ ok: false, reason: "wrong-pairing" });
    const stranger = generateDeviceKey().signer;
    expect(pairing.decision(PAIRING, signRemotePairConfirm(nodeRemoteCrypto, stranger, transcript, PAIRING))).toEqual({ ok: false, reason: "bad-signature" });
    expect(pairing.decision(PAIRING, { type: "pair-confirm", pairingId: PAIRING })).toEqual({ ok: false, reason: "invalid" });
  });

  it("signs an access-ended the controller verifies only for this connection's transcript", () => {
    const handshake = connection();
    const c = introduce(handshake);
    const signed = signRemoteAdmission(nodeRemoteCrypto, controller, c.intro, c.challenge, pinned, CONTROLLER);
    if (!signed.ok) throw new Error(signed.reason);
    const admitted = handshake.hello(signed.hello);
    if (!admitted.ok) throw new Error(admitted.reason);
    const ended = admitted.accessEnded("revoked");
    expect(verifyRemoteAccessEnded(nodeRemoteCrypto, host.publicKey, signed.transcript, ended)).toEqual({ ok: true, reason: "revoked" });
    const other = connection();
    const o = introduce(other);
    const elsewhere = signRemoteAdmission(nodeRemoteCrypto, controller, o.intro, o.challenge, pinned, CONTROLLER);
    if (!elsewhere.ok) throw new Error(elsewhere.reason);
    expect(verifyRemoteAccessEnded(nodeRemoteCrypto, host.publicKey, elsewhere.transcript, ended)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("refuses a pairing request on an admit connection and an admit hello on a pairing connection", () => {
    const admitting = connection();
    const a = introduce(admitting);
    expect(admitting.pairRequest(forgePairRequest(a, controller, "Mac")))
      .toEqual({ ok: false, reason: "wrong-mode" });
    const pairing = connection();
    const p = introduce(pairing, introduction({ mode: "pair" }));
    expect(pairing.hello(forgeHello(p, controller)))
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
