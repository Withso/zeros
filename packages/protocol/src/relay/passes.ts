import { z } from "zod";
import { sha256Hash, toBase64, utf8Encode } from "../crypto/primitives";
import type { RemoteDeviceSigner } from "../remote-pairing";
import {
  day,
  encoded,
  randomToken,
  signedBytes,
  validSignature,
} from "./credentials";

export const passSchema = z.strictObject({
  roomId: encoded(16),
  passId: encoded(16),
  // `recovery` outlives a room's re-registration: only its host restores it into the new room.
  scope: z.enum(["pairing", "session", "reentry", "recovery"]),
  exp: z.int().positive(),
  epoch: z.int().positive(),
  signature: encoded(64),
});
export type Pass = Readonly<z.infer<typeof passSchema>>;

/** The answer to `REMOTE_RELAY_RECOVERY_PASS_READ` (remote-agents.ts). */
export const RelayRecoveryPassResultSchema = z.union([
  z.strictObject({ pass: passSchema.refine(pass => pass.scope === "recovery", "Not a recovery pass") }),
  /** The pass the controller named as held is still its live one: keep it. */
  z.strictObject({ current: z.literal(true) }),
]);
const hour = 3_600_000;
const lifetime = { pairing: 45 * 60_000, session: 7 * day, reentry: 90 * day, recovery: 365 * day };

// The room retains a sequence on the authenticated host socket. Each
// publication consumes one number, including across hibernation. A new
// socket receives a new challenge. The salt keeps the connector in control
// of the entropy even if a relay repeats a challenge.
export class PassPublisher {
  #sequence = 0;
  constructor(
    private readonly signer: RemoteDeviceSigner,
    readonly roomId: string,
    readonly epoch: number,
    private readonly challenge: string,
  ) {}

  issue(scope: Pass["scope"], now: number, until?: number) {
    const sequence = ++this.#sequence;
    const salt = randomToken(16);
    const message = ["zeros.relay.v1/publish", this.challenge, sequence, salt].join("\0");
    const passId = toBase64(sha256Hash(utf8Encode(message)).subarray(0, 16));
    // The relay admits host proofs up to five seconds ahead of its clock.
    // Leave that margin on the scope limit without relaxing verification
    // or extending the grant's own expiry.
    const latest = now + lifetime[scope] - 5000;
    const pass = issue(this, this.signer, passId, scope, now, Math.min(latest, until ?? Infinity));
    return { kind: "publish" as const, sequence, salt, pass };
  }

  /** The same pair, still in its own registration. No new publication or later expiry. */
  keep(scope: "session" | "reentry", pass: { passId: string; exp: number }, now: number): Pass {
    return issue(this, this.signer, pass.passId, scope, now, pass.exp);
  }

  /**
   * A recovery pass of an earlier registration as its device holds it, for
   * `{kind: "restore", pass}`. Ed25519 signatures are deterministic, so
   * signing the same body with the room key again gives the same pass; the
   * host keeps only its ID, epoch and expiry.
   */
  resign(pass: { passId: string; epoch: number; exp: number }): Pass {
    const body = { roomId: this.roomId, scope: "recovery" as const, passId: pass.passId, exp: pass.exp, epoch: pass.epoch };
    if (body.epoch === this.epoch) throw new Error("current-epoch");
    return Object.freeze(passSchema.parse({ ...body, signature: this.signer.sign(signedBytes("room-pass", body)) }));
  }
}

function issue(
  { roomId, epoch }: { roomId: string; epoch: number },
  signer: RemoteDeviceSigner,
  passId: string,
  scope: Pass["scope"],
  now: number,
  until?: number,
) {
  const exp = Math.min(now + lifetime[scope], until ?? Infinity);
  if (!(exp > now)) throw new Error("expired");
  const body = { roomId, scope, passId, exp, epoch };
  return Object.freeze(passSchema.parse({
    ...body,
    signature: signer.sign(signedBytes("room-pass", body)),
  }));
}

type Meter = {
  expires: number;
  count: number;
  active: boolean;
  attempts: number[];
};

// In-memory connector and room model. The room handles only anonymous passes.
// Keep controller associations and invitation secrets on the host side.
export class PassBook {
  #meters = new Map<string, Meter>();
  constructor(
    private readonly signer: RemoteDeviceSigner,
    readonly roomId: string,
    readonly epoch: number,
  ) {}
  get publicKey() {
    return this.signer.publicKey;
  }

  issue(scope: Pass["scope"], now: number, expiresAt?: number): Pass {
    const pass = issue(this, this.signer, randomToken(16), scope, now, expiresAt);
    for (const [id, m] of this.#meters)
      if (m.expires <= now) this.#meters.delete(id);
    this.#meters.set(pass.passId, {
      expires: pass.exp,
      count: 0,
      active: false,
      attempts: [],
    });
    return pass;
  }

  revoke(id: string) {
    this.#meters.delete(id);
  }
  live(id: string, now: number) {
    const m = this.#meters.get(id);
    return !!m && now < m.expires;
  }

  acquire(input: unknown, now: number) {
    const pass = Object.freeze(passSchema.parse(input));
    const { signature, ...body } = pass;
    const m = this.#meters.get(pass.passId);
    if (
      !m ||
      !(now < pass.exp) ||
      pass.roomId !== this.roomId ||
      pass.epoch !== this.epoch ||
      !validSignature(this.publicKey, signedBytes("room-pass", body), signature)
    )
      throw new Error("invalid-pass");
    if (pass.scope === "pairing" && m.count >= 4) {
      this.revoke(pass.passId);
      throw new Error("pairing-exhausted");
    }
    if (pass.scope === "reentry" || pass.scope === "recovery") {
      m.attempts = m.attempts.filter((t) => t > now - hour);
      if (m.active || m.attempts.length >= 6)
        throw new Error("reentry-limited");
      m.active = true;
      m.attempts.push(now);
    }
    m.count++;
    let released = false;
    return {
      pass,
      release() {
        if (!released) {
          released = true;
          m.active = false;
        }
      },
    };
  }
}
