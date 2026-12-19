import { z } from "zod";

// The control plane deploys without @zeros/protocol. machine-contract.test.ts keeps this mirror of
// packages/protocol/src/device-commands.ts aligned.

export const DEVICE_COMMANDS_FEATURE = "device-commands-v1";
export const DEVICE_MACHINE_PROOF_CONTEXT = "zeros-device-machine-v1";
export const DEVICE_MACHINE_PLATFORMS = ["darwin", "linux", "win32"] as const;
export const DEVICE_MACHINE_SHELLS = ["posix", "powershell"] as const;
export const DEVICE_MACHINE_LIMITS = { nameChars: 128, listed: 50 } as const;

const b64url = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil(bytes * 4 / 3)}}$`));
export const DeviceMachineKeySchema = b64url(32);
export const DeviceMachineSignatureSchema = b64url(64);
const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
export const DeviceMachineNameSchema = z.string().min(1).max(DEVICE_MACHINE_LIMITS.nameChars)
  .refine(value => value.trim() === value && [...value].every(character => character.charCodeAt(0) >= 32 && character !== "\u007f"));

export const DeviceMachineRegistrationRequestSchema = z.object({
  requestId: uuid, name: DeviceMachineNameSchema, platform: z.enum(DEVICE_MACHINE_PLATFORMS), shell: z.enum(DEVICE_MACHINE_SHELLS),
  signature: DeviceMachineSignatureSchema,
}).strict();
export type DeviceMachineRegistrationRequest = z.infer<typeof DeviceMachineRegistrationRequestSchema>;
export const DeviceMachineSessionRequestSchema = z.object({ requestId: uuid, from: z.string().min(1).max(512), signature: DeviceMachineSignatureSchema }).strict();
export type DeviceMachineSessionRequest = z.infer<typeof DeviceMachineSessionRequestSchema>;

export type DeviceMachine = { machineId: string; name: string; platform: typeof DEVICE_MACHINE_PLATFORMS[number];
  shell: typeof DEVICE_MACHINE_SHELLS[number]; hardwareHash: string | null; current: boolean; sessionExpiresAt: string | null;
  createdAt: string; lastSeenAt: string | null };

export type DeviceMachineProof =
  | { action: "register"; userId: string; machineId: string; sessionId: string; requestId: string; name: string; platform: string; shell: string }
  | { action: "session"; userId: string; machineId: string; from: string; sessionId: string; requestId: string };

/** The bytes a machine key signed, rebuilt from the fields this server holds (see the protocol module). */
export function deviceMachineProofMessage(proof: DeviceMachineProof): Uint8Array {
  const fields = proof.action === "register"
    ? [proof.userId, proof.machineId, proof.sessionId, proof.requestId, proof.name, proof.platform, proof.shell]
    : [proof.userId, proof.machineId, proof.from, proof.sessionId, proof.requestId];
  return new TextEncoder().encode(JSON.stringify([DEVICE_MACHINE_PROOF_CONTEXT, proof.action, ...fields]));
}
