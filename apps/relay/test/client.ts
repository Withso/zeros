import { expect } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  PassPublisher,
  type Pass,
} from "@zeros/protocol/relay/passes";

import { id, mf, ticket, register } from "./harness";
import { encode } from "../src/ticket";

const base = "http://relay.invalid";
export function signed(pair: ReturnType<typeof ed25519.keygen>) {
  return {
    publicKey: encode(pair.publicKey),
    sign: (bytes: Uint8Array) => encode(ed25519.sign(bytes, pair.secretKey)),
  };
}
export function request(path: string, proof: unknown, extra: Record<string, string> = {}) {
  return mf.dispatchFetch(base + path, {
    headers: {
      ...extra,
      ...(path === "/certificate" ? {} : { upgrade: "websocket" }),
      Authorization:
        "Bearer " + Buffer.from(JSON.stringify(proof)).toString("base64url"),
    },
  });
}
export async function open(path: string, proof: unknown, extra: Record<string, string> = {}) {
  const res = await request(path, proof, extra);
  expect(res.status).toBe(101);
  const socket = res.webSocket!;
  const messages: (string | ArrayBuffer)[] = [];
  socket.addEventListener("message", (event) =>
    messages.push(event.data as string | ArrayBuffer),
  );
  socket.accept();
  async function receive() {
    await expect
      .poll(() => messages.length, { timeout: 3000, interval: 3 })
      .toBeGreaterThan(0);
    return messages.shift()!;
  }
  return {
    socket,
    receive,
    binary: (packet: Uint8Array) => socket.send(Uint8Array.from(packet)),
    json: async () => JSON.parse((await receive()) as string),
    send: (v: unknown) => socket.send(JSON.stringify(v)),
  };
}
export async function setup(hostHeaders: Record<string, string> = {}) {
  const registration = await ticket();
  expect(await register(registration.headers)).toBe(201);
  const { pair, roomId, slot } = registration;
  const signer = signed(pair);
  const connect = async () => {
    const nonce = id(),
      at = Date.now();
    const signature = signer.sign(
      new TextEncoder().encode(
        ["zeros.relay.v1/host", "dev", roomId, slot, nonce, at].join("\0"),
      ),
    );
    const proof = { roomId, slot, at, nonce, signature };
    const host = await open("/host", proof, hostHeaders);
    const ready = await host.json();
    const { epoch, challenge } = ready;
    const publisher = new PassPublisher(signer, roomId, epoch, challenge);
    const pending = new WeakMap<Pass, ReturnType<typeof publisher.issue>>();
    const book = {
      issue(...args: Parameters<typeof publisher.issue>) {
        const value = publisher.issue(...args);
        pending.set(value.pass, value);
        return value.pass;
      },
    };
    const publication = (pass: Pass) => pending.get(pass)!;
    async function publish(pass: Pass) {
      host.send(publication(pass));
      expect(await host.json()).toMatchObject({
        kind: "published",
        passId: pass.passId,
      });
      return pass;
    }
    return { host, book, publish, proof, publication, ready };
  };
  return { ...registration, connect, ...(await connect()) };
}

export async function inspect(roomId: string) {
  const ns = await mf.getDurableObjectNamespace("ROOMS");
  return ns.get(ns.idFromName(roomId)) as unknown as {
    impair(kind: string): Promise<void>;
    expireRun(): Promise<void>;
    age(ms: number): Promise<void>;
    inspect(): Promise<{
      binding?: unknown;
      passCount: number;
      deadline: number;
      connections: number;
      usage?: { messages: number; bytes: number };
      /** The `X-Relay-Features` the room last received on each path, or `none`. */
      features: Record<string, string>;
      sizes: number[];
      progress?: { messages: number; bytes: number };
    }>;
  };
}
