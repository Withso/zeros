import type { Socket } from "node:net";
import {
  clientHandshake, serverHandshake, hkdfSha256, identityPublicKey, toBase64, utf8Encode,
} from "@zeros/protocol/crypto";
import { encodeRemoteFrame, RemoteFrameDecoder } from "./transport/remote-frames";

export const PROFILE_CONTROL_LIMIT = 2 * 1024 * 1024;
// Compatibility contract: a running owner outlives app updates, so this never
// follows PROTOCOL_VERSION. The first installed owners speak 22.
const PROFILE_CHANNEL_VERSION = 22;

function identity(key: Uint8Array, role: "owner" | "client") {
  const secretKey = hkdfSha256(key, utf8Encode("zeros.engine.profile.v1"), utf8Encode(role), 32);
  return { secretKey, publicKey: identityPublicKey(secretKey) };
}

export async function openProfileChannel(socket: Socket, key: Uint8Array, role: "owner" | "client") {
  const decoder = new RemoteFrameDecoder(8192);
  const input = socket[Symbol.asyncIterator]();
  const receive = async () => {
    for (;;) {
      const next = decoder.next();
      if (next) {
        if (typeof next.frame !== "string") throw new Error("Invalid profile frame");
        return next.frame;
      }
      const chunk = await input.next();
      if (chunk.done) throw new Error("Profile channel closed");
      decoder.append(chunk.value);
    }
  };
  const send = (value: string) => {
    if (!socket.writable || socket.writableLength > 2 * PROFILE_CONTROL_LIMIT) {
      socket.destroy();
      throw new Error("Profile receiver unavailable");
    }
    socket.write(encodeRemoteFrame(value));
  };
  const owner = identity(key, "owner");
  const client = identity(key, "client");
  const io = { send, recv: receive };
  try {
    const channel = role === "owner"
      ? await serverHandshake(io, { identityKeyPair: owner, protocolVersion: PROFILE_CHANNEL_VERSION, isTrusted: offered => offered === toBase64(client.publicKey) })
      : await clientHandshake(io, { identityKeyPair: client, protocolVersion: PROFILE_CHANNEL_VERSION, expectedServerIdPublicKeyB64: toBase64(owner.publicKey) });
    decoder.limit = 2 * PROFILE_CONTROL_LIMIT;
    socket.once("close", () => channel.close());
    return {
      send(value: string) {
        if (Buffer.byteLength(value) > PROFILE_CONTROL_LIMIT) throw new Error("Profile control record too large");
        send(channel.encrypt(value));
      },
      async receive() {
        const value = channel.decryptText(await receive());
        if (Buffer.byteLength(value) > PROFILE_CONTROL_LIMIT) throw new Error("Profile control record too large");
        return value;
      },
    };
  } catch {
    socket.destroy();
    throw new Error("Profile authentication failed");
  } finally {
    client.secretKey.fill(0);
    owner.secretKey.fill(0);
  }
}
