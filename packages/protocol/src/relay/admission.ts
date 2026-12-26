import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { equalBytes } from "@noble/curves/utils.js";
import { z } from "zod";
import {
  concatBytes,
  fromBase64,
  sha256Hash,
  toBase64,
  utf8Encode,
} from "../crypto/primitives";
import type { RelaySession } from "../crypto/noise/relay-noise";
import { REMOTE_PROTOCOL } from "../remote-host";
import {
  MAX_REMOTE_INTRODUCTION_BYTES,
  REMOTE_CHALLENGE_TTL_MS,
  REMOTE_EMPTY_GRANT_VERSION,
  RemoteDeviceNameSchema,
  RemoteChallengeSchema,
  type RemoteDeviceSigner,
  type RemotePinnedHost,
} from "../remote-pairing";
import {
  acceptsEmptyGrant,
  committedCode,
  deviceKey,
  domain,
  encoded,
  randomToken,
  signedBytes,
  uuid,
  validSignature,
  type Room,
} from "./credentials";

const header = {
  type: z.literal("introduce"),
  protocol: z.literal(REMOTE_PROTOCOL),
  versions: z.tuple([z.literal(4)]),
  nonce: encoded(32),
  controllerKey: deviceKey,
};
const introduction = z.discriminatedUnion("mode", [
  z.strictObject({ ...header, mode: z.literal("admit"), proof: encoded(64) }),
  z.strictObject({
    ...header,
    mode: z.literal("pair"),
    versions: z.union([
      header.versions,
      z.tuple([z.literal(4), z.literal(REMOTE_EMPTY_GRANT_VERSION)]),
    ]),
    invitationId: encoded(16),
    proof: encoded(32),
    commitment: encoded(32).optional(),
  }),
]);
type Introduction = z.infer<typeof introduction>;
const challengeSchema = RemoteChallengeSchema.extend({
  version: z.literal(4),
  hostVersions: z.tuple([z.literal(4)]),
  hostKey: deviceKey,
  nonce: encoded(32),
});
type Challenge = z.infer<typeof challengeSchema>;
const response = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("hello"),
    controllerId: uuid,
    controllerKey: deviceKey,
    signature: encoded(64),
  }),
  z.strictObject({
    type: z.literal("pair-request"),
    controllerKey: deviceKey,
    controllerName: RemoteDeviceNameSchema,
    signature: encoded(64),
    invitationId: encoded(16),
    invitationProof: encoded(32),
  }),
]);

export interface RelayHost extends RemotePinnedHost {
  bootId: string;
}
export type Access = {
  device(key: string): string | undefined;
  invitation(id: string, key: string, now: number): string | undefined;
};
type Identity =
  | { mode: "admit"; controllerId: string }
  | {
      mode: "pair";
      invitationId: string;
      secret: string;
      controllerName: string;
      /** This side's half of the code: 32 random bytes, new for each connection. */
      number?: string;
    };
export type VerifiedRequest = { controllerKey: string; transcript: string } & (
  | { mode: "admit"; controllerId: string }
  | {
      mode: "pair";
      invitationId: string;
      controllerName: string;
      /** The device takes a grant that names no repository. */
      emptyGrant: boolean;
      /** The device committed to its half of the code before it saw the host's. */
      commitment?: string;
    }
);
function mac(
  secret: string,
  context: "invitation-access" | "invitation-proof",
  binding: Uint8Array,
  controllerKey: string,
) {
  return hmac(
    sha256,
    fromBase64(encoded(32).parse(secret)),
    concatBytes(domain(context), binding, fromBase64(controllerKey)),
  );
}
/** What the controller sends of its number until it has the host's. */
export const codeCommitment = (number: string) =>
  toBase64(
    sha256Hash(
      concatBytes(
        domain("code-commitment"),
        fromBase64(encoded(32).parse(number)),
      ),
    ),
  );
function deviceAccess(channel: RelaySession) {
  return concatBytes(domain("device-access"), channel.binding);
}
export function introduce(
  channel: RelaySession,
  signer: RemoteDeviceSigner,
  identity: Identity,
): Introduction {
  if (!channel.active) throw new Error("closed");
  const common = {
    type: "introduce",
    protocol: REMOTE_PROTOCOL,
    versions: [4],
    nonce: randomToken(32),
    controllerKey: signer.publicKey,
  };
  const number =
    identity.mode === "pair" && committedCode(identity.invitationId)
      ? encoded(32).parse(identity.number)
      : undefined;
  return introduction.parse(
    identity.mode === "pair"
      ? {
          ...common,
          mode: identity.mode,
          versions: acceptsEmptyGrant(identity.invitationId)
            ? [4, REMOTE_EMPTY_GRANT_VERSION]
            : common.versions,
          invitationId: identity.invitationId,
          proof: toBase64(
            mac(
              identity.secret,
              "invitation-access",
              channel.binding,
              signer.publicKey,
            ),
          ),
          ...(number && { commitment: codeCommitment(number) }),
        }
      : {
          ...common,
          mode: identity.mode,
          proof: signer.sign(deviceAccess(channel)),
        },
  );
}

// The first fourteen fields have the same order as remoteHandshakeTranscript.
// The channel hash comes only from the local Noise split, never a peer field.
function transcriptOf(
  channel: RelaySession,
  room: Room,
  generation: number,
  i: Introduction,
  c: Challenge,
  controllerId: string | null,
) {
  const commitment = i.mode === "pair" ? i.commitment : undefined;
  return JSON.stringify([
    commitment ? COMMITTED_TRANSCRIPT : TRANSCRIPT,
    i.mode,
    c.version,
    i.versions,
    c.hostVersions,
    c.hostId,
    c.profileId,
    c.bootId,
    c.hostKey,
    c.nonce,
    c.expiresAt,
    i.nonce,
    controllerId,
    i.controllerKey,
    "relay",
    toBase64(channel.binding),
    room.roomId,
    room.environment,
    generation,
    ...(commitment ? [commitment] : []),
  ]);
}
const TRANSCRIPT = "zeros.remote.transcript.v4";
/** The same nineteen fields, then the controller's commitment. */
const COMMITTED_TRANSCRIPT = "zeros.remote.transcript.v5";

/** Recheck the local transcript against the current pin at delivery. A
 * device key alone does not distinguish profiles or stale pairings. */
export function transcriptIdentity(transcript: string, pin: RemotePinnedHost) {
  const fields = JSON.parse(transcript);
  if (
    !Array.isArray(fields) ||
    !(fields[0] === COMMITTED_TRANSCRIPT
      ? fields.length === 20
      : fields[0] === TRANSCRIPT && fields.length === 19) ||
    fields[5] !== pin.hostId ||
    fields[6] !== pin.profileId ||
    fields[8] !== pin.hostKey
  )
    throw new Error("identity-changed");
  return {
    mode: fields[1] as string,
    bootId: uuid.parse(fields[7]),
    controllerId: fields[12] as string | null,
    roomId: fields[16] as string,
  };
}
export function commitmentOf(transcript: string): string | undefined {
  return JSON.parse(transcript)[19];
}

export function answerChallenge(
  channel: RelaySession,
  room: Room,
  generation: number,
  pin: RemotePinnedHost,
  signer: RemoteDeviceSigner,
  identity: Identity,
  intro: Introduction,
  frame: unknown,
) {
  if (!channel.active) throw new Error("closed");
  const i = introduction.parse(intro);
  const c = challengeSchema.parse(frame);
  if (
    i.controllerKey !== signer.publicKey ||
    i.mode !== identity.mode ||
    c.hostKey !== pin.hostKey ||
    c.hostId !== pin.hostId ||
    c.profileId !== pin.profileId
  )
    throw new Error("identity-changed");
  const transcript = transcriptOf(
    channel,
    room,
    generation,
    i,
    c,
    identity.mode === "admit" ? uuid.parse(identity.controllerId) : null,
  );
  if (identity.mode === "admit") {
    return {
      transcript,
      frame: {
        type: "hello" as const,
        controllerKey: signer.publicKey,
        controllerId: identity.controllerId,
        signature: signer.sign(
          signedBytes("controller-hello", null, transcript),
        ),
      },
    };
  }
  if (i.mode !== "pair" || i.invitationId !== identity.invitationId)
    throw new Error("identity-changed");
  const body = {
    controllerName: RemoteDeviceNameSchema.parse(identity.controllerName),
    invitationId: i.invitationId,
    invitationProof: toBase64(
      mac(
        identity.secret,
        "invitation-proof",
        sha256Hash(utf8Encode(transcript)),
        i.controllerKey,
      ),
    ),
  };
  return {
    transcript,
    frame: {
      type: "pair-request" as const,
      controllerKey: i.controllerKey,
      ...body,
      signature: signer.sign(
        signedBytes("controller-pair-request", body, transcript),
      ),
    },
  };
}

export class RelayChallenge {
  #started = false;
  #pending?: { intro: Introduction; challenge: Challenge; access: Access };
  constructor(
    private channel: RelaySession,
    private room: Room,
    private generation: number,
    private host: RelayHost,
  ) {}
  /** The stream already enforces the wire length before JSON decoding. No
   * error reply or challenge is allowed before the access proof checks out. */
  receive(frame: unknown, access: Access, now: number): Challenge | null {
    if (this.#started || !this.channel.active) {
      this.#pending = undefined;
      return null;
    }
    this.#started = true;
    const parsed = introduction.safeParse(frame);
    if (
      !parsed.success ||
      utf8Encode(JSON.stringify(parsed.data)).length >
        MAX_REMOTE_INTRODUCTION_BYTES
    )
      return null;
    const i = parsed.data;
    if (i.mode === "pair") {
      if (committedCode(i.invitationId) === "required" && !i.commitment)
        return null;
      const secret = access.invitation(i.invitationId, i.controllerKey, now);
      if (
        !secret ||
        !equalBytes(
          fromBase64(i.proof),
          mac(
            secret,
            "invitation-access",
            this.channel.binding,
            i.controllerKey,
          ),
        )
      )
        return null;
    } else if (
      !access.device(i.controllerKey) ||
      !validSignature(i.controllerKey, deviceAccess(this.channel), i.proof)
    )
      return null;
    const { hostId, hostKey, profileId, bootId } = this.host;
    const challenge = challengeSchema.parse({
      type: "challenge",
      protocol: REMOTE_PROTOCOL,
      version: 4,
      hostVersions: [4],
      hostId,
      profileId,
      hostKey,
      bootId,
      nonce: randomToken(32),
      expiresAt: now + REMOTE_CHALLENGE_TTL_MS,
    });
    this.#pending = { intro: i, challenge, access };
    return challengeSchema.parse(challenge);
  }

  verify(frame: unknown, now: number): VerifiedRequest {
    const pending = this.#pending;
    this.#pending = undefined;
    if (
      !pending ||
      !this.channel.active ||
      !(now < pending.challenge.expiresAt)
    )
      throw new Error("challenge-unavailable");
    const { intro: i, challenge, access } = pending;
    const r = response.parse(frame);
    const key = i.controllerKey;
    if (r.controllerKey !== key) throw new Error("identity-changed");
    if (r.type === "hello") {
      if (i.mode !== "admit" || access.device(key) !== r.controllerId)
        throw new Error("unknown-controller");
      const transcript = transcriptOf(
        this.channel,
        this.room,
        this.generation,
        i,
        challenge,
        r.controllerId,
      );
      if (
        !validSignature(
          key,
          signedBytes("controller-hello", null, transcript),
          r.signature,
        )
      )
        throw new Error("bad-signature");
      return {
        mode: "admit",
        controllerId: r.controllerId,
        controllerKey: key,
        transcript,
      };
    }
    if (i.mode !== "pair" || i.invitationId !== r.invitationId)
      throw new Error("wrong-invitation");
    const secret = access.invitation(r.invitationId, key, now);
    const transcript = transcriptOf(
      this.channel,
      this.room,
      this.generation,
      i,
      challenge,
      null,
    );
    const { controllerName, invitationId, invitationProof } = r;
    const body = { controllerName, invitationId, invitationProof };
    if (
      !validSignature(
        key,
        signedBytes("controller-pair-request", body, transcript),
        r.signature,
      )
    )
      throw new Error("bad-signature");
    if (
      !secret ||
      !equalBytes(
        fromBase64(invitationProof),
        mac(
          secret,
          "invitation-proof",
          sha256Hash(utf8Encode(transcript)),
          key,
        ),
      )
    )
      throw new Error("invalid-proof");
    return {
      mode: "pair",
      controllerKey: key,
      controllerName,
      invitationId,
      emptyGrant: i.versions.length === 2,
      ...(i.commitment && { commitment: i.commitment }),
      transcript,
    };
  }
}
