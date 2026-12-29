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
  return accept(await request(path, proof, extra));
}
export function accept(res: Awaited<ReturnType<typeof request>>) {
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
/**
 * `headers`: what the host sends on `/host`. `recovery`: the host asks for recovery passes, as a host
 * that can restore them does.
 */
export async function setup(options: {
  headers?: Record<string, string>;
  recovery?: boolean;
  registration?: Awaited<ReturnType<typeof ticket>>;
} = {}) {
  const registration = options.registration ?? await ticket();
  expect(await register(registration.headers)).toBe(201);
  const { pair, roomId, slot, environment } = registration;
  const signer = signed(pair);
  const connect = async (recovery = options.recovery === true, headers = options.headers ?? {}) => {
    const nonce = id(),
      at = Date.now();
    const signature = signer.sign(
      new TextEncoder().encode(
        ["zeros.relay.v1/host", environment, roomId, slot, nonce, at].join("\0"),
      ),
    );
    const proof = { roomId, slot, at, nonce, signature };
    const host = await open("/host", proof, recovery ? { "X-Relay-Features": "recovery" } : headers);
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
    return { host, book, publish, proof, publication, ready, signer };
  };
  return { ...registration, connect, ...(await connect()) };
}

export async function inspect(roomId: string) {
  const ns = await mf.getDurableObjectNamespace("ROOMS");
  return ns.get(ns.idFromName(roomId)) as unknown as {
    impair(kind: string): Promise<void>;
    expireRun(): Promise<void>;
    age(ms: number): Promise<void>;
    /** Stops the room's clock, so its buckets don't refill during a test. */
    freeze(): Promise<void>;
    /** Moves the room's clock on and stops it there. */
    later(ms: number): Promise<void>;
    /** Lets it go again from where it stopped. */
    run(): Promise<void>;
    /** Stores `count` recovery passes of an earlier registration, expiring a day apart from two days on. */
    replaceRecovery(first: string, replacements: number, interval: number): Promise<string>;
    rollback(id: string): Promise<void>;
    miscount(): Promise<void>;
    ledger(): Promise<{ live: number; revoked: number; scans: number }>;
    fill(count: number, revoked: boolean): Promise<void>;
    /** Each stored pass ID and whether it is revoked. */
    passes(): Promise<Record<string, boolean>>;
    inspect(): Promise<{
      binding?: unknown;
      passCount: number;
      deadline: number;
      connections: number;
      usage?: { messages: number; reservedMessages: number; bytes: number };
      /** The `X-Relay-Features` the room last received on each path, or `none`. */
      features: Record<string, string>;
      sizes: number[];
      progress?: { messages: number; bytes: number };
    }>;
  };
}
