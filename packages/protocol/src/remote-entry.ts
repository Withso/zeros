import { z } from "zod";
import { sha256Hash, toBase64, utf8Encode } from "./crypto/primitives";
import { certificate, encoded } from "./relay/credentials";
import { RELAY_ENVIRONMENTS } from "./relay/environments";
import { passSchema } from "./relay/passes";
import { RemoteDirectorySchema, RemoteSignedTextSchema } from "./remote-directory";
import { RemoteMachineSchema } from "./remote-machines";
import { RemoteDeviceKeySchema, RemoteDeviceNameSchema } from "./remote-pairing";
import { openFor, sealFor } from "./remote-seal";

// ── A signed-in device comes in without a code ──────────────────────────────
//
// 1. It gives Zeros its key. 2. Zeros names that key to each computer of the account, and tells the device which computers are
// ready. 3. It asks a computer, which answers with what it needs to connect. Zeros carries the question and the answer and can
// read only the question. A computer lets in only accounts that somebody let in there before, which Zeros can't say for it.
//
// Nothing sends or reads these yet.

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const bytes = (length: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((length * 4) / 3)}}$`));
const at = z.int().nonnegative();

export const REMOTE_ENTRY_CONTEXTS = Object.freeze({
  device: "zeros.remote.device.v1/register", question: "zeros.remote.entry.v1/question", answer: "zeros.remote.entry.v1/answer",
});
/** `holdMs`: how long a call for answers waits for one. `lifeMs`: how long a question waits for its computer. `questions`: for one
 * computer, in an hour. `waiting`: in one call for answers. `devices`: signed in with one account. */
export const REMOTE_ENTRY_LIMITS = Object.freeze({ holdMs: 25_000, lifeMs: 24 * 60 * 60_000, questions: 10, waiting: 50, devices: 20, sealedLength: 8192 });

// ── 1. The device's key ──

/** Signed by the device, for the account that is signed in on it. `deviceName`: what people see, never their own name. */
export const RemoteDeviceRegistrationSchema = z.strictObject({ accountId: uuid, deviceKey: RemoteDeviceKeySchema, deviceName: RemoteDeviceNameSchema, at });

// ── 2. The list, for a computer and for a device ──

const earlierPerson = RemoteDirectorySchema.shape.members.element;
/**
 * Format 4: a directory in which each person also has the devices that are signed in and may come in by themselves. `kind` is for
 * showing and decides nothing. Everything that format 3 asks of a directory still counts.
 */
export const RemoteEntryDirectorySchema = z.strictObject({
  ...RemoteDirectorySchema.shape,
  format: z.literal(4),
  members: z.array(earlierPerson.extend({
    signedIn: z.array(z.strictObject({ key: RemoteDeviceKeySchema, kind: z.enum(["mac", "phone"]) })).max(REMOTE_ENTRY_LIMITS.devices),
  })).max(200),
}).superRefine((directory, refused) => {
  const earlier = RemoteDirectorySchema.safeParse({ ...directory, format: 3, members: directory.members.map(({ signedIn: _, ...person }) => person) });
  for (const { message, path } of earlier.error?.issues ?? []) refused.addIssue({ code: "custom", message, path });
}).refine(({ members }) => {
  const keys = members.flatMap(({ devices, signedIn }) => [...devices, ...signedIn.map(({ key }) => key)]);
  return new Set(keys).size === keys.length;
}, "A device is listed twice");
export type RemoteEntryDirectory = z.infer<typeof RemoteEntryDirectorySchema>;

/**
 * A computer in the answer to `?entry=1`. `entry`: whether a device may ask it. A device reads a word it doesn't know as "update
 * this app". Both are missing where this person can't use the computer, and from an earlier Zeros.
 */
export const RemoteEntryMachineSchema = RemoteMachineSchema.extend({
  offlineHistory: z.enum(["allowed", "prohibited"]).optional(), entry: z.enum(["ready", "update-first"]).optional(),
}).refine(({ entry, offlineHistory }) => (entry === undefined) === (offlineHistory === undefined), "Both, or neither")
  .refine(({ entry, devices }) => entry === undefined || devices !== null, "This person can't use it");
export const RemoteEntryMachineListSchema = z.strictObject({ machines: z.array(RemoteEntryMachineSchema).max(1000) });

// ── 3. The question to a computer, and its answer ──

/** Signed by the device. `sealKey`: made for this one question, and its other half never leaves the device. */
export const RemoteEntryQuestionSchema = z.strictObject({
  machineId: uuid, hostId: uuid, profileId: uuid, accountId: uuid, deviceKey: RemoteDeviceKeySchema, deviceName: RemoteDeviceNameSchema, sealKey: bytes(32), at,
});
export type RemoteEntryQuestion = z.infer<typeof RemoteEntryQuestionSchema>;
/** What a question is called: the digest of its exact text. */
export const remoteEntryDigest = (question: string): string => toBase64(sha256Hash(utf8Encode(question)));
export const RemoteEntryAskedSchema = z.strictObject({ id: bytes(32) });

/**
 * Signed by the computer. `question`: the digest of the one it answers. `not-let-in`: nobody let this account in there.
 * `asks-there`: each new device needs a code there. `removed-there`: somebody ended this device's access there. `not-listed`: its
 * newest directory doesn't name this device. `device-limit`: it has no room for another one.
 */
export const RemoteEntryAnswerSchema = z.strictObject({
  hostId: uuid, profileId: uuid, question: bytes(32),
  answer: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("entered"), sealed: z.string().regex(/^[A-Za-z0-9_-]+$/).max(REMOTE_ENTRY_LIMITS.sealedLength) }),
    z.strictObject({ state: z.enum(["not-let-in", "asks-there", "removed-there", "not-listed", "device-limit"]) }),
  ]),
});
export type RemoteEntryAnswer = z.infer<typeof RemoteEntryAnswerSchema>;

/** One call for all computers that were asked. */
export const RemoteEntryWaitSchema = z.strictObject({ ids: z.array(bytes(32)).min(1).max(REMOTE_ENTRY_LIMITS.waiting) });
/** `gone`: these questions are over. */
export const RemoteEntryWaitedSchema = z.strictObject({
  answers: z.array(z.strictObject({ id: bytes(32), answer: RemoteSignedTextSchema })).max(REMOTE_ENTRY_LIMITS.waiting),
  gone: z.array(bytes(32)).max(REMOTE_ENTRY_LIMITS.waiting),
});

/** Inside `sealed`: what a device connects with. The version is the Relay's, and stays 4 in this question's first version. */
export const RemoteEntrySealedSchema = z.strictObject({
  version: z.literal(4), environment: z.enum(RELAY_ENVIRONMENTS), roomId: encoded(16),
  hostId: uuid, profileId: uuid, hostKey: RemoteDeviceKeySchema, certificate, controllerId: uuid, session: passSchema, reentry: passSchema,
}).refine(({ roomId, session, reentry }) => session.scope === "session" && reentry.scope === "reentry" && session.roomId === roomId && reentry.roomId === roomId,
  "These passes are for something else");
export type RemoteEntrySealed = z.infer<typeof RemoteEntrySealedSchema>;

const sealedFor = (question: string) =>
  ({ label: "zeros.remote.entry.v1/seal", sealKey: RemoteEntryQuestionSchema.parse(JSON.parse(question)).sealKey, question });
/** For the device that signed exactly this question. Throws for a `sealKey` that can't keep a secret. */
export const sealForEntry = (text: string, question: string): string => sealFor(sealedFor(question), text);
/** Throws for anything that wasn't sealed for this question. */
export const openForEntry = (sealed: string, question: string, secretKey: Uint8Array): string => openFor(sealedFor(question), sealed, secretKey);
