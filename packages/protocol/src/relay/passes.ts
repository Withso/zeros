import { z } from "zod";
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
  scope: z.enum(["pairing", "session", "reentry"]),
  exp: z.int().positive(),
  epoch: z.int().positive(),
  signature: encoded(64),
});
export type Pass = Readonly<z.infer<typeof passSchema>>;
const hour = 3_600_000;
const lifetime = { pairing: 45 * 60_000, session: 7 * day, reentry: 90 * day };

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
    const exp = Math.min(now + lifetime[scope], expiresAt ?? Infinity);
    if (!(exp > now)) throw new Error("expired");
    const body = {
      roomId: this.roomId,
      scope,
      passId: randomToken(16),
      exp,
      epoch: this.epoch,
    };
    const pass = passSchema.parse({
      ...body,
      signature: this.signer.sign(signedBytes("room-pass", body)),
    });
    for (const [id, m] of this.#meters)
      if (m.expires <= now) this.#meters.delete(id);
    this.#meters.set(pass.passId, {
      expires: exp,
      count: 0,
      active: false,
      attempts: [],
    });
    return Object.freeze(pass);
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
    if (pass.scope === "reentry") {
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
