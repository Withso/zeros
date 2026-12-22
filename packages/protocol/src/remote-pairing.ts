/**
 * Device-key admission and pairing for `zeros.remote` (versions 2, 3 and 5).
 *
 * The controller speaks first with a bounded introduction; the host answers
 * with a challenge held only by that connection. Every later signature covers
 * one canonical transcript of both identities, both keys, both nonces, the
 * host's boot and the offered and negotiated versions, under a context string
 * that differs per message, so a signature made for one purpose never verifies
 * for another. Version 1 is the gate 1 fixture credential and is never
 * negotiated here.
 *
 * Crypto is injected (`RemoteCryptoSuite`, `RemoteDeviceSigner`) so this module
 * stays platform-neutral; the host and Electron supply Ed25519 from node:crypto.
 */
import { z } from 'zod';
import {
  canonicalRemoteJson,
  REMOTE_PROTOCOL,
  RemoteCapabilitySchema,
  RemotePrincipalSchema,
  type RemoteCapability,
  type RemotePrincipal,
} from './remote-host';

/** Gate 1's shared-secret fixture admission. Test harness only. */
export const REMOTE_FIXTURE_VERSION = 1;
/** Device-key admission and pairing. */
export const REMOTE_DEVICE_KEY_VERSION = 2;
/**
 * Version 2's admission, pairing, signature contexts and transcript, plus
 * structured `refused` events and transcript entries. A host sends a session
 * negotiated at version 2 `REMOTE_REFUSAL_FALLBACK_TEXT` as agent text in
 * place of each refusal, under the same sequence number.
 */
export const REMOTE_STRUCTURED_REFUSALS_VERSION = 3;
/**
 * Version 3, and the controller also takes a grant that names no repository.
 * Version 4 is the Relay protocol's, which offers this version beside its own.
 */
export const REMOTE_EMPTY_GRANT_VERSION = 5;
/** The device-key versions this code implements: the only ones either side may negotiate. */
export const REMOTE_DEVICE_KEY_VERSIONS: readonly number[] = Object.freeze([
  REMOTE_DEVICE_KEY_VERSION, REMOTE_STRUCTURED_REFUSALS_VERSION, REMOTE_EMPTY_GRANT_VERSION,
]);
/** What a version 2 controller is shown for a structured refusal. Fixed: it never carries host detail. */
export const REMOTE_REFUSAL_FALLBACK_TEXT = 'Edit was not granted for this turn.';
const implemented = (value: number) => REMOTE_DEVICE_KEY_VERSIONS.includes(value);
/**
 * What Read covers, told wherever capabilities are chosen or shown: a grant
 * is per repository, not per workspace or per controller.
 */
export const REMOTE_READ_SCOPE_NOTICE =
  'Read access includes all existing and future remote workspaces, tracked files, Git history, conversations and diffs in this repository, including those created by other paired devices.';
/** An introduction larger than this is not answered. Hosts enforce it from the frame header, before buffering the body. */
export const MAX_REMOTE_INTRODUCTION_BYTES = 1024;
/** How long a connection may take to send its introduction. */
export const REMOTE_INTRODUCTION_TIMEOUT_MS = 5_000;
export const REMOTE_CHALLENGE_TTL_MS = 30_000;
/** How long a pairing offer waits for the controller's confirmation and the host owner's decision. */
export const REMOTE_PAIRING_TTL_MS = 5 * 60_000;

export const REMOTE_SIGNATURE_CONTEXTS = Object.freeze({
  controllerHello: 'zeros.remote.v2/controller-hello',
  hostWelcome: 'zeros.remote.v2/host-welcome',
  controllerPairRequest: 'zeros.remote.v2/controller-pair-request',
  hostPairOffer: 'zeros.remote.v2/host-pair-offer',
  hostPairingVerdict: 'zeros.remote.v2/host-pairing-verdict',
  controllerPairConfirm: 'zeros.remote.v2/controller-pair-confirm',
  controllerPairCancel: 'zeros.remote.v2/controller-pair-cancel',
  hostAccessEnded: 'zeros.remote.v2/host-access-ended',
});
export type RemoteSignatureContext = (typeof REMOTE_SIGNATURE_CONTEXTS)[keyof typeof REMOTE_SIGNATURE_CONTEXTS];

const COMPARISON_CONTEXT = 'zeros.remote.v2/comparison-code';
const TRANSCRIPT_TAG = 'zeros.remote.transcript.v2';

// ── Crypto seam ─────────────────────────────────────────

/** SHA-256 and Ed25519 verification. Keys are raw 32-byte public keys and
 * signatures raw 64-byte Ed25519 signatures, both base64url without padding. */
export interface RemoteCryptoSuite {
  sha256(data: Uint8Array): Uint8Array;
  verify(publicKey: string, message: Uint8Array, signature: string): boolean;
}

/** A device's own key: the public half and a way to sign with the private half. */
export interface RemoteDeviceSigner {
  readonly publicKey: string;
  sign(message: Uint8Array): string;
}

// ── Schemas ─────────────────────────────────────────────

const b64url = (bytes: number) => {
  const length = Math.ceil((bytes * 4) / 3);
  return z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${length}}$`));
};
export const RemoteDeviceKeySchema = b64url(32);
const nonce = b64url(32);
const signature = b64url(64);
const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const time = z.number().int().nonnegative().safe();
const version = z.number().int().positive().safe();
const versions = z.array(version).min(1).max(8);

/** Printable text only: no control, format (bidi) or line/paragraph separator characters. */
const DISPLAY_NAME = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,64}$/u;
export const RemoteDeviceNameSchema = z.string().regex(DISPLAY_NAME).refine(value => value.trim() === value && value.length > 0);

export const RemoteIntroductionSchema = z.object({
  type: z.literal('introduce'),
  protocol: z.literal(REMOTE_PROTOCOL),
  mode: z.enum(['admit', 'pair']),
  versions,
  nonce,
}).strict();
export type RemoteIntroduction = z.infer<typeof RemoteIntroductionSchema>;

export const RemoteChallengeSchema = z.object({
  type: z.literal('challenge'),
  protocol: z.literal(REMOTE_PROTOCOL),
  version,
  hostVersions: versions,
  hostId: uuid,
  profileId: uuid,
  bootId: uuid,
  hostKey: RemoteDeviceKeySchema,
  nonce,
  expiresAt: time,
}).strict();
export type RemoteChallenge = z.infer<typeof RemoteChallengeSchema>;

export const RemoteDeviceHelloSchema = z.object({
  type: z.literal('hello'),
  controllerId: uuid,
  controllerKey: RemoteDeviceKeySchema,
  signature,
}).strict();
export type RemoteDeviceHello = z.infer<typeof RemoteDeviceHelloSchema>;

/** What the host confirms a controller may do, as signed in a welcome or an approval. */
export const RemoteGrantSummarySchema = z.object({
  grantEpoch: z.number().int().positive().safe(),
  /** Empty for a controller that may only bring repositories, which only a version that takes it is ever sent. */
  repositories: z.record(z.string().min(1).max(256), z.array(RemoteCapabilitySchema).min(1).max(7)),
  expiresAt: time.optional(),
}).strict();
export type RemoteGrantSummary = z.infer<typeof RemoteGrantSummarySchema>;

/** The grant this session acts under as it stands now, and whether it may bring repositories. Its epoch is the session's own. */
export const RemoteGrantUpdateSchema = z.object({
  type: z.literal('grant'), grant: RemoteGrantSummarySchema, prepares: z.boolean(),
}).strict();
export type RemoteGrantUpdate = z.infer<typeof RemoteGrantUpdateSchema>;

export const RemoteDeviceWelcomeSchema = z.object({
  type: z.literal('welcome'),
  principal: RemotePrincipalSchema,
  grant: RemoteGrantSummarySchema,
  signature,
}).strict();
export type RemoteDeviceWelcome = z.infer<typeof RemoteDeviceWelcomeSchema>;

export const RemotePairRequestSchema = z.object({
  type: z.literal('pair-request'),
  controllerKey: RemoteDeviceKeySchema,
  controllerName: RemoteDeviceNameSchema,
  signature,
}).strict();
export type RemotePairRequest = z.infer<typeof RemotePairRequestSchema>;

export const RemotePairOfferSchema = z.object({
  type: z.literal('pair-offer'),
  pairingId: uuid,
  expiresAt: time,
  signature,
}).strict();
export type RemotePairOffer = z.infer<typeof RemotePairOfferSchema>;

export const RemotePairingVerdictSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approved'), controllerId: uuid, grant: RemoteGrantSummarySchema }).strict(),
  z.object({ kind: z.enum(['refused', 'expired', 'cancelled']) }).strict(),
]);
export type RemotePairingVerdict = z.infer<typeof RemotePairingVerdictSchema>;

export const RemotePairVerdictFrameSchema = z.object({
  type: z.literal('pair-verdict'),
  pairingId: uuid,
  verdict: RemotePairingVerdictSchema,
  signature,
}).strict();
export type RemotePairVerdictFrame = z.infer<typeof RemotePairVerdictFrameSchema>;

/** The controller's signed confirmation that it verified this offer (and its comparison code). */
export const RemotePairConfirmSchema = z.object({ type: z.literal('pair-confirm'), pairingId: uuid, signature }).strict();
export type RemotePairConfirm = z.infer<typeof RemotePairConfirmSchema>;
/** The controller's signed cancellation of its own pending pairing. */
export const RemotePairCancelSchema = z.object({ type: z.literal('pair-cancel'), pairingId: uuid, signature }).strict();
export type RemotePairCancel = z.infer<typeof RemotePairCancelSchema>;

/** Why the host ended or refused a registered controller's access. */
export const RemoteAccessEndedReasonSchema = z.enum(['revoked', 'expired', 'grant-changed']);
export type RemoteAccessEndedReason = z.infer<typeof RemoteAccessEndedReasonSchema>;
/** Signed by the host over the connection's transcript, so an ordinary disconnect can never pass for it. */
export const RemoteAccessEndedSchema = z.object({ type: z.literal('access-ended'), reason: RemoteAccessEndedReasonSchema, signature }).strict();
export type RemoteAccessEnded = z.infer<typeof RemoteAccessEndedSchema>;

// ── Introduction and challenge (host) ───────────────────

/**
 * The host's reading of a connection's first frame. Anything other than a
 * well-formed, small introduction returns null and the host writes
 * nothing: no error frame, no version list, no identity.
 */
export function parseRemoteIntroduction(frame: unknown, frameBytes: number): RemoteIntroduction | null {
  if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0 || frameBytes > MAX_REMOTE_INTRODUCTION_BYTES) return null;
  const parsed = RemoteIntroductionSchema.safeParse(frame);
  return parsed.success ? parsed.data : null;
}

/**
 * Highest device-key version both sides offer and this code implements. A
 * version merely offered by both (a future one) is never chosen, and the
 * fixture version is never a candidate.
 */
export function negotiateDeviceKeyVersion(offered: readonly number[], hostVersions: readonly number[]): number | null {
  const host = new Set(hostVersions.filter(implemented));
  const common = offered.filter(value => implemented(value) && host.has(value));
  return common.length ? Math.max(...common) : null;
}

export interface RemoteHostHandshakeIdentity {
  hostId: string;
  profileId: string;
  bootId: string;
  hostKey: string;
  versions: readonly number[];
}

/**
 * One connection's challenge. It lives only in that connection's state, is
 * consumed by the first answer whatever its outcome, and expires.
 */
export interface RemoteChallengeState {
  readonly introduction: RemoteIntroduction;
  readonly challenge: RemoteChallenge;
  used: boolean;
}

export function issueRemoteChallenge(
  introduction: RemoteIntroduction,
  host: RemoteHostHandshakeIdentity,
  hostNonce: string,
  now: number,
): RemoteChallengeState | null {
  const negotiated = negotiateDeviceKeyVersion(introduction.versions, host.versions);
  if (negotiated === null) return null;
  const challenge = RemoteChallengeSchema.parse({
    type: 'challenge', protocol: REMOTE_PROTOCOL, version: negotiated,
    hostVersions: host.versions.filter(implemented),
    hostId: host.hostId, profileId: host.profileId, bootId: host.bootId, hostKey: host.hostKey,
    nonce: hostNonce, expiresAt: now + REMOTE_CHALLENGE_TTL_MS,
  });
  return { introduction, challenge, used: false };
}

/** Marks the challenge used and reports whether it was still answerable. */
function consumeChallenge(state: RemoteChallengeState, now: number): 'ok' | 'challenge-used' | 'challenge-expired' {
  if (state.used) return 'challenge-used';
  state.used = true;
  return now < state.challenge.expiresAt ? 'ok' : 'challenge-expired';
}

// ── Transcript and signatures ───────────────────────────

/**
 * The exact bytes both sides agree on. A fixed-order JSON array, so no field
 * can be moved, dropped or reinterpreted. `controllerId` is null while pairing,
 * before the host has issued one. The challenge's expiry is bound in, though
 * only the host enforces it.
 */
export function remoteHandshakeTranscript(
  handshake: { introduction: RemoteIntroduction; challenge: RemoteChallenge },
  controller: { controllerId: string | null; controllerKey: string },
): string {
  const { introduction: intro, challenge } = handshake;
  return JSON.stringify([
    TRANSCRIPT_TAG, intro.mode, challenge.version, intro.versions, challenge.hostVersions,
    challenge.hostId, challenge.profileId, challenge.bootId, challenge.hostKey, challenge.nonce, challenge.expiresAt,
    intro.nonce, controller.controllerId, controller.controllerKey,
  ]);
}

const utf8 = (text: string) => new TextEncoder().encode(text);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** `context ‖ 0x00 ‖ SHA-256(transcript) ‖ canonical(payload)`. Contexts contain no NUL. */
export function remoteSignedMessage(
  crypto: RemoteCryptoSuite,
  context: RemoteSignatureContext,
  transcript: string,
  payload: unknown,
): Uint8Array {
  return concat(utf8(context), new Uint8Array([0]), crypto.sha256(utf8(transcript)), utf8(canonicalRemoteJson(payload)));
}

function verifySigned(
  crypto: RemoteCryptoSuite, key: string, context: RemoteSignatureContext, transcript: string, payload: unknown, sig: string,
): boolean {
  try {
    return crypto.verify(key, remoteSignedMessage(crypto, context, transcript, payload), sig);
  } catch {
    return false;
  }
}

const sign = (crypto: RemoteCryptoSuite, signer: RemoteDeviceSigner, context: RemoteSignatureContext, transcript: string, payload: unknown) =>
  signer.sign(remoteSignedMessage(crypto, context, transcript, payload));

// ── Admission ───────────────────────────────────────────

export type RemoteHelloRefusal =
  | 'invalid' | 'wrong-mode' | 'challenge-used' | 'challenge-expired' | 'unknown-controller' | 'key-mismatch' | 'bad-signature';

/** Unchecked: only {@link signRemoteAdmission} calls it, after the challenge was validated against the pin. */
function signDeviceHello(
  crypto: RemoteCryptoSuite,
  signer: RemoteDeviceSigner,
  handshake: { introduction: RemoteIntroduction; challenge: RemoteChallenge },
  controllerId: string,
): RemoteDeviceHello {
  const transcript = remoteHandshakeTranscript(handshake, { controllerId, controllerKey: signer.publicKey });
  return {
    type: 'hello', controllerId, controllerKey: signer.publicKey,
    signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.controllerHello, transcript, null),
  };
}

/**
 * Host-side admission. The challenge is consumed by this call whatever its
 * outcome. The key must be the one the host registered for this controller;
 * the frame's key is never trusted on its own.
 */
export function verifyRemoteDeviceHello(
  crypto: RemoteCryptoSuite,
  state: RemoteChallengeState,
  frame: unknown,
  registeredKey: (controllerId: string) => string | undefined,
  now: number,
): { ok: true; controllerId: string; controllerKey: string; transcript: string } | { ok: false; reason: RemoteHelloRefusal } {
  const consumed = consumeChallenge(state, now);
  if (consumed !== 'ok') return { ok: false, reason: consumed };
  if (state.introduction.mode !== 'admit') return { ok: false, reason: 'wrong-mode' };
  const parsed = RemoteDeviceHelloSchema.safeParse(frame);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const hello = parsed.data;
  const registered = registeredKey(hello.controllerId);
  if (registered === undefined) return { ok: false, reason: 'unknown-controller' };
  if (registered !== hello.controllerKey) return { ok: false, reason: 'key-mismatch' };
  const transcript = remoteHandshakeTranscript(state, { controllerId: hello.controllerId, controllerKey: hello.controllerKey });
  if (!verifySigned(crypto, registered, REMOTE_SIGNATURE_CONTEXTS.controllerHello, transcript, null, hello.signature))
    return { ok: false, reason: 'bad-signature' };
  return { ok: true, controllerId: hello.controllerId, controllerKey: registered, transcript };
}

export function signRemoteWelcome(
  crypto: RemoteCryptoSuite,
  signer: RemoteDeviceSigner,
  transcript: string,
  body: { principal: RemotePrincipal; grant: RemoteGrantSummary },
): RemoteDeviceWelcome {
  const principal = RemotePrincipalSchema.parse(body.principal);
  const grant = RemoteGrantSummarySchema.parse(body.grant);
  return {
    type: 'welcome', principal, grant,
    signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.hostWelcome, transcript, { principal, grant }),
  };
}

/** What a controller has pinned for a paired host. */
export interface RemotePinnedHost {
  hostId: string;
  profileId: string;
  hostKey: string;
}

export type RemoteChallengeRefusal =
  | 'invalid' | 'version-not-offered' | 'not-paired' | 'wrong-host' | 'wrong-profile' | 'device-key-changed';

/**
 * Controller-side reading of the challenge. Admission needs a pinned host:
 * only initial pairing may proceed without one. Against a pin, a different
 * host or profile id is refused and a different key reports
 * `device-key-changed`, which blocks execution until the host is paired again.
 */
export function acceptRemoteChallenge(
  introduction: RemoteIntroduction,
  frame: unknown,
  pinned: RemotePinnedHost | null,
): { ok: true; challenge: RemoteChallenge } | { ok: false; reason: RemoteChallengeRefusal } {
  const parsed = RemoteChallengeSchema.safeParse(frame);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const challenge = parsed.data;
  if (!implemented(challenge.version) || !introduction.versions.includes(challenge.version) ||
    !challenge.hostVersions.includes(challenge.version))
    return { ok: false, reason: 'version-not-offered' };
  if (!pinned && introduction.mode !== 'pair') return { ok: false, reason: 'not-paired' };
  if (pinned) {
    if (challenge.hostId !== pinned.hostId) return { ok: false, reason: 'wrong-host' };
    if (challenge.profileId !== pinned.profileId) return { ok: false, reason: 'wrong-profile' };
    if (challenge.hostKey !== pinned.hostKey) return { ok: false, reason: 'device-key-changed' };
  }
  return { ok: true, challenge };
}

/**
 * The controller's only way to sign an admission: the challenge is validated
 * against the pinned host first, and nothing is signed unless it passes.
 */
export function signRemoteAdmission(
  crypto: RemoteCryptoSuite,
  signer: RemoteDeviceSigner,
  introduction: RemoteIntroduction,
  challengeFrame: unknown,
  pinned: RemotePinnedHost | null,
  controllerId: string,
): { ok: true; challenge: RemoteChallenge; hello: RemoteDeviceHello; transcript: string } | { ok: false; reason: RemoteChallengeRefusal | 'wrong-mode' } {
  if (introduction.mode !== 'admit') return { ok: false, reason: 'wrong-mode' };
  if (!pinned) return { ok: false, reason: 'not-paired' };
  const accepted = acceptRemoteChallenge(introduction, challengeFrame, pinned);
  if (!accepted.ok) return accepted;
  const handshake = { introduction, challenge: accepted.challenge };
  const hello = signDeviceHello(crypto, signer, handshake, controllerId);
  return { ok: true, challenge: accepted.challenge, hello, transcript: remoteHandshakeTranscript(handshake, { controllerId, controllerKey: signer.publicKey }) };
}

/** Controller-side check of the welcome: the pinned host's key signed this
 * transcript, for this controller on this host and profile. */
export function verifyRemoteWelcome(
  crypto: RemoteCryptoSuite,
  pinned: RemotePinnedHost,
  transcript: string,
  controllerId: string,
  frame: unknown,
): { ok: true; principal: RemotePrincipal; grant: RemoteGrantSummary } | { ok: false; reason: 'invalid' | 'wrong-principal' | 'bad-signature' } {
  const parsed = RemoteDeviceWelcomeSchema.safeParse(frame);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const { principal, grant } = parsed.data;
  if (principal.hostId !== pinned.hostId || principal.profileId !== pinned.profileId || principal.controllerId !== controllerId ||
    principal.grantEpoch !== grant.grantEpoch)
    return { ok: false, reason: 'wrong-principal' };
  if (!verifySigned(crypto, pinned.hostKey, REMOTE_SIGNATURE_CONTEXTS.hostWelcome, transcript, { principal, grant }, parsed.data.signature))
    return { ok: false, reason: 'bad-signature' };
  return { ok: true, principal, grant };
}

// ── Pairing ─────────────────────────────────────────────

/**
 * The controller's pairing request, signed with the key it asks to register:
 * proof that it holds the private half. The challenge is validated first
 * (against the pin, when re-pairing a known host), and nothing is signed
 * unless it passes.
 */
export function signRemotePairRequest(
  crypto: RemoteCryptoSuite,
  signer: RemoteDeviceSigner,
  introduction: RemoteIntroduction,
  challengeFrame: unknown,
  pinned: RemotePinnedHost | null,
  controllerName: string,
): { ok: true; challenge: RemoteChallenge; request: RemotePairRequest; transcript: string } | { ok: false; reason: RemoteChallengeRefusal | 'wrong-mode' | 'invalid-name' } {
  if (introduction.mode !== 'pair') return { ok: false, reason: 'wrong-mode' };
  if (!RemoteDeviceNameSchema.safeParse(controllerName).success) return { ok: false, reason: 'invalid-name' };
  const accepted = acceptRemoteChallenge(introduction, challengeFrame, pinned);
  if (!accepted.ok) return accepted;
  const transcript = remoteHandshakeTranscript({ introduction, challenge: accepted.challenge }, { controllerId: null, controllerKey: signer.publicKey });
  const request: RemotePairRequest = {
    type: 'pair-request', controllerKey: signer.publicKey, controllerName,
    signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.controllerPairRequest, transcript, { controllerName }),
  };
  return { ok: true, challenge: accepted.challenge, request, transcript };
}

export function verifyRemotePairRequest(
  crypto: RemoteCryptoSuite,
  state: RemoteChallengeState,
  frame: unknown,
  now: number,
): { ok: true; controllerKey: string; controllerName: string; transcript: string } |
  { ok: false; reason: 'invalid' | 'wrong-mode' | 'challenge-used' | 'challenge-expired' | 'bad-signature' } {
  const consumed = consumeChallenge(state, now);
  if (consumed !== 'ok') return { ok: false, reason: consumed };
  if (state.introduction.mode !== 'pair') return { ok: false, reason: 'wrong-mode' };
  const parsed = RemotePairRequestSchema.safeParse(frame);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const { controllerKey, controllerName } = parsed.data;
  const transcript = remoteHandshakeTranscript(state, { controllerId: null, controllerKey });
  if (!verifySigned(crypto, controllerKey, REMOTE_SIGNATURE_CONTEXTS.controllerPairRequest, transcript, { controllerName }, parsed.data.signature))
    return { ok: false, reason: 'bad-signature' };
  return { ok: true, controllerKey, controllerName, transcript };
}

/** The host's offer, signed with its device key: proof that it holds the key
 * the challenge named. */
export function signRemotePairOffer(
  crypto: RemoteCryptoSuite,
  signer: RemoteDeviceSigner,
  transcript: string,
  offer: { pairingId: string; expiresAt: number },
): RemotePairOffer {
  const body = { pairingId: offer.pairingId, expiresAt: offer.expiresAt };
  return { type: 'pair-offer', ...body, signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.hostPairOffer, transcript, body) };
}

export function verifyRemotePairOffer(
  crypto: RemoteCryptoSuite,
  hostKey: string,
  transcript: string,
  frame: unknown,
): { ok: true; pairingId: string; expiresAt: number } | { ok: false; reason: 'invalid' | 'bad-signature' } {
  const parsed = RemotePairOfferSchema.safeParse(frame);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const body = { pairingId: parsed.data.pairingId, expiresAt: parsed.data.expiresAt };
  if (!verifySigned(crypto, hostKey, REMOTE_SIGNATURE_CONTEXTS.hostPairOffer, transcript, body, parsed.data.signature))
    return { ok: false, reason: 'bad-signature' };
  return { ok: true, ...body };
}

export function signRemotePairVerdict(
  crypto: RemoteCryptoSuite,
  signer: RemoteDeviceSigner,
  transcript: string,
  pairingId: string,
  verdict: RemotePairingVerdict,
): RemotePairVerdictFrame {
  const checked = RemotePairingVerdictSchema.parse(verdict);
  return {
    type: 'pair-verdict', pairingId, verdict: checked,
    signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.hostPairingVerdict, transcript, { pairingId, verdict: checked }),
  };
}

/** Controller-side: a verdict counts only when the offering host's key signed
 * it for this pairing and transcript. */
export function verifyRemotePairVerdict(
  crypto: RemoteCryptoSuite,
  hostKey: string,
  transcript: string,
  pairingId: string,
  frame: unknown,
): { ok: true; verdict: RemotePairingVerdict } | { ok: false; reason: 'invalid' | 'wrong-pairing' | 'bad-signature' } {
  const parsed = RemotePairVerdictFrameSchema.safeParse(frame);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  if (parsed.data.pairingId !== pairingId) return { ok: false, reason: 'wrong-pairing' };
  const { verdict } = parsed.data;
  if (!verifySigned(crypto, hostKey, REMOTE_SIGNATURE_CONTEXTS.hostPairingVerdict, transcript, { pairingId, verdict }, parsed.data.signature))
    return { ok: false, reason: 'bad-signature' };
  return { ok: true, verdict };
}

/** The controller's confirmation of a verified offer, signed with its device key. */
export function signRemotePairConfirm(crypto: RemoteCryptoSuite, signer: RemoteDeviceSigner, transcript: string, pairingId: string): RemotePairConfirm {
  return { type: 'pair-confirm', pairingId, signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.controllerPairConfirm, transcript, { pairingId }) };
}

export function signRemotePairCancel(crypto: RemoteCryptoSuite, signer: RemoteDeviceSigner, transcript: string, pairingId: string): RemotePairCancel {
  return { type: 'pair-cancel', pairingId, signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.controllerPairCancel, transcript, { pairingId }) };
}

/** Host-side: a confirmation or cancellation counts only for this pairing, signed by the key that asked to pair. */
export function verifyRemotePairDecision(
  crypto: RemoteCryptoSuite,
  controllerKey: string,
  transcript: string,
  pairingId: string,
  frame: unknown,
): { ok: true; kind: 'confirm' | 'cancel' } | { ok: false; reason: 'invalid' | 'wrong-pairing' | 'bad-signature' } {
  const confirm = RemotePairConfirmSchema.safeParse(frame);
  const cancel = confirm.success ? null : RemotePairCancelSchema.safeParse(frame);
  const parsed = confirm.success ? confirm.data : cancel?.success ? cancel.data : null;
  if (!parsed) return { ok: false, reason: 'invalid' };
  if (parsed.pairingId !== pairingId) return { ok: false, reason: 'wrong-pairing' };
  const kind = parsed.type === 'pair-confirm' ? 'confirm' : 'cancel';
  const context = kind === 'confirm' ? REMOTE_SIGNATURE_CONTEXTS.controllerPairConfirm : REMOTE_SIGNATURE_CONTEXTS.controllerPairCancel;
  if (!verifySigned(crypto, controllerKey, context, transcript, { pairingId }, parsed.signature)) return { ok: false, reason: 'bad-signature' };
  return { ok: true, kind };
}

export function signRemoteAccessEnded(
  crypto: RemoteCryptoSuite, signer: RemoteDeviceSigner, transcript: string, reason: RemoteAccessEndedReason,
): RemoteAccessEnded {
  const checked = RemoteAccessEndedReasonSchema.parse(reason);
  return { type: 'access-ended', reason: checked, signature: sign(crypto, signer, REMOTE_SIGNATURE_CONTEXTS.hostAccessEnded, transcript, { reason: checked }) };
}

/** Controller-side: access ended only when the pinned host signed it for this connection's transcript. */
export function verifyRemoteAccessEnded(
  crypto: RemoteCryptoSuite, hostKey: string, transcript: string, frame: unknown,
): { ok: true; reason: RemoteAccessEndedReason } | { ok: false; reason: 'invalid' | 'bad-signature' } {
  const parsed = RemoteAccessEndedSchema.safeParse(frame);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  if (!verifySigned(crypto, hostKey, REMOTE_SIGNATURE_CONTEXTS.hostAccessEnded, transcript, { reason: parsed.data.reason }, parsed.data.signature))
    return { ok: false, reason: 'bad-signature' };
  return { ok: true, reason: parsed.data.reason };
}

// ── Comparison code ─────────────────────────────────────

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * Six Crockford base32 characters (30 bits) that both screens show and the
 * owner compares. Derived from the transcript and pairing id; never sent. A
 * human verification aid: the independently verified SSH host key remains what
 * keeps an active intermediary out.
 */
export function remoteComparisonCode(crypto: RemoteCryptoSuite, transcript: string, pairingId: string): string {
  const digest = crypto.sha256(concat(utf8(COMPARISON_CONTEXT), new Uint8Array([0]), crypto.sha256(utf8(transcript)), utf8(pairingId)));
  let bits = 0, value = 0, out = '';
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 6) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
    if (out.length === 6) break;
  }
  return out;
}

export type { RemoteCapability };
