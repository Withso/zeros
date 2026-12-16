import { readFileSync } from "node:fs";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { expect, it } from "vitest";
import { NK_NAME, NKHandshakeState } from "../nk";
import { pureJsCrypto } from "../vendor/js";
import { ZEROLEN } from "../vendor/protocol";

type Vector = {
  protocol_name: string;
  init_prologue: string;
  resp_prologue: string;
  init_remote_static: string;
  resp_static: string;
  init_ephemeral: string;
  resp_ephemeral: string;
  handshake_hash?: string;
  messages: { payload: string; ciphertext: string }[];
};

const seed = (hex: string) =>
  pureJsCrypto.generateX25519KeyPairFromSeed(hexToBytes(hex));

for (const source of ["cacophony", "snow"]) {
  const vectors: Vector[] = JSON.parse(
    readFileSync(new URL(`./${source}.json`, import.meta.url), "utf8"),
  );
  it(`matches the published ${source} NK handshake and all transport bytes`, () => {
    expect(vectors.length).toBeGreaterThan(0);
    for (const vector of vectors) {
      expect(vector.protocol_name).toBe(NK_NAME);
      const client = new NKHandshakeState(
        {
          initiator: true,
          responderPublic: hexToBytes(vector.init_remote_static),
        },
        hexToBytes(vector.init_prologue),
        () => seed(vector.init_ephemeral),
      );
      const host = new NKHandshakeState(
        { initiator: false, responder: seed(vector.resp_static) },
        hexToBytes(vector.resp_prologue),
        () => seed(vector.resp_ephemeral),
      );
      const [first, second, ...records] = vector.messages;
      const message = client.write(hexToBytes(first.payload));
      expect(bytesToHex(message)).toBe(first.ciphertext);
      expect(bytesToHex(host.read(message))).toBe(first.payload);
      const response = host.write(hexToBytes(second.payload));
      expect(bytesToHex(response)).toBe(second.ciphertext);
      expect(bytesToHex(client.read(response))).toBe(second.payload);
      const a = client.finish();
      const b = host.finish();
      expect(a.binding).toEqual(b.binding);
      if (vector.handshake_hash)
        expect(bytesToHex(a.binding)).toBe(vector.handshake_hash);
      for (const [index, record] of records.entries()) {
        const [sender, receiver] = index % 2 ? [b, a] : [a, b];
        const packet = sender.send.encryptWithAd(
          ZEROLEN,
          hexToBytes(record.payload),
        );
        expect(bytesToHex(packet)).toBe(record.ciphertext);
        expect(
          bytesToHex(receiver.receive.decryptWithAd(ZEROLEN, packet)),
        ).toBe(record.payload);
      }
    }
  });
}
