import { z } from "zod";

// A paired machine (a CLI on Linux, Windows or a Mac) and the proofs its key gives the control plane. The control plane
// deploys without @zeros/protocol: cloud/local-commands/machine-contract.ts mirrors this module, held by a parity test.

/** A machine registration that receives agent commands through its machine key, not through a desktop app. */
export const DEVICE_COMMANDS_FEATURE = "device-commands-v1";
/** Signature context of every proof a machine key gives. */
export const DEVICE_MACHINE_PROOF_CONTEXT = "zeros-device-machine-v1";
export const DEVICE_MACHINE_PLATFORMS = ["darwin", "linux", "win32"] as const;
export const DEVICE_MACHINE_SHELLS = ["posix", "powershell"] as const;
export const DEVICE_MACHINE_LIMITS = { nameChars: 128, listed: 50 } as const;

const b64url = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil(bytes * 4 / 3)}}$`));
/** Raw Ed25519 public key, unpadded base64url. */
export const DeviceMachineKeySchema = b64url(32);
export const DeviceMachineSignatureSchema = b64url(64);
const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const iso = z.string().datetime();
export const DeviceMachineNameSchema = z.string().min(1).max(DEVICE_MACHINE_LIMITS.nameChars)
  .refine(value => value.trim() === value && [...value].every(character => character.charCodeAt(0) >= 32 && character !== "\u007f"));

/** The registration a paired machine holds for commands; the same capabilities a current Mac registers. */
export const DeviceMachineRegistrationRequestSchema = z.object({
  requestId: uuid, name: DeviceMachineNameSchema, platform: z.enum(DEVICE_MACHINE_PLATFORMS), shell: z.enum(DEVICE_MACHINE_SHELLS),
  signature: DeviceMachineSignatureSchema,
}).strict();
export type DeviceMachineRegistrationRequest = z.infer<typeof DeviceMachineRegistrationRequestSchema>;

/** Moves the machine to the caller's login (`zeros login` again), proving the key; `from` is the login it is bound to now. */
export const DeviceMachineSessionRequestSchema = z.object({ requestId: uuid, from: z.string().min(1).max(512), signature: DeviceMachineSignatureSchema }).strict();
export type DeviceMachineSessionRequest = z.infer<typeof DeviceMachineSessionRequestSchema>;

export const DeviceMachineSchema = z.object({
  machineId: uuid, name: DeviceMachineNameSchema, platform: z.enum(DEVICE_MACHINE_PLATFORMS), shell: z.enum(DEVICE_MACHINE_SHELLS),
  /** Grouping only: the same per-account hash a Mac app sends as its machine id, or null. */
  hardwareHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  /** True when the machine is bound to the login that asked. */
  current: z.boolean(),
  sessionExpiresAt: iso.nullable(), createdAt: iso, lastSeenAt: iso.nullable(),
}).strict();
export type DeviceMachine = z.infer<typeof DeviceMachineSchema>;
export const DeviceMachinesReplySchema = z.object({ machines: z.array(DeviceMachineSchema).max(DEVICE_MACHINE_LIMITS.listed) }).strict();
export const DeviceMachineSessionReplySchema = z.object({ machine: DeviceMachineSchema }).strict();

export type DeviceMachineProof =
  | { action: "register"; userId: string; machineId: string; sessionId: string; requestId: string; name: string; platform: string; shell: string }
  | { action: "session"; userId: string; machineId: string; from: string; sessionId: string; requestId: string };

/**
 * The exact bytes a machine key signs. Both sides rebuild them from the fields they hold, never from bytes the other
 * side relayed: a JSON array in a fixed order, so no key order or spacing can change what was signed. A proof names the
 * login (`sessionId`) and the request id, so it is useless to another login, and a session proof names the login it
 * moves from, so it cannot be replayed once the machine has moved on.
 */
export function deviceMachineProofMessage(proof: DeviceMachineProof): Uint8Array {
  const fields = proof.action === "register"
    ? [proof.userId, proof.machineId, proof.sessionId, proof.requestId, proof.name, proof.platform, proof.shell]
    : [proof.userId, proof.machineId, proof.from, proof.sessionId, proof.requestId];
  return new TextEncoder().encode(JSON.stringify([DEVICE_MACHINE_PROOF_CONTEXT, proof.action, ...fields]));
}
