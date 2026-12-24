import { expect, it } from "vitest";
import { generateEphemeralKeyPair, utf8Encode } from "../../primitives";
import { RELAY_ENVIRONMENTS } from "../../../relay/environments";
import { beginRelay, acceptRelay } from "../relay-noise";

const context = {
  environment: "dev",
  roomId: new Uint8Array(16),
  relayKeyGeneration: 1,
} as const;

function connect() {
  const key = generateEphemeralKeyPair();
  const start = beginRelay(context, key.publicKey);
  const host = acceptRelay(context, key.secretKey, start.message);
  const controller = start.finish(host.message);
  return { controller, host: host.session };
}

it("binds both ends to the same fresh handshake and exchanges messages in both directions", () => {
  const { controller, host } = connect();
  expect(controller.binding).toEqual(host.binding);
  expect(controller.binding).not.toEqual(connect().controller.binding);
  const data = utf8Encode("hello");
  expect(host.open(controller.seal(data))).toEqual(data);
  expect(controller.open(host.seal(data))).toEqual(data);
});

it.each([
  { ...context, environment: "production" as const },
  { ...context, relayKeyGeneration: 2 },
  { ...context, roomId: new Uint8Array(16).fill(1) },
])("rejects a different prologue", (other) => {
  const key = generateEphemeralKeyPair();
  const { message } = beginRelay(context, key.publicKey);
  expect(() => acceptRelay(other, key.secretKey, message)).toThrow();
});

it("keeps the environments apart, each with a handshake of its own", () => {
  const key = generateEphemeralKeyPair();
  for (const from of RELAY_ENVIRONMENTS) for (const to of RELAY_ENVIRONMENTS) {
    const { message } = beginRelay({ ...context, environment: from }, key.publicKey), accept = () => acceptRelay({ ...context, environment: to }, key.secretKey, message);
    if (from === to) expect(accept).not.toThrow(); else expect(accept).toThrow();
  }
  expect(() => beginRelay({ ...context, environment: "elsewhere" as never }, key.publicKey)).toThrow("Invalid relay context");
});

it("rejects a wrong static key and consumes the first response even on failure", () => {
  const key = generateEphemeralKeyPair();
  const start = beginRelay(context, key.publicKey);
  expect(() =>
    acceptRelay(context, generateEphemeralKeyPair().secretKey, start.message),
  ).toThrow();
  const reply = acceptRelay(context, key.secretKey, start.message);
  const bad = reply.message.slice();
  bad[47] ^= 1;
  expect(() => start.finish(bad)).toThrow();
  expect(() => start.finish(reply.message)).toThrow(/consumed/);
});

it("binds fresh responder randomness even when the first message is repeated", () => {
  const key = generateEphemeralKeyPair();
  const start = beginRelay(context, key.publicKey);
  const first = acceptRelay(context, key.secretKey, start.message);
  const next = acceptRelay(context, key.secretKey, start.message);
  expect(first.session.binding).not.toEqual(next.session.binding);
  const controller = start.finish(first.message);
  expect(() => start.finish(next.message)).toThrow();
  expect(() => next.session.open(controller.seal(new Uint8Array()))).toThrow();
});

it.each(["replayed", "reordered", "dropped", "altered", "reflected"])(
  "closes both directions after a %s message",
  (mode) => {
    const { controller, host } = connect();
    const first = controller.seal(utf8Encode("first"));
    const second = controller.seal(utf8Encode("second"));
    let invalid = first;
    if (mode === "replayed") host.open(first);
    if (mode === "altered") first[0] ^= 1;
    if (mode === "dropped" || mode === "reordered") invalid = second;
    if (mode === "reflected")
      invalid = host.seal(utf8Encode("other direction"));
    expect(() => host.open(invalid)).toThrow();
    expect(() => host.open(first)).toThrow(/closed/);
    expect(() => host.seal(first)).toThrow(/closed/);
  },
);

it("enforces the cap including the tag", () => {
  const { controller, host } = connect();
  const full = new Uint8Array(65_519);
  expect(host.open(controller.seal(full)).length).toBe(full.length);
  expect(() => controller.seal(new Uint8Array(65_520))).toThrow();
  expect(() => host.open(new Uint8Array(65_536))).toThrow();
});

it("rejects invalid encoding parameters locally", () => {
  const key = generateEphemeralKeyPair();
  for (const relayKeyGeneration of [-1, 1.5, 2 ** 32]) {
    expect(() =>
      beginRelay({ ...context, relayKeyGeneration }, key.publicKey),
    ).toThrow();
  }
  expect(() =>
    beginRelay({ ...context, roomId: new Uint8Array(15) }, key.publicKey),
  ).toThrow();
  expect(() => beginRelay(context, new Uint8Array(31))).toThrow();
});
