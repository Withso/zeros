import { encode } from "./ticket";

export const rooms = 100;
export const duration = 15 * 60_000;

export async function syntheticSlot(key: string, index: number) {
  const digest = async (kind: string, n: number) =>
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(["zeros.staging.v1", key, kind, n].join("\0")),
      ),
    );
  return {
    roomId: encode((await digest("room", index)).subarray(0, 16)),
    owner: encode(await digest("owner", Math.floor(index / 3))),
  };
}

export function proofBytes(path: string, headers: Headers) {
  return new TextEncoder().encode(
    JSON.stringify([
      "zeros.staging.v1",
      path,
      ...[
        "x-at",
        "x-slot-number",
        "x-argument",
        "authorization",
        "x-zeros-room-proof",
      ].map((h) => headers.get(h) ?? ""),
    ]),
  );
}

export function stagingTarget(origin: string) {
  if (
    typeof origin !== "string" ||
    origin.endsWith(":0") ||
    (!/^https:\/\/zeros-relay-staging\.[a-z0-9-]+\.workers\.dev$/.test(
      origin,
    ) &&
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  )
    throw Error("invalid staging target");
  if (new URL(origin).origin !== origin) throw Error("invalid staging origin");
  return origin;
}
