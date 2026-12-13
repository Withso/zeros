import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  acceptRemoteChallenge,
  issueRemoteChallenge,
  MAX_REMOTE_INTRODUCTION_BYTES,
  negotiateDeviceKeyVersion,
  parseRemoteIntroduction,
  REMOTE_CHALLENGE_TTL_MS,
  REMOTE_DEVICE_KEY_VERSION,
  REMOTE_FIXTURE_VERSION,
  REMOTE_SIGNATURE_CONTEXTS,
  remoteComparisonCode,
  remoteHandshakeTranscript,
  remoteSignedMessage,
  signRemoteDeviceHello,
  signRemotePairOffer,
  signRemotePairRequest,
  signRemotePairVerdict,
  signRemoteWelcome,
  verifyRemoteDeviceHello,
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
function signer(): RemoteDeviceSigner & { privateKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(PREFIX.length).toString('base64url');
  return { privateKey, publicKey: raw, sign: message => sign(null, message, privateKey).toString('base64url') };
}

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
    return signRemoteDeviceHello(crypto, key, state, controllerId);
  }
  const registered = (id: string) => (id === CONTROLLER ? controllerKey.publicKey : undefined);

  it('admits a hello signed with the registered key, and the controller verifies the pinned host welcome', () => {
    const introduction = intro();
    const state = challengeFor(introduction);
    const seen = acceptRemoteChallenge(introduction, state.challenge, pinned);
    expect(seen.ok).toBe(true);
    const host = verifyRemoteDeviceHello(crypto, state, admit(state), registered, NOW + 1);
    expect(host).toMatchObject({ ok: true, controllerId: CONTROLLER });
    if (!host.ok) return;
    const welcome = signRemoteWelcome(crypto, hostKey, host.transcript, { principal, grant });
    const controllerTranscript = remoteHandshakeTranscript({ introduction, challenge: state.challenge }, { controllerId: CONTROLLER, controllerKey: controllerKey.publicKey });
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
    ];
    for (const variant of variants) {
      const fresh: RemoteChallengeState = { ...state, used: false };
      expect(verifyRemoteDeviceHello(crypto, fresh, signRemoteDeviceHello(crypto, controllerKey, variant, CONTROLLER), registered, NOW).ok)
        .toBe(false);
    }
    const fresh: RemoteChallengeState = { ...state, used: false };
    expect(verifyRemoteDeviceHello(crypto, fresh, signRemoteDeviceHello(crypto, controllerKey, base, CONTROLLER), registered, NOW).ok).toBe(true);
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
    const request = signRemotePairRequest(crypto, controllerKey, state, name);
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
    expect(verifyRemotePairRequest(crypto, admit, signRemotePairRequest(crypto, controllerKey, admit, 'Mac'), NOW))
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
