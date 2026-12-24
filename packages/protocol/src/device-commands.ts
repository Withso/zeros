import { z } from "zod";
import { LocalCommandApprovalStatementSchema, LocalCommandInputSchema } from "./local-commands";
import { WorkspaceCommandApprovalViewSchema } from "./workspace-commands";
import { remoteComparisonCode, type RemoteCryptoSuite } from "./remote-pairing";

// A paired machine (a CLI on Linux, Windows or a Mac) and the proofs its key gives the control plane. The control plane
// deploys without @zeros/protocol: cloud/local-commands/machine-contract.ts mirrors this module, held by a parity test.

/** A machine registration that receives agent commands through its machine key, not through a desktop app. */
export const DEVICE_COMMANDS_FEATURE = "device-commands-v1";
/** Signature context of every proof a machine key gives. */
export const DEVICE_MACHINE_PROOF_CONTEXT = "zeros-device-machine-v1";
export const DEVICE_MACHINE_PLATFORMS = ["darwin", "linux", "win32"] as const;
export const DEVICE_MACHINE_SHELLS = ["posix", "powershell"] as const;
export const DEVICE_MACHINE_LIMITS = { nameChars: 128, listed: 50, challengeSeconds: 120 } as const;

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
/** Who decided a paired machine's command: its terminal, an approver's signed statement, or its Always allow. Display only. */
export const DEVICE_APPROVAL_VIAS = ["terminal", "app", "always"] as const;
/** A machine's decision on a command addressed to it, signed by its key over the request and its current binding.
 * `approvedVia` is unsigned and only shown. */
export const DeviceMachineClaimRequestSchema = z.object({ decision: z.enum(["approve", "deny"]), signature: DeviceMachineSignatureSchema,
  approvedVia: z.enum(DEVICE_APPROVAL_VIAS).optional() }).strict();
export type DeviceMachineClaimRequest = z.infer<typeof DeviceMachineClaimRequestSchema>;

/** X-Zeros-Client-Features opt-in: paired machines carry `online`. */
export const MACHINE_PRESENCE_FEATURE = "machine-presence-v1";
export const MACHINE_CONNECT_FEATURE = "machine-connect-v1";
/** X-Zeros-Client-Features opt-in: paired machines carry `alwaysAllowed`. */
export const MACHINE_ALWAYS_ALLOW_FEATURE = "machine-always-allow-v1";
/** The approvals list also names requests this app may not answer (`elsewhere`). */
export const APPROVALS_ELSEWHERE_FEATURE = "approvals-elsewhere-v1";
/** A paired machine says whether its Always allow is on for any workspace; the answer, whether its person asked it to ask each time. */
export const DeviceMachineAlwaysAllowRequestSchema = z.object({ on: z.boolean() }).strict();
export const DeviceMachineAlwaysAllowReplySchema = z.object({ askEachTime: z.boolean() }).strict();
export const DeviceMachineSchema = z.object({
  machineId: uuid, name: DeviceMachineNameSchema, platform: z.enum(DEVICE_MACHINE_PLATFORMS), shell: z.enum(DEVICE_MACHINE_SHELLS),
  /** Grouping only: the same per-account hash a Mac app sends as its machine id, or null. */
  hardwareHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  /** True when the machine is bound to the login that asked. */
  current: z.boolean(),
  sessionExpiresAt: iso.nullable(), createdAt: iso, lastSeenAt: iso.nullable(),
  /** Only for a client that names MACHINE_PRESENCE_FEATURE: an older `zeros` refuses fields it doesn't know. */
  online: z.boolean().optional(),
  /** What the machine last said. Only for a client that names MACHINE_ALWAYS_ALLOW_FEATURE. */
  alwaysAllowed: z.boolean().optional(),
}).strict();
export type DeviceMachine = z.infer<typeof DeviceMachineSchema>;
export const DeviceMachinesReplySchema = z.object({ machines: z.array(DeviceMachineSchema).max(DEVICE_MACHINE_LIMITS.listed) }).strict();
export const DeviceMachineSessionReplySchema = z.object({ machine: DeviceMachineSchema }).strict();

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

/**
 * An approver's decision on one command for a paired machine (the Zeros app, or the Dev-only CLI approver), signed by
 * an approver key the machine pinned at pairing. The control plane relays and pre-checks it but can never make one: it
 * holds no approver key, and the statement names the machine's own fresh challenge for that request and a digest of
 * the exact input the approver showed. The machine rebuilds both messages from the request it holds and will run.
 */
export const DEVICE_APPROVAL_CONTEXT = "zeros-device-command-approval-v1";
/** The input digest's own context, so an input digest is never a valid message of another kind. */
export const DEVICE_APPROVAL_INPUT_CONTEXT = "zeros-device-command-input-v1";
export const DEVICE_APPROVAL_DECISIONS = ["approve", "approve_always", "deny"] as const;
/** `skewMs`: how far `issuedAt` may sit before the request's creation or after its approval deadline. */
export const DEVICE_APPROVAL_LIMITS = { skewMs: 300_000, listed: 20, revocations: 64, defaultTimeoutMs: 60_000 } as const;
/** 32 random bytes the machine makes for one request when it first sees it, journaled with it. */
export const DeviceApprovalChallengeSchema = b64url(32);
/** SHA-256 (hex) of an approver's raw public key. */
export const DeviceApproverKeyIdSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Every field the digest covers. An approver shows each of them in full; a machine takes each from what it will run. */
export type DeviceApprovalInput = { command: string; cwd: string | null; timeoutMs: number; description: string | null; reason: string | null;
  extendedTimeoutReason: string | null; platform: string; shell: string };
export function deviceApprovalInput(input: { command: string; cwd?: string | undefined; timeoutMs?: number | undefined; description?: string | undefined;
  reason?: string | undefined; extendedTimeoutReason?: string | undefined }, machine: { platform: string; shell: string }): DeviceApprovalInput {
  return { command: input.command, cwd: input.cwd ?? null, timeoutMs: input.timeoutMs ?? DEVICE_APPROVAL_LIMITS.defaultTimeoutMs,
    description: input.description ?? null, reason: input.reason ?? null, extendedTimeoutReason: input.extendedTimeoutReason ?? null,
    platform: machine.platform, shell: machine.shell };
}
/** The bytes whose SHA-256 (hex) is a statement's `inputDigest`. */
export function deviceApprovalInputMessage(input: DeviceApprovalInput): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([DEVICE_APPROVAL_INPUT_CONTEXT, input.command, input.cwd, input.timeoutMs, input.description,
    input.reason, input.extendedTimeoutReason, input.platform, input.shell]));
}
export type DeviceApproval = { decision: typeof DEVICE_APPROVAL_DECISIONS[number]; userId: string; machineId: string; requestId: string;
  workspaceId: string; chatId: string; inputDigest: string; challenge: string; issuedAt: string };
/** The exact bytes an approver key signs: a JSON array in a fixed order, rebuilt by each side from its own fields. */
export function deviceApprovalMessage(approval: DeviceApproval): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([DEVICE_APPROVAL_CONTEXT, approval.decision, approval.userId, approval.machineId,
    approval.requestId, approval.workspaceId, approval.chatId, approval.inputDigest, approval.challenge, approval.issuedAt]));
}
/** What an approver sends and the machine receives on its notice: never the digest or the challenge, which each side
 * computes or holds itself. */
export const DeviceApprovalStatementSchema = LocalCommandApprovalStatementSchema;
export type DeviceApprovalStatement = z.infer<typeof DeviceApprovalStatementSchema>;
/** A paired machine's `received`: its challenge for the request, set once. */
export const DeviceCommandReceivedRequestSchema = z.object({ challenge: DeviceApprovalChallengeSchema }).strict();
/** One request an approver may decide: what it shows in full and signs over. */
export const DeviceApprovalViewSchema = z.object({
  requestId: uuid, workspace: z.object({ id: uuid, name: z.string().max(120), title: z.string().max(120).nullable() }).strict(),
  chat: z.object({ id: z.string().min(1).max(256), title: z.string().max(4096) }).strict(), input: LocalCommandInputSchema,
  machine: z.object({ id: uuid, name: DeviceMachineNameSchema, platform: z.enum(DEVICE_MACHINE_PLATFORMS), shell: z.enum(DEVICE_MACHINE_SHELLS) }).strict(),
  challenge: DeviceApprovalChallengeSchema, createdAt: iso, approvalDeadline: iso,
}).strict();
export type DeviceApprovalView = z.infer<typeof DeviceApprovalViewSchema>;
/** What an app that may not answer learns of a waiting request: where it waits, never what it would run. */
export const DeviceApprovalElsewhereSchema = z.object({ requestId: uuid, workspaceId: uuid, chatId: z.string().min(1).max(256),
  machine: z.object({ id: uuid, name: DeviceMachineNameSchema }).strict(), approvalDeadline: iso }).strict();
export type DeviceApprovalElsewhere = z.infer<typeof DeviceApprovalElsewhereSchema>;
/** `elsewhere`: only for a client that names APPROVALS_ELSEWHERE_FEATURE, from a server that knows it. */
export const DeviceApprovalsReplySchema = z.object({ approvals: z.array(DeviceApprovalViewSchema).max(DEVICE_APPROVAL_LIMITS.listed),
  elsewhere: z.array(DeviceApprovalElsewhereSchema).max(DEVICE_APPROVAL_LIMITS.listed).optional(),
  /** Commands for another workspace: only for an app that registered with WORKSPACE_COMMAND_APPROVALS_FEATURE. */
  workspaces: z.array(WorkspaceCommandApprovalViewSchema).max(DEVICE_APPROVAL_LIMITS.listed).optional() }).strict();
/** The person's approver keys that were revoked. A machine only removes these pins; nothing here can add one. */
export const DeviceApproverRevocationsReplySchema = z.object({ revoked: z.array(DeviceApproverKeyIdSchema).max(DEVICE_APPROVAL_LIMITS.revocations) }).strict();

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

export const DevicePairingIssueReplySchema = z.object({ pairingId: uuid, code: z.string(), expiresAt: iso }).strict();
/** What the redeeming device reads: the approver key and the app's commitment; its own nonce once sent; the app's
 * nonce once revealed; and, once both sides confirmed, the app's signature it verifies before pinning, and the machine id. */
export const DevicePairingDeviceViewSchema = z.object({ pairingId: uuid, state: z.enum(DevicePairingStates),
  workspace: z.object({ id: uuid, name: z.string().max(200) }).strict(), chatId: z.string(), approverKey: DeviceMachineKeySchema,
  approverCommitment: DevicePairingCommitmentSchema, machineNonce: DevicePairingNonceSchema.nullable(), approverNonce: DevicePairingNonceSchema.nullable(),
  expiresAt: iso, deviceConfirmed: z.boolean(), appSignature: DeviceMachineSignatureSchema.nullable(), machineId: uuid.nullable() }).strict();
/** What the issuing app reads: the machine it was redeemed by and its nonce, to reveal its own, compare and confirm. */
export const DevicePairingAppViewSchema = z.object({ pairingId: uuid, state: z.enum(DevicePairingStates), chatId: z.string(), expiresAt: iso,
  machine: z.object({ key: DeviceMachineKeySchema, name: DeviceMachineNameSchema, platform: z.enum(DEVICE_MACHINE_PLATFORMS),
    shell: z.enum(DEVICE_MACHINE_SHELLS), hardwareHash: z.string().nullable() }).strict().nullable(),
  machineNonce: DevicePairingNonceSchema.nullable(), approverNonce: DevicePairingNonceSchema.nullable(),
  deviceConfirmed: z.boolean(), appConfirmed: z.boolean(), machineId: uuid.nullable() }).strict();

/** What the redeeming device shows before its person agrees. A route of its own: an older `zeros` refuses new fields in the view. */
export const DevicePairingAboutSchema = z.object({ account: z.string(), organization: z.string() }).strict();
/** The person's paired computers a workspace may ask for commands until `expiresAt`, which each use moves. */
export const WorkspaceMachinesReplySchema = z.object({ machines: z.array(z.object({ machineId: uuid, name: DeviceMachineNameSchema,
  platform: z.enum(DEVICE_MACHINE_PLATFORMS), reachable: z.boolean(),
  /** Absent where it isn't connected here. */
  expiresAt: iso.optional(),
  /** Only for a client that names MACHINE_CONNECT_FEATURE, which also gets the person's paired computers that aren't connected here. */
  connected: z.boolean().optional() }).strict()).max(DEVICE_MACHINE_LIMITS.listed) }).strict();
export const WorkspaceMachineConnectReplySchema = z.object({ expiresAt: iso }).strict();
export type WorkspaceMachine = z.infer<typeof WorkspaceMachinesReplySchema>["machines"][number];

/** What both sides of a device pairing compare: the pairing, both public keys and both nonces, in a fixed order. */
export type DevicePairingTranscript = { pairingId: string; approverKey: string; machineKey: string; approverNonce: string; machineNonce: string };
export function devicePairingTranscript(t: DevicePairingTranscript): string {
  return JSON.stringify(["zeros-device-pairing-v2", t.pairingId, t.approverKey, t.machineKey, t.approverNonce, t.machineNonce]);
}
/** The six-character comparison code the app and the device each show (remoteComparisonCode over the transcript). */
export function devicePairingComparisonCode(crypto: Pick<RemoteCryptoSuite, "sha256">, t: DevicePairingTranscript): string {
  return remoteComparisonCode({ sha256: crypto.sha256, verify: () => false }, devicePairingTranscript(t), t.pairingId);
}
