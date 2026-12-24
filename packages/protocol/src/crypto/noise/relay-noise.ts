import { concatBytes, utf8Encode } from "../primitives";
import {
  MAX_NOISE_MESSAGE,
  NK_MESSAGE_OVERHEAD,
  NKHandshakeState,
  type Split,
} from "./nk";
import { pureJsCrypto } from "./vendor/js";
import { ZEROLEN } from "./vendor/protocol";
import { RELAY_ENVIRONMENTS, type RelayEnvironment } from "../../relay/environments";

export interface RelayContext {
  readonly environment: RelayEnvironment;
  readonly roomId: Uint8Array;
  readonly relayKeyGeneration: number;
}

export interface RelaySession {
  readonly binding: Uint8Array;
  readonly active: boolean;
  seal(plaintext: Uint8Array): Uint8Array;
  open(ciphertext: Uint8Array): Uint8Array;
  close(): void;
}

function prologue({ environment, roomId, relayKeyGeneration }: RelayContext) {
  if (
    !RELAY_ENVIRONMENTS.includes(environment) ||
    roomId.length !== 16 ||
    !Number.isInteger(relayKeyGeneration) ||
    relayKeyGeneration < 0 ||
    relayKeyGeneration > 0xffffffff
  )
    throw new Error("Invalid relay context");
  const generation = new Uint8Array(4);
  new DataView(generation.buffer).setUint32(0, relayKeyGeneration);
  return concatBytes(
    utf8Encode(`zeros.remote.relay.v4\0${environment}\0`),
    roomId,
    generation,
  );
}

function readEmpty(state: NKHandshakeState, message: Uint8Array) {
  if (
    message.length !== NK_MESSAGE_OVERHEAD ||
    state.read(message).length !== 0
  )
    throw new Error("Invalid relay handshake message");
}

export function beginRelay(context: RelayContext, responderPublic: Uint8Array) {
  let state: NKHandshakeState | undefined = new NKHandshakeState(
    { initiator: true, responderPublic },
    prologue(context),
  );
  const message = state.write(ZEROLEN);
  return {
    message,
    finish(response: Uint8Array): RelaySession {
      if (!state) throw new Error("Relay handshake already consumed");
      const current = state;
      state = undefined;
      readEmpty(current, response);
      return transport(current.finish());
    },
  };
}

export function acceptRelay(
  context: RelayContext,
  responderSecret: Uint8Array,
  message: Uint8Array,
) {
  const responder = pureJsCrypto.generateX25519KeyPairFromSeed(responderSecret);
  const state = new NKHandshakeState(
    { initiator: false, responder },
    prologue(context),
  );
  readEmpty(state, message);
  return { message: state.write(ZEROLEN), session: transport(state.finish()) };
}

const SESSION_RECORDS = 2 ** 31;
const MAX_AGE = 86_400_000;

/** @internal Each direction has one nonce sequence, shared by all lanes. */
export function transport({ binding, send, receive }: Split): RelaySession {
  if (
    !send.hasKey() ||
    !receive.hasKey() ||
    send === receive ||
    binding.length !== 32
  )
    throw new Error("Invalid Noise split");
  const start = performance.now();
  const wallStart = Date.now();
  let closed = false;

  function close() {
    closed = true;
    send.k?.fill(0);
    receive.k?.fill(0);
  }

  function expired() {
    return (
      performance.now() - start >= MAX_AGE ||
      Date.now() - wallStart >= MAX_AGE ||
      send.n.getUint64() >= SESSION_RECORDS ||
      receive.n.getUint64() >= SESSION_RECORDS
    );
  }

  function transform(encrypt: boolean, data: Uint8Array) {
    if (closed) throw new Error("Relay session closed");
    try {
      if (expired()) throw new Error("Relay session expired");
      if (
        encrypt
          ? data.length > MAX_NOISE_MESSAGE - 16
          : data.length < 16 || data.length > MAX_NOISE_MESSAGE
      )
        throw new Error("Invalid Noise record size");
      return encrypt
        ? send.encryptWithAd(ZEROLEN, data)
        : receive.decryptWithAd(ZEROLEN, data);
    } catch (error) {
      close();
      throw error;
    }
  }

  return {
    get active() {
      return !closed && !expired();
    },
    get binding() {
      return binding.slice();
    },
    seal: (plaintext) => transform(true, plaintext),
    open: (ciphertext) => transform(false, ciphertext),
    close,
  };
}
