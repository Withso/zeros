import { createHash } from "node:crypto";
import { z } from "zod";

// The control plane deploys without @zeros/protocol. adding-contract.test.ts keeps this mirror of
// packages/protocol/src/remote-adding.ts aligned. Only the device and the computer seal and open.

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const bytes = (length: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((length * 4) / 3)}}$`));
const RemoteDeviceKeySchema = bytes(32);
const RemoteDeviceNameSchema = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,64}$/u).refine(value => value.trim() === value && value.length > 0);

export const REMOTE_ADDING_CONTEXTS = Object.freeze({
  listen: "zeros.remote.adding.v1/listen", wish: "zeros.remote.adding.v1/wish", answer: "zeros.remote.adding.v1/answer",
});
export const REMOTE_ADDING_LIMITS = Object.freeze({ holdMs: 25_000, hereMs: 40_000, lifeMs: 10 * 60_000, wishes: 3, sealedLength: 8192 });

export const RemoteAddingListenSchema = z.strictObject({ hostId: uuid, profileId: uuid, listening: bytes(32) });
export const RemoteAddingWishSchema = z.strictObject({
  machineId: uuid, hostId: uuid, profileId: uuid, accountId: uuid, deviceKey: RemoteDeviceKeySchema, deviceName: RemoteDeviceNameSchema, sealKey: bytes(32), listening: bytes(32),
});
export const RemoteAddingAnswerSchema = z.strictObject({
  hostId: uuid, profileId: uuid, wish: bytes(32),
  answer: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("invited"), sealed: z.string().regex(/^[A-Za-z0-9_-]+$/).max(REMOTE_ADDING_LIMITS.sealedLength) }),
    z.strictObject({ state: z.enum(["busy", "too-many", "refused"]) }),
  ]),
});
export const remoteAddingDigest = (wish: string): string => createHash("sha256").update(wish, "utf8").digest("base64url");
