import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, it, vi } from "vitest";
import { generateEphemeralKeyPair } from "../../primitives";
import { NKHandshakeState } from "../nk";
import { acceptRelay, beginRelay, transport } from "../relay-noise";
import { checkedDh, suite } from "../suite";
import { pureJsCrypto } from "../vendor/js";
import { CipherState, ZEROLEN } from "../vendor/protocol";
import { Nonce } from "../vendor/nonce";

const context = {
  environment: "dev",
  roomId: new Uint8Array(16),
  relayKeyGeneration: 1,
} as const;
const key = generateEphemeralKeyPair();
const prologue = new Uint8Array([
  ...new TextEncoder().encode("zeros.remote.relay.v4\0dev\0"),
  ...context.roomId,
  0,
  0,
  0,
  1,
]);

it("refuses even authentic nonempty payloads at both relay boundaries", () => {
  const client = new NKHandshakeState(
    { initiator: true, responderPublic: key.publicKey },
    prologue,
  );
  expect(() =>
    acceptRelay(context, key.secretKey, client.write(new Uint8Array(1))),
  ).toThrow(/message/);
  const host = new NKHandshakeState(
    {
      initiator: false,
      responder: pureJsCrypto.generateX25519KeyPairFromSeed(key.secretKey),
    },
    prologue,
  );
  const start = beginRelay(context, key.publicKey);
  host.read(start.message);
  expect(() => start.finish(host.write(new Uint8Array(1)))).toThrow(/message/);
});

it("rejects low-order points including non-canonical representatives", () => {
  const points = [
    new Uint8Array(32),
    Uint8Array.of(1, ...new Uint8Array(31)),
    hexToBytes(
      "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    ),
    hexToBytes(
      "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    ),
    ...[0xec, 0xed, 0xee].map((byte) =>
      Uint8Array.of(byte, ...new Uint8Array(30).fill(255), 127),
    ),
  ];
  for (const point of points) {
    for (const high of [0, 128]) {
      point[31] |= high;
      expect(() => beginRelay(context, point)).toThrow();
      const incoming = new Uint8Array(48);
      incoming.set(point);
      expect(() => acceptRelay(context, key.secretKey, incoming)).toThrow();
    }
  }
  expect(() => checkedDh(new Uint8Array(32))).toThrow();
});

it("never uses a wrapped nonce for encryption or decryption", () => {
  const send = new CipherState(suite, new Uint8Array(32), 2 ** 32 - 2);
  const receive = new CipherState(suite, new Uint8Array(32), 2 ** 32 - 2);
  const first = send.encryptWithAd(ZEROLEN, ZEROLEN);
  const last = send.encryptWithAd(ZEROLEN, ZEROLEN);
  expect(last).not.toEqual(first);
  expect(receive.decryptWithAd(ZEROLEN, first)).toEqual(ZEROLEN);
  expect(receive.decryptWithAd(ZEROLEN, last)).toEqual(ZEROLEN);
  expect(() => send.encryptWithAd(ZEROLEN, ZEROLEN)).toThrow(/maximum/);
  expect(() => receive.decryptWithAd(ZEROLEN, first)).toThrow(/maximum/);
});

it("increments a million high nonces in little endian without repetition", () => {
  const start = 2 ** 32 - 2 ** 20;
  const counter = new Nonce(start);
  for (let i = start; i < 2 ** 32; i++) {
    counter.assertValue();
    const bytes = counter.getBytes();
    const view = new DataView(bytes.buffer, bytes.byteOffset, 12);
    if (view.getUint32(0) || view.getUint32(4, true) !== i || view.getUint32(8))
      throw new Error("Invalid nonce");
    counter.increment();
  }
  expect(() => counter.assertValue()).toThrow();
});

it("retires both cipher states when either direction reaches the relay limit", () => {
  for (const direction of ["send", "receive"]) {
    const send = new CipherState(
      suite,
      new Uint8Array(32),
      direction === "send" ? 2 ** 31 - 1 : 0,
    );
    const receive = new CipherState(
      suite,
      new Uint8Array(32),
      direction === "receive" ? 2 ** 31 - 1 : 0,
    );
    const session = transport({ binding: new Uint8Array(32), send, receive });
    if (direction === "send") session.seal(ZEROLEN);
    else
      session.open(
        new CipherState(suite, new Uint8Array(32), 2 ** 31 - 1).encryptWithAd(
          ZEROLEN,
          ZEROLEN,
        ),
      );
    expect(() => session.seal(ZEROLEN)).toThrow(/expired/);
    expect(() => session.open(ZEROLEN)).toThrow(/closed/);
  }
});

it("expires at 24 hours even after sleep", () => {
  const start = beginRelay(context, key.publicKey);
  const host = acceptRelay(context, key.secretKey, start.message);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 86_400_000);
  try {
    expect(() => host.session.seal(ZEROLEN)).toThrow(/expired/);
  } finally {
    clock.mockRestore();
  }
});

it("never installs an unkeyed pre-handshake cipher as a transport", () => {
  const keyed = new CipherState(suite, new Uint8Array(32));
  const empty = new CipherState(suite);
  for (const [send, receive] of [
    [empty, keyed],
    [keyed, empty],
    [keyed, keyed],
  ]) {
    expect(() =>
      transport({ binding: new Uint8Array(32), send, receive }),
    ).toThrow();
  }
});
