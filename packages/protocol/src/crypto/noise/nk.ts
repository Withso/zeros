import { concatBytes } from "../primitives";
import { suite } from "./suite";
import {
  AbstractHandshakeState,
  type CipherState,
  type KeyPair,
} from "./vendor/protocol";

export const MAX_NOISE_MESSAGE = 65_535;
export const NK_MESSAGE_OVERHEAD = 48;
export const NK_NAME = "Noise_NK_25519_ChaChaPoly_SHA256";

type Role =
  | { initiator: true; responderPublic: Uint8Array }
  | { initiator: false; responder: KeyPair };
export type Split = {
  binding: Uint8Array;
  send: CipherState;
  receive: CipherState;
};

/** Generic NK for vector tests. The relay accepts only empty handshake payloads. */
export class NKHandshakeState extends AbstractHandshakeState {
  private phase: "first" | "second" | "split" | "finished" = "first";

  constructor(
    role: Role,
    prologue: Uint8Array,
    generateKeypair = suite.generateKeypair,
  ) {
    const key = role.initiator
      ? role.responderPublic
      : role.responder.publicKey;
    if (key.length !== 32) throw new Error("Invalid Noise key length");
    super({
      crypto: { ...suite, generateKeypair },
      protocolName: NK_NAME,
      prologue,
      initiator: role.initiator,
      ...(role.initiator
        ? { rs: Uint8Array.from(key) }
        : { s: role.responder }),
    });
    this.ss.mixHash(key); // NK pre-message: <- s
  }

  // Consume the step before changing any keys. A failed exchange cannot resume.
  private step(writing: boolean, input: Uint8Array): Uint8Array {
    const first = this.phase === "first";
    if (
      (!first && this.phase !== "second") ||
      writing !== (first === this.initiator)
    )
      throw new Error("Unexpected Noise handshake step");
    this.phase = "finished";
    if (
      writing
        ? input.length + NK_MESSAGE_OVERHEAD > MAX_NOISE_MESSAGE
        : input.length < NK_MESSAGE_OVERHEAD || input.length > MAX_NOISE_MESSAGE
    )
      throw new Error("Invalid Noise message size");
    const e = writing ? this.writeE() : undefined;
    if (!writing) this.readE(input);
    if (first) this.writeES();
    else this.writeEE();
    const result = e
      ? concatBytes(e, this.ss.encryptAndHash(input))
      : this.ss.decryptAndHash(input.subarray(32));
    this.phase = first ? "second" : "split";
    return result;
  }

  write(payload: Uint8Array) {
    return this.step(true, payload);
  }
  read(message: Uint8Array) {
    return this.step(false, message);
  }

  finish(): Split {
    if (this.phase !== "split") throw new Error("Incomplete Noise handshake");
    this.phase = "finished";
    const [forward, reverse] = this.ss.split();
    return {
      binding: this.ss.h.slice(),
      send: this.initiator ? forward : reverse,
      receive: this.initiator ? reverse : forward,
    };
  }
}
