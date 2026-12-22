import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import {
  REMOTE_EMPTY_GRANT_VERSION,
  issueRemoteChallenge,
  parseRemoteIntroduction,
  remoteComparisonCode,
  signRemotePairOffer,
  signRemoteAccessEnded,
  signRemotePairVerdict,
  signRemoteWelcome,
  verifyRemoteDeviceHello,
  verifyRemotePairDecision,
  verifyRemotePairRequest,
  type RemoteAccessEnded,
  type RemoteAccessEndedReason,
  type RemoteChallenge,
  type RemoteChallengeState,
  type RemoteCryptoSuite,
  type RemoteDeviceSigner,
  type RemoteDeviceWelcome,
  type RemoteGrantSummary,
  type RemoteHelloRefusal,
  type RemoteHostHandshakeIdentity,
  type RemotePairingVerdict,
  type RemotePairOffer,
  type RemotePairVerdictFrame,
} from "@zeros/protocol/remote-pairing";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function rawPublicKey(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  if (der.length !== ED25519_SPKI_PREFIX.length + 32 || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX))
    throw new Error("Not an Ed25519 public key.");
  return der.subarray(ED25519_SPKI_PREFIX.length).toString("base64url");
}

function publicKeyObject(raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== raw) throw new Error("Not a raw Ed25519 public key.");
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" });
}

/** Ed25519 and SHA-256 from node:crypto. Malformed keys or signatures verify as false. */
export const nodeRemoteCrypto: RemoteCryptoSuite = {
  sha256: data => new Uint8Array(createHash("sha256").update(data).digest()),
  verify(publicKey, message, signature) {
    try {
      const sig = Buffer.from(signature, "base64url");
      if (sig.length !== 64 || sig.toString("base64url") !== signature) return false;
      return verify(null, message, publicKeyObject(publicKey), sig);
    } catch {
      return false;
    }
  },
};

/** A signer over a private key object. Where the private key lives (Keychain
 * on a real host, a fixture file in tests) is the caller's decision. */
export function deviceSigner(privateKey: KeyObject): RemoteDeviceSigner {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") throw new Error("Not an Ed25519 private key.");
  const publicKey = rawPublicKey(createPublicKey(privateKey));
  return { publicKey, sign: message => sign(null, message, privateKey).toString("base64url") };
}

export function generateDeviceKey(): { privateKey: KeyObject; signer: RemoteDeviceSigner } {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, signer: deviceSigner(privateKey) };
}

export const newRemoteNonce = () => randomBytes(32).toString("base64url");

export interface HostHandshakeDeps {
  identity: RemoteHostHandshakeIdentity;
  signer: RemoteDeviceSigner;
  /** The key the host registered for a controller, if any. */
  registeredKey: (controllerId: string) => string | undefined;
  now: () => number;
  nonce?: () => string;
  crypto?: RemoteCryptoSuite;
}

/**
 * A verified hello: the controller proved it holds the key the host has on
 * record for it. Whether that record still grants access is the caller's
 * decision: it either signs a welcome or a challenge-bound access-ended.
 */
export type HostAdmission =
  | {
    ok: true;
    controllerId: string;
    controllerKey: string;
    transcript: string;
    /** The device-key version the signed challenge negotiated. */
    version: number;
    welcome: (body: { principal: RemotePrincipal; grant: RemoteGrantSummary }) => RemoteDeviceWelcome;
    accessEnded: (reason: RemoteAccessEndedReason) => RemoteAccessEnded;
  }
  | { ok: false; reason: RemoteHelloRefusal | "no-challenge" };

export type HostPairing =
  | {
    ok: true;
    controllerKey: string;
    controllerName: string;
    takesEmptyGrant: boolean;
    offer: (pairingId: string, expiresAt: number) => RemotePairOffer;
    comparisonCode: (pairingId: string) => string;
    verdict: (pairingId: string, verdict: RemotePairingVerdict) => RemotePairVerdictFrame;
    /** The controller's signed confirmation or cancellation of this pairing. */
    decision: (pairingId: string, frame: unknown) => ReturnType<typeof verifyRemotePairDecision>;
  }
  | { ok: false; reason: "invalid" | "wrong-mode" | "challenge-used" | "challenge-expired" | "bad-signature" | "no-challenge" };

/**
 * One connection's side of the handshake on the host. It answers at most one
 * introduction, and the challenge it issues is consumed by the first answer.
 * A new connection gets a new instance, so a challenge never crosses
 * connections.
 */
export class HostHandshake {
  private state: RemoteChallengeState | null = null;
  private introduced = false;
  private readonly crypto: RemoteCryptoSuite;
  private readonly nonce: () => string;

  constructor(private readonly deps: HostHandshakeDeps) {
    this.crypto = deps.crypto ?? nodeRemoteCrypto;
    this.nonce = deps.nonce ?? newRemoteNonce;
  }

  /**
   * The challenge to send, or null to send nothing and close. A host whose
   * signer does not hold the key it advertises issues no challenge at all, so
   * it never signs a welcome or offer the controller's pin would reject.
   */
  introduce(frame: unknown, frameBytes: number): RemoteChallenge | null {
    if (this.introduced) return null;
    this.introduced = true;
    if (this.deps.signer.publicKey !== this.deps.identity.hostKey) return null;
    const introduction = parseRemoteIntroduction(frame, frameBytes);
    if (!introduction) return null;
    this.state = issueRemoteChallenge(introduction, this.deps.identity, this.nonce(), this.deps.now());
    return this.state?.challenge ?? null;
  }

  hello(frame: unknown): HostAdmission {
    const state = this.state;
    if (!state) return { ok: false, reason: "no-challenge" };
    const checked = verifyRemoteDeviceHello(this.crypto, state, frame, this.deps.registeredKey, this.deps.now());
    if (!checked.ok) return checked;
    const { transcript } = checked;
    return {
      ok: true,
      transcript,
      controllerId: checked.controllerId,
      controllerKey: checked.controllerKey,
      version: state.challenge.version,
      welcome: body => signRemoteWelcome(this.crypto, this.deps.signer, transcript, body),
      accessEnded: reason => signRemoteAccessEnded(this.crypto, this.deps.signer, transcript, reason),
    };
  }

  pairRequest(frame: unknown): HostPairing {
    const state = this.state;
    if (!state) return { ok: false, reason: "no-challenge" };
    const checked = verifyRemotePairRequest(this.crypto, state, frame, this.deps.now());
    if (!checked.ok) return checked;
    const { transcript } = checked;
    return {
      ok: true,
      controllerKey: checked.controllerKey,
      controllerName: checked.controllerName,
      takesEmptyGrant: state.challenge.version >= REMOTE_EMPTY_GRANT_VERSION,
      offer: (pairingId, expiresAt) => signRemotePairOffer(this.crypto, this.deps.signer, transcript, { pairingId, expiresAt }),
      comparisonCode: pairingId => remoteComparisonCode(this.crypto, transcript, pairingId),
      verdict: (pairingId, verdict) => signRemotePairVerdict(this.crypto, this.deps.signer, transcript, pairingId, verdict),
      decision: (pairingId, frame) => verifyRemotePairDecision(this.crypto, checked.controllerKey, transcript, pairingId, frame),
    };
  }
}
