import { acceptRelay } from "../crypto/noise/relay-noise";
import { generateEphemeralKeyPair, toBase64 } from "../crypto/primitives";
import type { RemoteDeviceSigner } from "../remote-pairing";
import {
  day,
  issueCertificate,
  relayContext,
  type RelayCertificate,
  type Room,
} from "./credentials";

type Key = { secret: Uint8Array; certificate: RelayCertificate };

// In memory only. Existing streams retain their split keys independently of
// which generations can still accept a new handshake.
export class RelayKeys {
  #current?: Key;
  #previous?: Key;
  constructor(
    private readonly signer: RemoteDeviceSigner,
    private readonly room: Room,
    private readonly reserveGeneration?: (now: number) => number,
  ) {}
  get previousGeneration() {
    return this.#previous?.certificate.generation;
  }
  current(now: number): RelayCertificate {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid-clock");
    const active = this.#current;
    if (active && now < active.certificate.notBefore)
      throw new Error("clock-rollback");
    if (!active || now >= active.certificate.notBefore + 90 * day) {
      const previous = active?.certificate.generation ?? 0;
      const generation = this.reserveGeneration
        ? this.reserveGeneration(now)
        : previous + 1;
      if (!Number.isSafeInteger(generation) || generation <= previous || generation > 0xffffffff)
        throw new Error("invalid-relay-generation");
      const key = generateEphemeralKeyPair();
      const certificate = issueCertificate(
        this.signer,
        this.room,
        generation,
        toBase64(key.publicKey),
        now,
      );
      this.#previous?.secret.fill(0);
      this.#previous = active;
      this.#current = { secret: key.secretKey, certificate };
    }
    if (this.#previous && now >= this.#previous.certificate.notAfter) {
      this.#previous.secret.fill(0);
      this.#previous = undefined;
    }
    return this.#current!.certificate;
  }
  accept(generation: number, message: Uint8Array, now: number) {
    this.current(now);
    const key = [this.#current, this.#previous].find(
      (k) => k?.certificate.generation === generation,
    );
    if (!key) throw new Error("unknown-relay-key");
    return acceptRelay(relayContext(key.certificate), key.secret, message);
  }
}
