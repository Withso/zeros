import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  acceptRemoteChallenge,
  issueRemoteChallenge,
  MAX_REMOTE_INTRODUCTION_BYTES,
  negotiateDeviceKeyVersion,
  parseRemoteIntroduction,
  REMOTE_CHALLENGE_TTL_MS,
  REMOTE_DEVICE_KEY_VERSION,
  REMOTE_DEVICE_KEY_VERSIONS,
  REMOTE_FIXTURE_VERSION,
  REMOTE_REFUSAL_FALLBACK_TEXT,
  REMOTE_SIGNATURE_CONTEXTS,
  REMOTE_EMPTY_GRANT_VERSION,
  REMOTE_STRUCTURED_REFUSALS_VERSION,
  remoteComparisonCode,
  remoteHandshakeTranscript,
  remoteSignedMessage,
  signRemoteAdmission,
  signRemoteAccessEnded,
  signRemotePairCancel,
  signRemotePairConfirm,
  signRemotePairOffer,
  signRemotePairRequest,
  signRemotePairVerdict,
  signRemoteWelcome,
  verifyRemoteAccessEnded,
  verifyRemoteDeviceHello,
  verifyRemotePairDecision,
  verifyRemotePairOffer,
  verifyRemotePairRequest,
  verifyRemotePairVerdict,
  verifyRemoteWelcome,
  type RemoteChallengeState,
  type RemoteCryptoSuite,
  type RemoteDeviceSigner,
  type RemoteHostHandshakeIdentity,
  type RemoteIntroduction,
} from '../remote-pairing';
import { REMOTE_PROTOCOL } from '../remote-host';

const PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const crypto: RemoteCryptoSuite = {
  sha256: data => new Uint8Array(createHash('sha256').update(data).digest()),
  verify(publicKey, message, signature) {
    try {
      return verify(null, message, createPublicKey({ key: Buffer.concat([PREFIX, Buffer.from(publicKey, 'base64url')]), format: 'der', type: 'spki' }),
        Buffer.from(signature, 'base64url'));
    } catch {
      return false;
    }
  },
};
function signerOf(privateKey: KeyObject): RemoteDeviceSigner & { privateKey: KeyObject } {
  const raw = (createPublicKey(privateKey).export({ format: 'der', type: 'spki' }) as Buffer).subarray(PREFIX.length).toString('base64url');
  return { privateKey, publicKey: raw, sign: message => sign(null, message, privateKey).toString('base64url') };
}
function signer(): RemoteDeviceSigner & { privateKey: KeyObject } {
  return signerOf(generateKeyPairSync('ed25519').privateKey);
}
/** Counts every signature it makes, so a test can prove nothing was signed. */
function spy(inner: RemoteDeviceSigner): RemoteDeviceSigner & { calls: number } {
  const counted = { publicKey: inner.publicKey, calls: 0, sign: (message: Uint8Array) => { counted.calls += 1; return inner.sign(message); } };
  return counted;
}
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const seeded = (fill: number) => signerOf(createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.alloc(32, fill)]), format: 'der', type: 'pkcs8' }));

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const HOST = uuid(1), PROFILE = uuid(2), BOOT = uuid(3), CONTROLLER = uuid(4), PAIRING = uuid(5);
const NOW = 1_800_000_000_000;
const nonce = (fill: number) => Buffer.alloc(32, fill).toString('base64url');
const hostKey = signer();
const controllerKey = signer();
const identity: RemoteHostHandshakeIdentity = { hostId: HOST, profileId: PROFILE, bootId: BOOT, hostKey: hostKey.publicKey, versions: [2] };
const intro = (change: Partial<RemoteIntroduction> = {}): RemoteIntroduction =>
  ({ type: 'introduce', protocol: REMOTE_PROTOCOL, mode: 'admit', versions: [2], nonce: nonce(1), ...change });
const bytes = (frame: unknown) => Buffer.byteLength(JSON.stringify(frame));
const challengeFor = (introduction = intro(), hostNonce = nonce(9), now = NOW) => issueRemoteChallenge(introduction, identity, hostNonce, now)!;
const pinned = { hostId: HOST, profileId: PROFILE, hostKey: hostKey.publicKey };
const grant = { grantEpoch: 1, repositories: { web: ['read' as const, 'run-agent' as const] } };
const principal = { hostId: HOST, profileId: PROFILE, controllerId: CONTROLLER, grantEpoch: 1 };
type Handshake = { introduction: RemoteIntroduction; challenge: RemoteChallengeState['challenge'] };
/** A hello signed without any controller-side validation: what an attacker, or a buggy client, could send. */
function forgeHello(handshake: Handshake, key: RemoteDeviceSigner, controllerId = CONTROLLER) {
  const transcript = remoteHandshakeTranscript(handshake, { controllerId, controllerKey: key.publicKey });
  return { type: 'hello', controllerId, controllerKey: key.publicKey,
    signature: key.sign(remoteSignedMessage(crypto, REMOTE_SIGNATURE_CONTEXTS.controllerHello, transcript, null)) };
}
function forgePairRequest(handshake: Handshake, key: RemoteDeviceSigner, controllerName: string) {
  const transcript = remoteHandshakeTranscript(handshake, { controllerId: null, controllerKey: key.publicKey });
  return { type: 'pair-request', controllerKey: key.publicKey, controllerName,
    signature: key.sign(remoteSignedMessage(crypto, REMOTE_SIGNATURE_CONTEXTS.controllerPairRequest, transcript, { controllerName })) };
}

describe('remote introduction', () => {
  it('answers only a small, well-formed version 2 introduction', () => {
    const good = intro();
    expect(parseRemoteIntroduction(good, bytes(good))).toEqual(good);
    const refused: unknown[] = [
      null, 'hello', 42, [], {},
      { ...good, protocol: 'zeros.local' },
      { ...good, extra: true },
      { ...good, mode: 'admin' },
      { ...good, versions: [] },
      { ...good, versions: Array.from({ length: 9 }, () => 2) },
      { ...good, nonce: 'short' },
      { ...good, type: 'hello' },
    ];
    for (const frame of refused) expect(parseRemoteIntroduction(frame, 64), JSON.stringify(frame)).toBeNull();
    expect(parseRemoteIntroduction(good, MAX_REMOTE_INTRODUCTION_BYTES + 1)).toBeNull();
    expect(parseRemoteIntroduction(good, 0)).toBeNull();
  });

  it('never negotiates the fixture version, so an introduction offering only it gets no challenge', () => {
    expect(REMOTE_FIXTURE_VERSION).toBeLessThan(REMOTE_DEVICE_KEY_VERSION);
    expect(negotiateDeviceKeyVersion([1], [1, 2])).toBeNull();
    expect(negotiateDeviceKeyVersion([1, 2], [1, 2])).toBe(2);
    expect(issueRemoteChallenge(intro({ versions: [1] }), { ...identity, versions: [1, 2] }, nonce(9), NOW)).toBeNull();
    expect(issueRemoteChallenge(intro({ versions: [3] }), identity, nonce(9), NOW)).toBeNull();
    const challenge = issueRemoteChallenge(intro({ versions: [1, 2, 3] }), { ...identity, versions: [1, 2] }, nonce(9), NOW)!.challenge;
    expect(challenge.version).toBe(2);
    expect(challenge.hostVersions).toEqual([2]);
    expect(challenge.expiresAt).toBe(NOW + REMOTE_CHALLENGE_TTL_MS);
  });
});

describe('remote device-key admission', () => {
  function admit(state = challengeFor(), key = controllerKey, controllerId = CONTROLLER) {
    return forgeHello(state, key, controllerId);
  }
  const registered = (id: string) => (id === CONTROLLER ? controllerKey.publicKey : undefined);

  it('admits a hello signed with the registered key, and the controller verifies the pinned host welcome', () => {
    const introduction = intro();
    const state = challengeFor(introduction);
    const signed = signRemoteAdmission(crypto, controllerKey, introduction, state.challenge, pinned, CONTROLLER);
    if (!signed.ok) throw new Error(signed.reason);
    const host = verifyRemoteDeviceHello(crypto, state, signed.hello, registered, NOW + 1);
    expect(host).toMatchObject({ ok: true, controllerId: CONTROLLER });
    if (!host.ok) return;
    const welcome = signRemoteWelcome(crypto, hostKey, host.transcript, { principal, grant });
    const controllerTranscript = signed.transcript;
    expect(controllerTranscript).toBe(host.transcript);
    expect(verifyRemoteWelcome(crypto, pinned, controllerTranscript, CONTROLLER, welcome)).toEqual({ ok: true, principal, grant });
  });

  it('consumes the challenge on the first answer, so a replayed or second hello is refused', () => {
    const state = challengeFor();
    const hello = admit(state);
    expect(verifyRemoteDeviceHello(crypto, state, { ...hello, signature: hello.signature.replace(/^./, c => (c === 'A' ? 'B' : 'A')) }, registered, NOW).ok).toBe(false);
    expect(verifyRemoteDeviceHello(crypto, state, hello, registered, NOW)).toEqual({ ok: false, reason: 'challenge-used' });
  });

  it('refuses a hello after the challenge expired', () => {
    const state = challengeFor();
    expect(verifyRemoteDeviceHello(crypto, state, admit(state), registered, NOW + REMOTE_CHALLENGE_TTL_MS))
      .toEqual({ ok: false, reason: 'challenge-expired' });
  });

  it("binds the challenge to its connection: a hello signed for one connection's challenge fails on another", () => {
    const a = challengeFor(intro({ nonce: nonce(1) }), nonce(9));
    const b = challengeFor(intro({ nonce: nonce(1) }), nonce(10));
    expect(verifyRemoteDeviceHello(crypto, b, admit(a), registered, NOW)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('refuses an unregistered controller, a different key, a pairing connection and a malformed hello', () => {
    expect(verifyRemoteDeviceHello(crypto, challengeFor(), admit(undefined, controllerKey, uuid(99)), registered, NOW))
      .toEqual({ ok: false, reason: 'unknown-controller' });
    const stranger = signer();
    expect(verifyRemoteDeviceHello(crypto, challengeFor(), admit(undefined, stranger), registered, NOW))
      .toEqual({ ok: false, reason: 'key-mismatch' });
    const pairing = challengeFor(intro({ mode: 'pair' }));
    expect(verifyRemoteDeviceHello(crypto, pairing, admit(pairing), registered, NOW)).toEqual({ ok: false, reason: 'wrong-mode' });
    expect(verifyRemoteDeviceHello(crypto, challengeFor(), { type: 'hello', controllerId: CONTROLLER }, registered, NOW))
      .toEqual({ ok: false, reason: 'invalid' });
  });

  it('fails when any transcript field differs between the sides', () => {
    const introduction = intro({ versions: [2, 3] });
    const state = challengeFor(introduction);
    const base = { introduction, challenge: state.challenge };
    const variants: Array<typeof base> = [
      { ...base, introduction: { ...introduction, mode: 'pair' } },
      { ...base, introduction: { ...introduction, versions: [2] } },
      { ...base, introduction: { ...introduction, nonce: nonce(7) } },
      { ...base, challenge: { ...state.challenge, hostVersions: [2, 3] } },
      { ...base, challenge: { ...state.challenge, hostId: uuid(50) } },
      { ...base, challenge: { ...state.challenge, profileId: uuid(51) } },
      { ...base, challenge: { ...state.challenge, bootId: uuid(52) } },
      { ...base, challenge: { ...state.challenge, hostKey: signer().publicKey } },
      { ...base, challenge: { ...state.challenge, nonce: nonce(8) } },
      { ...base, challenge: { ...state.challenge, version: 3 } },
      { ...base, challenge: { ...state.challenge, expiresAt: state.challenge.expiresAt + 1 } },
    ];
    for (const variant of variants) {
      const fresh: RemoteChallengeState = { ...state, used: false };
      expect(verifyRemoteDeviceHello(crypto, fresh, forgeHello(variant, controllerKey), registered, NOW).ok).toBe(false);
    }
    const fresh: RemoteChallengeState = { ...state, used: false };
    expect(verifyRemoteDeviceHello(crypto, fresh, forgeHello(base, controllerKey), registered, NOW).ok).toBe(true);
  });

  it('never accepts a signature made under another context', () => {
    const state = challengeFor();
    const transcript = remoteHandshakeTranscript(state, { controllerId: CONTROLLER, controllerKey: controllerKey.publicKey });
    for (const context of Object.values(REMOTE_SIGNATURE_CONTEXTS).filter(c => c !== REMOTE_SIGNATURE_CONTEXTS.controllerHello)) {
      const forged = controllerKey.sign(remoteSignedMessage(crypto, context, transcript, null));
      const fresh: RemoteChallengeState = { ...state, used: false };
      const hello = { type: 'hello', controllerId: CONTROLLER, controllerKey: controllerKey.publicKey, signature: forged };
      expect(verifyRemoteDeviceHello(crypto, fresh, hello, registered, NOW), context).toEqual({ ok: false, reason: 'bad-signature' });
    }
    // A pairing offer signed by the host does not verify as its welcome.
    const offer = signRemotePairOffer(crypto, hostKey, transcript, { pairingId: PAIRING, expiresAt: NOW });
    const welcome = { type: 'welcome', principal, grant, signature: offer.signature };
    expect(verifyRemoteWelcome(crypto, pinned, transcript, CONTROLLER, welcome)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('reports a changed host device key, host or profile before anything is signed', () => {
    const introduction = intro();
    const state = challengeFor(introduction);
    expect(acceptRemoteChallenge(introduction, state.challenge, { ...pinned, hostKey: signer().publicKey }))
      .toEqual({ ok: false, reason: 'device-key-changed' });
    expect(acceptRemoteChallenge(introduction, state.challenge, { ...pinned, hostId: uuid(60) })).toEqual({ ok: false, reason: 'wrong-host' });
    expect(acceptRemoteChallenge(introduction, state.challenge, { ...pinned, profileId: uuid(61) })).toEqual({ ok: false, reason: 'wrong-profile' });
    expect(acceptRemoteChallenge(introduction, { ...state.challenge, version: 1, hostVersions: [1] }, pinned))
      .toEqual({ ok: false, reason: 'version-not-offered' });
    expect(acceptRemoteChallenge(introduction, { ...state.challenge, extra: 1 }, pinned)).toEqual({ ok: false, reason: 'invalid' });
  });

  it("refuses a welcome for another controller, epoch or grant, or signed by a key other than the pinned host's", () => {
    const state = challengeFor();
    const transcript = remoteHandshakeTranscript(state, { controllerId: CONTROLLER, controllerKey: controllerKey.publicKey });
    const welcome = signRemoteWelcome(crypto, hostKey, transcript, { principal, grant });
    expect(verifyRemoteWelcome(crypto, pinned, transcript, uuid(70), welcome)).toEqual({ ok: false, reason: 'wrong-principal' });
    expect(verifyRemoteWelcome(crypto, pinned, transcript, CONTROLLER, { ...welcome, grant: { ...grant, repositories: { web: ['read', 'run-agent', 'edit'] } } }))
      .toEqual({ ok: false, reason: 'bad-signature' });
    const impostor = signRemoteWelcome(crypto, signer(), transcript, { principal, grant });
    expect(verifyRemoteWelcome(crypto, pinned, transcript, CONTROLLER, impostor)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemoteWelcome(crypto, pinned, transcript + ' ', CONTROLLER, welcome)).toEqual({ ok: false, reason: 'bad-signature' });
  });
});

describe('remote pairing', () => {
  function pair(name = 'Arun’s MacBook') {
    const introduction = intro({ mode: 'pair', nonce: nonce(3) });
    const state = challengeFor(introduction, nonce(4));
    const signed = signRemotePairRequest(crypto, controllerKey, introduction, state.challenge, null, name);
    const request = signed.ok ? signed.request : forgePairRequest(state, controllerKey, name);
    return { introduction, state, request };
  }

  it('proves possession of both keys and gives both sides the same comparison code', () => {
    const { introduction, state, request } = pair();
    const host = verifyRemotePairRequest(crypto, state, request, NOW);
    expect(host).toMatchObject({ ok: true, controllerKey: controllerKey.publicKey, controllerName: 'Arun’s MacBook' });
    if (!host.ok) return;
    const offer = signRemotePairOffer(crypto, hostKey, host.transcript, { pairingId: PAIRING, expiresAt: NOW + 300_000 });
    const controllerTranscript = remoteHandshakeTranscript({ introduction, challenge: state.challenge }, { controllerId: null, controllerKey: controllerKey.publicKey });
    expect(verifyRemotePairOffer(crypto, state.challenge.hostKey, controllerTranscript, offer)).toEqual({ ok: true, pairingId: PAIRING, expiresAt: NOW + 300_000 });
    const code = remoteComparisonCode(crypto, host.transcript, PAIRING);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
    expect(remoteComparisonCode(crypto, controllerTranscript, PAIRING)).toBe(code);
    expect(JSON.stringify([offer, request])).not.toContain(code);

    const verdict = signRemotePairVerdict(crypto, hostKey, host.transcript, PAIRING, { kind: 'approved', controllerId: CONTROLLER, grant });
    expect(verifyRemotePairVerdict(crypto, state.challenge.hostKey, controllerTranscript, PAIRING, verdict))
      .toEqual({ ok: true, verdict: { kind: 'approved', controllerId: CONTROLLER, grant } });
  });

  it('refuses a pairing request whose key the sender does not hold, or that was signed for another name', () => {
    const { state, request } = pair();
    const stranger = signer();
    expect(verifyRemotePairRequest(crypto, { ...state, used: false }, { ...request, controllerKey: stranger.publicKey }, NOW))
      .toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairRequest(crypto, { ...state, used: false }, { ...request, controllerName: 'Another Mac' }, NOW))
      .toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairRequest(crypto, state, request, NOW).ok).toBe(true);
    expect(verifyRemotePairRequest(crypto, state, request, NOW)).toEqual({ ok: false, reason: 'challenge-used' });
  });

  it('refuses a pairing request on an admit connection, after expiry, or with an unsafe display name', () => {
    const admit = challengeFor();
    expect(verifyRemotePairRequest(crypto, admit, forgePairRequest(admit, controllerKey, 'Mac'), NOW))
      .toEqual({ ok: false, reason: 'wrong-mode' });
    const { state, request } = pair();
    expect(verifyRemotePairRequest(crypto, state, request, NOW + REMOTE_CHALLENGE_TTL_MS)).toEqual({ ok: false, reason: 'challenge-expired' });
    for (const name of ['', ' padded', 'two\nlines', 'bell\u0007', 'rtl‮evil', 'esc\u001b[31m', 'x'.repeat(65)]) {
      const fresh = pair(name);
      expect(verifyRemotePairRequest(crypto, fresh.state, fresh.request, NOW), JSON.stringify(name)).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('verifies an offer and verdict only from the key that answered the challenge, for this pairing', () => {
    const { introduction, state, request } = pair();
    const host = verifyRemotePairRequest(crypto, state, request, NOW);
    if (!host.ok) throw new Error('pairing refused');
    const transcript = remoteHandshakeTranscript({ introduction, challenge: state.challenge }, { controllerId: null, controllerKey: controllerKey.publicKey });
    const impostor = signer();
    expect(verifyRemotePairOffer(crypto, state.challenge.hostKey, transcript, signRemotePairOffer(crypto, impostor, transcript, { pairingId: PAIRING, expiresAt: NOW })))
      .toEqual({ ok: false, reason: 'bad-signature' });
    const offer = signRemotePairOffer(crypto, hostKey, transcript, { pairingId: PAIRING, expiresAt: NOW });
    expect(verifyRemotePairOffer(crypto, state.challenge.hostKey, transcript, { ...offer, expiresAt: NOW + 1 })).toEqual({ ok: false, reason: 'bad-signature' });

    const refused = signRemotePairVerdict(crypto, hostKey, transcript, PAIRING, { kind: 'refused' });
    expect(verifyRemotePairVerdict(crypto, state.challenge.hostKey, transcript, uuid(80), refused)).toEqual({ ok: false, reason: 'wrong-pairing' });
    expect(verifyRemotePairVerdict(crypto, state.challenge.hostKey, transcript, PAIRING,
      { ...refused, verdict: { kind: 'approved', controllerId: CONTROLLER, grant } })).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairVerdict(crypto, state.challenge.hostKey, transcript, PAIRING,
      signRemotePairVerdict(crypto, impostor, transcript, PAIRING, { kind: 'approved', controllerId: CONTROLLER, grant })))
      .toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairVerdict(crypto, state.challenge.hostKey, transcript, PAIRING, refused)).toEqual({ ok: true, verdict: { kind: 'refused' } });
  });

  it('derives a comparison code that changes with the transcript and the pairing id', () => {
    const { state } = pair();
    const transcript = remoteHandshakeTranscript(state, { controllerId: null, controllerKey: controllerKey.publicKey });
    const code = remoteComparisonCode(crypto, transcript, PAIRING);
    expect(remoteComparisonCode(crypto, transcript, PAIRING)).toBe(code);
    expect(remoteComparisonCode(crypto, transcript, uuid(81))).not.toBe(code);
    expect(remoteComparisonCode(crypto, remoteHandshakeTranscript(state, { controllerId: null, controllerKey: signer().publicKey }), PAIRING)).not.toBe(code);
    const codes = new Set(Array.from({ length: 200 }, (_, n) => remoteComparisonCode(crypto, transcript, uuid(1000 + n))));
    expect(codes.size).toBeGreaterThan(195);
    for (const value of codes) expect(value).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
  });
});

describe('remote controller signing needs a validated pin', () => {
  it('signs no admission without a pinned host, or against a pin the challenge does not match', () => {
    const introduction = intro();
    const state = challengeFor(introduction);
    const key = spy(controllerKey);
    expect(acceptRemoteChallenge(introduction, state.challenge, null)).toEqual({ ok: false, reason: 'not-paired' });
    expect(signRemoteAdmission(crypto, key, introduction, state.challenge, null, CONTROLLER)).toEqual({ ok: false, reason: 'not-paired' });
    for (const [pin, reason] of [
      [{ ...pinned, hostKey: signer().publicKey }, 'device-key-changed'],
      [{ ...pinned, hostId: uuid(60) }, 'wrong-host'],
      [{ ...pinned, profileId: uuid(61) }, 'wrong-profile'],
    ] as const)
      expect(signRemoteAdmission(crypto, key, introduction, state.challenge, pin, CONTROLLER)).toEqual({ ok: false, reason });
    expect(signRemoteAdmission(crypto, key, introduction, { ...state.challenge, extra: 1 }, pinned, CONTROLLER)).toEqual({ ok: false, reason: 'invalid' });
    expect(signRemoteAdmission(crypto, key, intro({ mode: 'pair' }), state.challenge, pinned, CONTROLLER)).toEqual({ ok: false, reason: 'wrong-mode' });
    expect(key.calls).toBe(0);
    expect(signRemoteAdmission(crypto, key, introduction, state.challenge, pinned, CONTROLLER).ok).toBe(true);
    expect(key.calls).toBe(1);
  });

  it('lets only initial pairing proceed without a pin, and signs no pairing request against a changed pin or with an unsafe name', () => {
    const introduction = intro({ mode: 'pair' });
    const state = challengeFor(introduction);
    const key = spy(controllerKey);
    expect(acceptRemoteChallenge(introduction, state.challenge, null)).toMatchObject({ ok: true });
    expect(signRemotePairRequest(crypto, key, introduction, state.challenge, { ...pinned, hostKey: signer().publicKey }, 'Mac'))
      .toEqual({ ok: false, reason: 'device-key-changed' });
    expect(signRemotePairRequest(crypto, key, introduction, state.challenge, null, 'two\nlines')).toEqual({ ok: false, reason: 'invalid-name' });
    expect(signRemotePairRequest(crypto, key, intro(), state.challenge, null, 'Mac')).toEqual({ ok: false, reason: 'wrong-mode' });
    expect(key.calls).toBe(0);
    expect(signRemotePairRequest(crypto, key, introduction, state.challenge, null, 'Mac').ok).toBe(true);
    expect(key.calls).toBe(1);
  });
});

describe('remote version negotiation', () => {
  it('negotiates only versions this code implements, never one both sides merely offer', () => {
    expect(REMOTE_DEVICE_KEY_VERSIONS).toEqual([2, REMOTE_STRUCTURED_REFUSALS_VERSION, REMOTE_EMPTY_GRANT_VERSION]);
    expect(REMOTE_EMPTY_GRANT_VERSION).toBe(5);
    expect(REMOTE_STRUCTURED_REFUSALS_VERSION).toBe(3);
    // What a version 2 controller shows for a refusal: fixed, and part of the version 3 contract.
    expect(REMOTE_REFUSAL_FALLBACK_TEXT).toBe('Edit was not granted for this turn.');
    expect(negotiateDeviceKeyVersion([4], [4])).toBeNull();
    expect(negotiateDeviceKeyVersion([2, 3, 4], [2, 3, 4])).toBe(3);
    expect(issueRemoteChallenge(intro({ versions: [4] }), { ...identity, versions: [4] }, nonce(9), NOW)).toBeNull();
    const challenge = issueRemoteChallenge(intro({ versions: [2, 3, 4] }), { ...identity, versions: [2, 3, 4] }, nonce(9), NOW)!.challenge;
    expect(challenge).toMatchObject({ version: 3, hostVersions: [2, 3] });
    // A host that claims version 4 is refused before the controller signs anything.
    const introduction = intro({ versions: [4] });
    expect(acceptRemoteChallenge(introduction, { ...challenge, version: 4, hostVersions: [4] }, pinned)).toEqual({ ok: false, reason: 'version-not-offered' });
  });

  it('settles on version 3 when both sides offer it, and on version 2 when either side offers only 2', () => {
    const v3 = { ...identity, versions: [2, 3] };
    // New controller, new host.
    expect(issueRemoteChallenge(intro({ versions: [2, 3] }), v3, nonce(9), NOW)!.challenge).toMatchObject({ version: 3, hostVersions: [2, 3] });
    // Version 2 controller, new host.
    expect(issueRemoteChallenge(intro({ versions: [2] }), v3, nonce(9), NOW)!.challenge).toMatchObject({ version: 2, hostVersions: [2, 3] });
    // New controller, version 2 host: the controller accepts version 2 and signs it.
    const introduction = intro({ versions: [2, 3] });
    const older = issueRemoteChallenge(introduction, identity, nonce(9), NOW)!;
    expect(older.challenge).toMatchObject({ version: 2, hostVersions: [2] });
    expect(acceptRemoteChallenge(introduction, older.challenge, pinned)).toMatchObject({ ok: true });
    // A downgrade is caught by the signatures: the offered and selected versions are in the transcript.
    const honest = remoteHandshakeTranscript(issueRemoteChallenge(introduction, v3, nonce(9), NOW)!, { controllerId: CONTROLLER, controllerKey: controllerKey.publicKey });
    const downgraded = remoteHandshakeTranscript({ introduction, challenge: { ...older.challenge, hostVersions: [2, 3] } }, { controllerId: CONTROLLER, controllerKey: controllerKey.publicKey });
    expect(downgraded).not.toBe(honest);
    // The fixture version is still never a candidate.
    expect(issueRemoteChallenge(intro({ versions: [1] }), { ...identity, versions: [1, 2, 3] }, nonce(9), NOW)).toBeNull();
  });
});

describe('grants that name no repository', () => {
  it('are taken only from version 5, which either older side leaves unchosen', () => {
    const current = { ...identity, versions: REMOTE_DEVICE_KEY_VERSIONS };
    expect(negotiateDeviceKeyVersion(REMOTE_DEVICE_KEY_VERSIONS, REMOTE_DEVICE_KEY_VERSIONS)).toBe(REMOTE_EMPTY_GRANT_VERSION);
    expect(issueRemoteChallenge(intro({ versions: [2, 3] }), current, nonce(9), NOW)!.challenge).toMatchObject({ version: 3, hostVersions: [2, 3, 5] });
    const introduction = intro({ versions: [...REMOTE_DEVICE_KEY_VERSIONS] });
    const older = issueRemoteChallenge(introduction, { ...identity, versions: [2, 3] }, nonce(9), NOW)!.challenge;
    expect(older).toMatchObject({ version: 3, hostVersions: [2, 3] });
    expect(acceptRemoteChallenge(introduction, older, pinned)).toMatchObject({ ok: true });
  });
});

describe('remote interoperability vector', () => {
  it('produces exactly these transcript bytes, signatures and comparison code from fixed keys and nonces', () => {
    const host = seeded(0x11), controller = seeded(0x22);
    expect(host.publicKey).toBe('0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc');
    expect(controller.publicKey).toBe('oJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPA');
    const introduction = intro({ nonce: nonce(1) });
    const state = issueRemoteChallenge(introduction, { ...identity, hostKey: host.publicKey }, nonce(9), NOW)!;
    const signed = signRemoteAdmission(crypto, controller, introduction, state.challenge,
      { hostId: HOST, profileId: PROFILE, hostKey: host.publicKey }, CONTROLLER);
    if (!signed.ok) throw new Error(signed.reason);
    expect(signed.transcript).toBe(VECTOR.transcript);
    expect(signed.hello.signature).toBe(VECTOR.helloSignature);
    expect(signRemoteWelcome(crypto, host, signed.transcript, { principal, grant }).signature).toBe(VECTOR.welcomeSignature);
    expect(remoteComparisonCode(crypto, signed.transcript, PAIRING)).toBe(VECTOR.comparisonCode);
  });

  it('binds version 3 and both offered lists into the same transcript layout, under the same contexts', () => {
    const host = seeded(0x11), controller = seeded(0x22);
    const introduction = intro({ nonce: nonce(1), versions: [2, 3] });
    const state = issueRemoteChallenge(introduction, { ...identity, hostKey: host.publicKey, versions: [2, 3] }, nonce(9), NOW)!;
    const signed = signRemoteAdmission(crypto, controller, introduction, state.challenge,
      { hostId: HOST, profileId: PROFILE, hostKey: host.publicKey }, CONTROLLER);
    if (!signed.ok) throw new Error(signed.reason);
    expect(signed.transcript).toBe(VECTOR_V3.transcript);
    expect(signed.hello.signature).toBe(VECTOR_V3.helloSignature);
    expect(signRemoteWelcome(crypto, host, signed.transcript, { principal, grant }).signature).toBe(VECTOR_V3.welcomeSignature);
    expect(remoteComparisonCode(crypto, signed.transcript, PAIRING)).toBe(VECTOR_V3.comparisonCode);
  });
});

describe('remote pairing confirmation, cancellation and access ended', () => {
  const transcript = remoteHandshakeTranscript(challengeFor(intro({ mode: 'pair' })), { controllerId: null, controllerKey: controllerKey.publicKey });

  it('accepts a confirmation or cancellation only for this pairing, from the key that asked, under its own context', () => {
    const confirm = signRemotePairConfirm(crypto, controllerKey, transcript, PAIRING);
    const cancel = signRemotePairCancel(crypto, controllerKey, transcript, PAIRING);
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, transcript, PAIRING, confirm)).toEqual({ ok: true, kind: 'confirm' });
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, transcript, PAIRING, cancel)).toEqual({ ok: true, kind: 'cancel' });
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, transcript, uuid(90), confirm)).toEqual({ ok: false, reason: 'wrong-pairing' });
    // A cancellation's signature never stands for a confirmation, and the reverse.
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, transcript, PAIRING, { ...confirm, signature: cancel.signature }))
      .toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, transcript, PAIRING, { ...cancel, signature: confirm.signature }))
      .toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, transcript, PAIRING, signRemotePairConfirm(crypto, signer(), transcript, PAIRING)))
      .toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, `${transcript} `, PAIRING, confirm)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemotePairDecision(crypto, controllerKey.publicKey, transcript, PAIRING, { type: 'pair-confirm', pairingId: PAIRING }))
      .toEqual({ ok: false, reason: 'invalid' });
  });

  it('counts access as ended only when the pinned host signed it for this connection', () => {
    const ended = signRemoteAccessEnded(crypto, hostKey, transcript, 'revoked');
    expect(verifyRemoteAccessEnded(crypto, hostKey.publicKey, transcript, ended)).toEqual({ ok: true, reason: 'revoked' });
    expect(verifyRemoteAccessEnded(crypto, hostKey.publicKey, transcript, { ...ended, reason: 'expired' })).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemoteAccessEnded(crypto, hostKey.publicKey, `${transcript} `, ended)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemoteAccessEnded(crypto, hostKey.publicKey, transcript, signRemoteAccessEnded(crypto, signer(), transcript, 'revoked')))
      .toEqual({ ok: false, reason: 'bad-signature' });
    // The host's other signatures over the same transcript never pass for an access-ended.
    const verdict = signRemotePairVerdict(crypto, hostKey, transcript, PAIRING, { kind: 'refused' });
    expect(verifyRemoteAccessEnded(crypto, hostKey.publicKey, transcript, { type: 'access-ended', reason: 'revoked', signature: verdict.signature }))
      .toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyRemoteAccessEnded(crypto, hostKey.publicKey, transcript, { type: 'access-ended', reason: 'gone', signature: ended.signature }))
      .toEqual({ ok: false, reason: 'invalid' });
  });
});

/** Fixed outputs for keys seeded 0x11 (host) and 0x22 (controller); any change to the v2 encoding changes them. */
const VECTOR = {
  transcript: '["zeros.remote.transcript.v2","admit",2,[2],[2],"00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002","00000000-0000-4000-8000-000000000003","0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc","CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk",1800000030000,"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE","00000000-0000-4000-8000-000000000004","oJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPA"]',
  helloSignature: '5fmZGzjAwd9WJFrCv9Ib1_W6j0DgAmd_SkkfnEii7ZKBrmQaD6jsWR-MggAowRq26_uIm7eQT25AhjAyITKdBw',
  welcomeSignature: 'kpo8xQRNUTu63fcyo897R_B0NVY5sSftxASRAguUgGtrJdhn0kWoXfwZZzNuyYr-uybi29iqjK7P1W7UW-oyBA',
  comparisonCode: 'Q4T0GQ',
};

const VECTOR_V3 = {
  transcript: '["zeros.remote.transcript.v2","admit",3,[2,3],[2,3],"00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002","00000000-0000-4000-8000-000000000003","0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc","CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk",1800000030000,"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE","00000000-0000-4000-8000-000000000004","oJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPA"]',
  helloSignature: 'iI6EteLRmerNTdiwbdv2Fziaeaswx8wolqSSUdY5oTnSurSckC5dTFLAz6xnuDB4ntVy5NXt3lPRclbckxrQBg',
  welcomeSignature: 'yOKXm_K-_fT96pSXU5qKRLvJ7gT0hQqWJvB__hzkoJEk7ExRwE5MbvNy2wfczARjIqPDP2_jA-cIKgnNgVJsAg',
  comparisonCode: 'PJ0HY6',
};
