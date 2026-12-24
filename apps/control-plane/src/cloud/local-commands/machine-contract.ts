import { z } from "zod";
import { LocalCommandInputSchema } from "./contract.js";

// The control plane deploys without @zeros/protocol. machine-contract.test.ts keeps this mirror of
// packages/protocol/src/device-commands.ts aligned.

export const DEVICE_COMMANDS_FEATURE = "device-commands-v1";
export const DEVICE_MACHINE_PROOF_CONTEXT = "zeros-device-machine-v1";
export const DEVICE_MACHINE_PLATFORMS = ["darwin", "linux", "win32"] as const;
export const DEVICE_MACHINE_SHELLS = ["posix", "powershell"] as const;
export const DEVICE_MACHINE_LIMITS = { nameChars: 128, listed: 50, challengeSeconds: 120 } as const;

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
/** A one-time value the control plane chose for the machine's next registration (DEVICE_MACHINE_LIMITS.challengeSeconds).
 * The registration proof signs it, so a copied login without the machine key can neither register nor replay an old
 * registration to learn the binding that receives this machine's commands. */
export const DeviceMachineChallengeReplySchema = z.object({ challenge: b64url(32), expiresAt: z.string().datetime() }).strict();
export type DeviceMachineChallengeReply = z.infer<typeof DeviceMachineChallengeReplySchema>;
/** Asked by a paired machine's key alone, before any sign-in: `pass` keeps it serving commands after its sign-in ran out,
 * `end` is its `zeros logout`. A sign-in somebody ended gets no pass. */
export const DEVICE_MACHINE_PASS_PATH = "/v1/cloud-v2/machines/pass";
export const DeviceMachinePassRequestSchema = z.object({ action: z.enum(["pass", "end"]), machineId: uuid, sessionId: z.string().min(1).max(512),
  at: z.string().datetime(), signature: DeviceMachineSignatureSchema }).strict();
export type DeviceMachinePassRequest = z.infer<typeof DeviceMachinePassRequestSchema>;
export const DeviceMachinePassReplySchema = z.object({ pass: z.string().regex(/^zmp_[A-Za-z0-9_-]{43}$/), expiresAt: z.string().datetime(),
  accountId: uuid, serverTime: z.string().datetime(),
  /** The last moment this machine can ask without a new sign-in. */
  renewableUntil: z.string().datetime() }).strict();
export type DeviceMachinePassReply = z.infer<typeof DeviceMachinePassReplySchema>;
export const DEVICE_APPROVAL_VIAS = ["terminal", "app", "always"] as const;
/** A machine's decision on a command addressed to it, signed by its key over the request and its current binding.
 * `approvedVia` is unsigned and only shown. */
export const DeviceMachineClaimRequestSchema = z.object({ decision: z.enum(["approve", "deny"]), signature: DeviceMachineSignatureSchema,
  approvedVia: z.enum(DEVICE_APPROVAL_VIAS).optional() }).strict();
export type DeviceMachineClaimRequest = z.infer<typeof DeviceMachineClaimRequestSchema>;

export const MACHINE_PRESENCE_FEATURE = "machine-presence-v1";
export const MACHINE_CONNECT_FEATURE = "machine-connect-v1";
export const MACHINE_ALWAYS_ALLOW_FEATURE = "machine-always-allow-v1";
/** The approvals list also names requests this app may not answer (`elsewhere`). */
export const APPROVALS_ELSEWHERE_FEATURE = "approvals-elsewhere-v1";
export const DeviceMachineAlwaysAllowRequestSchema = z.object({ on: z.boolean() }).strict();
export type DeviceMachine = { machineId: string; name: string; platform: typeof DEVICE_MACHINE_PLATFORMS[number];
  shell: typeof DEVICE_MACHINE_SHELLS[number]; hardwareHash: string | null; current: boolean; sessionExpiresAt: string | null;
  createdAt: string; lastSeenAt: string | null; online?: boolean; alwaysAllowed?: boolean };

export type DeviceMachineProof =
  /** `challenge`: the control plane's current one for this machine (DeviceMachineChallengeReplySchema). */
  | { action: "register"; userId: string; machineId: string; sessionId: string; requestId: string; name: string; platform: string; shell: string;
      challenge: string }
  | { action: "session"; userId: string; machineId: string; from: string; sessionId: string; requestId: string }
  /** Redeeming a pairing code: proves the key it brings, under the redeeming login. `code` is the normalized body. */
  | { action: "redeem"; userId: string; sessionId: string; code: string; requestId: string; machineKey: string; name: string; platform: string;
      shell: string; hardwareHash: string | null; machineId: string | null }
  /** The person accepted the pairing on the device after comparing codes; names the approver key it was shown and both
   * nonces the code was computed over. */
  | { action: "confirm"; userId: string; pairingId: string; sessionId: string; approverKey: string; approverNonce: string; machineNonce: string }
  /** This machine's decision on one command, under the registration and instance that received it. */
  | { action: "claim"; userId: string; machineId: string; sessionId: string; deviceId: string; registrationId: string; instanceId: string;
      requestId: string; decision: "approve" | "deny" }
  /** Without a sign-in: a pass for its own command routes, or the end of the sign-in it was paired under. */
  | { action: "pass" | "end"; machineId: string; sessionId: string; at: string };

/**
 * The exact bytes a machine key signs. Both sides rebuild them from the fields they hold, never from bytes the other
 * side relayed: a JSON array in a fixed order, so no key order or spacing can change what was signed. A proof names the
 * login (`sessionId`) and the request id, so it is useless to another login, and a session proof names the login it
 * moves from, so it cannot be replayed once the machine has moved on.
 */
export function deviceMachineProofMessage(proof: DeviceMachineProof): Uint8Array {
  const fields = proof.action === "register"
    ? [proof.userId, proof.machineId, proof.sessionId, proof.requestId, proof.name, proof.platform, proof.shell, proof.challenge]
    : proof.action === "session" ? [proof.userId, proof.machineId, proof.from, proof.sessionId, proof.requestId]
    : proof.action === "redeem" ? [proof.userId, proof.sessionId, proof.code, proof.requestId, proof.machineKey, proof.name, proof.platform,
      proof.shell, proof.hardwareHash, proof.machineId]
    : proof.action === "claim" ? [proof.userId, proof.machineId, proof.sessionId, proof.deviceId, proof.registrationId, proof.instanceId,
      proof.requestId, proof.decision]
    : proof.action === "confirm" ? [proof.userId, proof.pairingId, proof.sessionId, proof.approverKey, proof.approverNonce, proof.machineNonce]
    : [proof.machineId, proof.sessionId, proof.at];
  return new TextEncoder().encode(JSON.stringify([DEVICE_MACHINE_PROOF_CONTEXT, proof.action, ...fields]));
}

/** Signature context of every proof an app's approver key gives. Never the machine context: one key cannot stand in
 * for the other. */
export const DEVICE_APPROVER_PROOF_CONTEXT = "zeros-device-approver-v1";
export type DeviceApproverProof =
  /** Issuing a code: proof of possession of the key the app pins into the pairing, from its own registration. */
  | { action: "issue"; userId: string; sessionId: string; deviceId: string; workspaceId: string; chatId: string; approverKey: string;
      approverCommitment: string }
  /** The person accepted the pairing in the app after comparing codes; names the machine key it was shown. The device
   * verifies this itself before it pins the approver key. */
  | { action: "confirm"; userId: string; pairingId: string; workspaceId: string; chatId: string; machineKey: string; approverNonce: string;
      machineNonce: string };
export function deviceApproverProofMessage(proof: DeviceApproverProof): Uint8Array {
  const fields = proof.action === "issue"
    ? [proof.userId, proof.sessionId, proof.deviceId, proof.workspaceId, proof.chatId, proof.approverKey, proof.approverCommitment]
    : [proof.userId, proof.pairingId, proof.workspaceId, proof.chatId, proof.machineKey, proof.approverNonce, proof.machineNonce];
  return new TextEncoder().encode(JSON.stringify([DEVICE_APPROVER_PROOF_CONTEXT, proof.action, ...fields]));
}

/** An approver's decision on one command for a paired machine (device-commands.ts). This server relays and pre-checks
 * it, and holds no approver key, so it can never make one; the machine verifies it against its own request. */
export const DEVICE_APPROVAL_CONTEXT = "zeros-device-command-approval-v1";
export const DEVICE_APPROVAL_INPUT_CONTEXT = "zeros-device-command-input-v1";
export const DEVICE_APPROVAL_DECISIONS = ["approve", "approve_always", "deny"] as const;
export const DEVICE_APPROVAL_LIMITS = { skewMs: 300_000, listed: 20, revocations: 64, defaultTimeoutMs: 60_000 } as const;
export const DeviceApprovalChallengeSchema = b64url(32);
export const DeviceApproverKeyIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
export type DeviceApprovalInput = { command: string; cwd: string | null; timeoutMs: number; description: string | null; reason: string | null;
  extendedTimeoutReason: string | null; platform: string; shell: string };
export function deviceApprovalInput(input: { command: string; cwd?: string | undefined; timeoutMs?: number | undefined; description?: string | undefined;
  reason?: string | undefined; extendedTimeoutReason?: string | undefined }, machine: { platform: string; shell: string }): DeviceApprovalInput {
  return { command: input.command, cwd: input.cwd ?? null, timeoutMs: input.timeoutMs ?? DEVICE_APPROVAL_LIMITS.defaultTimeoutMs,
    description: input.description ?? null, reason: input.reason ?? null, extendedTimeoutReason: input.extendedTimeoutReason ?? null,
    platform: machine.platform, shell: machine.shell };
}
export function deviceApprovalInputMessage(input: DeviceApprovalInput): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([DEVICE_APPROVAL_INPUT_CONTEXT, input.command, input.cwd, input.timeoutMs, input.description,
    input.reason, input.extendedTimeoutReason, input.platform, input.shell]));
}
export type DeviceApproval = { decision: typeof DEVICE_APPROVAL_DECISIONS[number]; userId: string; machineId: string; requestId: string;
  workspaceId: string; chatId: string; inputDigest: string; challenge: string; issuedAt: string };
export function deviceApprovalMessage(approval: DeviceApproval): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([DEVICE_APPROVAL_CONTEXT, approval.decision, approval.userId, approval.machineId,
    approval.requestId, approval.workspaceId, approval.chatId, approval.inputDigest, approval.challenge, approval.issuedAt]));
}
export const DeviceApprovalStatementSchema = z.object({ decision: z.enum(DEVICE_APPROVAL_DECISIONS), issuedAt: z.string().datetime(),
  approverKeyId: DeviceApproverKeyIdSchema, signature: DeviceMachineSignatureSchema }).strict();
export type DeviceApprovalStatement = z.infer<typeof DeviceApprovalStatementSchema>;
export const DeviceCommandReceivedRequestSchema = z.object({ challenge: DeviceApprovalChallengeSchema }).strict();
export type DeviceApprovalView = { requestId: string; workspace: { id: string; name: string; title: string | null }; chat: { id: string; title: string };
  input: z.infer<typeof LocalCommandInputSchema>; machine: { id: string; name: string; platform: typeof DEVICE_MACHINE_PLATFORMS[number];
    shell: typeof DEVICE_MACHINE_SHELLS[number] }; challenge: string; createdAt: string; approvalDeadline: string };
/** What an app that may not answer learns of a waiting request: where it waits, never what it would run. */
export type DeviceApprovalElsewhere = { requestId: string; workspaceId: string; chatId: string; machine: { id: string; name: string }; approvalDeadline: string };

/** Pairing from a Cloud chat (`zeros connect zc-…`): a one-time code, valid for 10 minutes, then a review on both sides. */
export const DEVICE_PAIRING_LIMITS = { ttlSeconds: 600, pendingPerPerson: 3, failedRedeems: 5, codeChars: 26 } as const;
/** 32 letters and digits without l, o, 0 and 1, so a code read aloud or retyped has no look-alikes: 5 bits each. */
export const DEVICE_PAIRING_CODE_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const CODE_BODY = new RegExp(`^zc[${DEVICE_PAIRING_CODE_ALPHABET}]{${DEVICE_PAIRING_LIMITS.codeChars}}$`);
/** The 26-character body of a pairing code as typed (any case, hyphens, spaces), or null. */
export function normalizeDevicePairingCode(value: string): string | null {
  const compact = value.toLowerCase().replace(/[\s-]/g, "");
  return value.length <= 64 && CODE_BODY.test(compact) ? compact.slice(2) : null;
}
/** `zc-` and the body in five groups: zc-xxxxx-xxxxx-xxxxx-xxxxx-xxxxxx. */
export function formatDevicePairingCode(body: string): string {
  return `zc-${[0, 5, 10, 15].map(at => body.slice(at, at + 5)).join("-")}-${body.slice(20)}`;
}
const text = (max: number) => z.string().min(1).max(max).refine(value => [...value].every(character => character.charCodeAt(0) >= 32));
export const DevicePairingCodeSchema = z.string().max(64).refine(value => normalizeDevicePairingCode(value) !== null, "Not a pairing code");
export const DevicePairingStates = ["pending", "redeemed", "confirmed", "cancelled", "expired"] as const;

/**
 * The comparison code is short (30 bits), and the control plane relays both keys, so each side's code must be fixed
 * before the other side's random value is known (commit-reveal). The app commits to its nonce when it issues the code;
 * the device sends its nonce only after it holds that commitment; the app reveals its nonce only after the device's
 * nonce is in. A relay that substitutes a key or pairing id then matches the two codes with chance 2^-30 per attempt.
 */
export const DEVICE_PAIRING_COMMIT_CONTEXT = "zeros-device-pairing-commit-v1";
/** 32 random bytes, unpadded base64url. */
export const DevicePairingNonceSchema = b64url(32);
/** SHA-256 (hex) of devicePairingCommitmentMessage. */
export const DevicePairingCommitmentSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** The bytes the app's commitment hashes: its approver key and its nonce, so a revealed nonce fits one key only. */
export function devicePairingCommitmentMessage(approverKey: string, approverNonce: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([DEVICE_PAIRING_COMMIT_CONTEXT, approverKey, approverNonce]));
}
export const DevicePairingIssueRequestSchema = z.object({ chatId: text(256), approverKey: DeviceMachineKeySchema,
  approverCommitment: DevicePairingCommitmentSchema, signature: DeviceMachineSignatureSchema }).strict();
export type DevicePairingIssueRequest = z.infer<typeof DevicePairingIssueRequestSchema>;
export const DevicePairingRedeemRequestSchema = z.object({
  code: DevicePairingCodeSchema, requestId: uuid, machineKey: DeviceMachineKeySchema, name: DeviceMachineNameSchema,
  platform: z.enum(DEVICE_MACHINE_PLATFORMS), shell: z.enum(DEVICE_MACHINE_SHELLS), hardwareHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  /** An already-paired machine adds this workspace and approver under its identity; null pairs a new machine. */
  machineId: uuid.nullable(), signature: DeviceMachineSignatureSchema,
}).strict();
export type DevicePairingRedeemRequest = z.infer<typeof DevicePairingRedeemRequestSchema>;
export const DevicePairingConfirmRequestSchema = z.object({ signature: DeviceMachineSignatureSchema }).strict();
export type DevicePairingConfirmRequest = z.infer<typeof DevicePairingConfirmRequestSchema>;
/** The device's nonce (after redeem), or the app's revealed nonce (after the device's): each set once. */
export const DevicePairingNonceRequestSchema = z.object({ nonce: DevicePairingNonceSchema }).strict();
export type DevicePairingNonceRequest = z.infer<typeof DevicePairingNonceRequestSchema>;
export type DevicePairingState = typeof DevicePairingStates[number];
