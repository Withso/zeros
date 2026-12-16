import { expect, it } from "vitest";
import { beginRelay } from "../../crypto/noise/relay-noise";
import {
  fromBase64,
  generateIdentityKeyPair,
  sign,
  toBase64,
} from "../../crypto/primitives";
import {
  day,
  randomToken,
  relayContext,
  verifyCertificate,
} from "../credentials";
import { RelayKeys } from "../rotation";

it("rotates after 90 days without interrupting traffic, retires the old key after 30 more and rejects rollback", () => {
  const host = generateIdentityKeyPair();
  const signer = {
    publicKey: toBase64(host.publicKey),
    sign: (msg: Uint8Array) => toBase64(sign(msg, host.secretKey)),
  };
  const pin = {
    hostKey: signer.publicKey,
    hostId: crypto.randomUUID(),
    profileId: crypto.randomUUID(),
  };
  const room = { environment: "dev" as const, roomId: randomToken(16) };
  const keys = new RelayKeys(signer, room);
  const first = verifyCertificate(pin, room, keys.current(0), 0);
  function start() {
    return beginRelay(relayContext(first), fromBase64(first.relayKey));
  }
  const init = start();
  const t = 90 * day;
  const peer = keys.accept(first.generation, init.message, t - 1);
  const controller = init.finish(peer.message);
  const turn = controller.seal(Uint8Array.of(1));
  const next = verifyCertificate(pin, room, keys.current(t), t, first);
  expect(next.generation).toBe(first.generation + 1);
  expect(next.relayKey).not.toBe(first.relayKey);
  expect(peer.session.open(turn)).toEqual(Uint8Array.of(1));
  expect(controller.open(peer.session.seal(Uint8Array.of(2)))).toEqual(
    Uint8Array.of(2),
  );
  const retry = start();
  expect(() =>
    retry.finish(
      keys.accept(first.generation, retry.message, t + 30 * day - 1).message,
    ),
  ).not.toThrow();
  expect(() =>
    keys.accept(first.generation, start().message, t + 30 * day),
  ).toThrow();
  expect(() => keys.accept(first.generation, start().message, t + 1)).toThrow();
  expect(() => verifyCertificate(pin, room, first, t, next)).toThrow();
  const returning = beginRelay(relayContext(next), fromBase64(next.relayKey));
  expect(() =>
    returning.finish(
      keys.accept(next.generation, returning.message, t + 30 * day).message,
    ),
  ).not.toThrow();
});
