import { z } from "zod";
import { NotifyUserEventSchema } from "./notify-user";

// A cloud worker requests one command on the initiating user's Mac through the control plane.

export const LOCAL_COMMANDS_FEATURE = "local-commands-v1";
/** Wire v1.3: the worker may send, and a Mac may receive, `reason`. */
export const LOCAL_COMMANDS_REASON_FEATURE = "local-commands-reason-v1";
/** A worker that can offer a paired computer as a target: RunLocalCommand's `device` and ListCommandTargets. It offers
 * them only while its configuration also carries deviceCommands. */
export const DEVICE_COMMANDS_FEATURE = "device-commands-v1";
/** A capable registration uses stream liveness with the fallback interval named by ready. */
export const DEVICE_LIVENESS_FEATURE = "device-liveness-v1";
/** A stream opened with LOCAL_COMMAND_SYNC_HINTS_HEADER may name this in ready: each forwarded change of this Mac's
 * connections then arrives as a `sync` event, so a quiet reopen needs no connections read. */
export const DEVICE_SYNC_HINTS_FEATURE = "device-sync-hints-v1";
/** On the device topic's `topic.subscribed`: the socket proves the Mac live, so it sends no heartbeat POST. */
export const DEVICE_SOCKET_LIVENESS_FEATURE = "device-socket-liveness-v1";
/** The server takes `mayHaveRun` with this Mac's interruption: in `ready` for a stream opened with
 * LOCAL_COMMAND_MAY_HAVE_RUN_HEADER, and on `topic.subscribed`. An older server refuses the whole result for it. */
export const DEVICE_MAY_HAVE_RUN_FEATURE = "device-may-have-run-v1";
export const LOCAL_COMMAND_MAY_HAVE_RUN_HEADER = "X-Zeros-Device-May-Have-Run";
export const LOCAL_COMMAND_SYNC_HINTS_HEADER = "X-Zeros-Device-Sync-Hints";
/** X-Zeros-Client-Features opt-in: Macs rows carry machineId and online. */
export const MAC_MACHINES_FEATURE = "mac-machines-v1";
/** Registration header (ignored by older control planes): this Mac's per-account machine hash. */
export const LOCAL_COMMAND_MACHINE_HEADER = "X-Zeros-Machine-Id";
export const LocalCommandMachineIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** Desktop opt-in header: a stream the server's process lease holds may then name the 30-minute interval in ready,
 * since the lease, not the heartbeat, keeps that Mac reachable. */
export const LOCAL_COMMAND_HELD_HEARTBEAT_HEADER = "X-Zeros-Device-Held-Heartbeat";
const heartbeatIntervalMs = z.union([z.literal(25_000), z.literal(300_000), z.literal(1_800_000)]);
export const LOCAL_COMMAND_LIMITS = {
  commandChars: 16_384, cwdChars: 4096, textChars: 1000, reasonChars: 280, macChars: 128,
  defaultTimeoutMs: 60_000, timeoutMs: 120_000, extendedTimeoutMs: 1_800_000,
  /** Waiting for the person's decision, on top of the command's own timeout. */
  approvalMs: 120_000,
  /** Waking a workspace for an approved command. */
  wakeMs: 300_000,
  /** The Mac caps each stream at 1 MiB of UTF-8. */
  streamChars: 1_048_576,
  /** Formatted output above this is saved in the VM and the tool returns its path. */
  inlineChars: 32_000,
} as const;

/** Approval expiry is not denial; a command that never starts is failed, not completed. */
export const LOCAL_COMMAND_OUTCOMES = ["completed", "failed", "denied", "approval_timed_out", "command_timed_out", "mac_not_connected", "no_target", "disabled", "cancelled", "interrupted"] as const;
export type LocalCommandOutcome = typeof LOCAL_COMMAND_OUTCOMES[number];
/** An erased receipt retains this closed start-failure reason in error. */
export const LOCAL_COMMAND_FAILURE_REASONS = ["cwd_not_found", "spawn_failed"] as const;
/** Why a command for another workspace never ran; only a worker with WORKSPACE_COMMANDS_FEATURE receives one. */
export const WORKSPACE_COMMAND_FAILURE_REASONS = ["workspace_not_found", "workspace_ambiguous", "workspace_outdated", "workspace_not_started", "no_approver"] as const;

const text = (max: number) => z.string().min(1).max(max).refine(value => !value.includes("\u0000") && value.trim().length > 0);
export const LocalCommandInputSchema = z.object({
  command: text(LOCAL_COMMAND_LIMITS.commandChars),
  cwd: text(LOCAL_COMMAND_LIMITS.cwdChars).optional(),
  description: text(LOCAL_COMMAND_LIMITS.textChars).optional(),
  /** Why this needs the person's Mac instead of the cloud VM; sent only when the receiving Mac supports reason. */
  reason: z.string().max(LOCAL_COMMAND_LIMITS.reasonChars + 64).refine(value => !/[\u0000-\u001f\u007f]/.test(value) && value.trim().length > 0 && value.trim().length <= LOCAL_COMMAND_LIMITS.reasonChars).optional(),
  timeoutMs: z.number().int().min(1).max(LOCAL_COMMAND_LIMITS.extendedTimeoutMs).optional(),
  extendedTimeoutReason: text(LOCAL_COMMAND_LIMITS.textChars).optional(),
  /** Another connected Mac of the same person, by its name. */
  mac: text(LOCAL_COMMAND_LIMITS.macChars).optional(),
  /** A computer the person paired with this workspace (`zeros connect`), by its name; never with `mac`. A control plane
   * accepts it only with device commands on (CLOUD_V2_DEVICE_COMMANDS), and only a worker so configured sends it. */
  device: text(LOCAL_COMMAND_LIMITS.macChars).optional(),
  /** Another Cloud workspace of the same person, by its name ("w-9") or title (WORKSPACE_COMMANDS_FEATURE). */
  workspace: text(LOCAL_COMMAND_LIMITS.macChars).optional(),
}).strict().refine(value => value.timeoutMs === undefined || value.timeoutMs <= LOCAL_COMMAND_LIMITS.timeoutMs || value.extendedTimeoutReason !== undefined,
  { message: "A timeout above 120 s needs extendedTimeoutReason.", path: ["extendedTimeoutReason"] })
  .refine(value => value.mac === undefined || value.device === undefined, { message: "Name a Mac or a device, not both.", path: ["device"] })
  .refine(value => value.workspace === undefined || value.mac === undefined && value.device === undefined,
    { message: "Name a workspace, a Mac or a device, not several.", path: ["workspace"] });
export type LocalCommandInput = z.infer<typeof LocalCommandInputSchema>;
/** How long a worker waits for a request to end: the answer, waking, the command's own limit and what settling takes. */
export const localCommandWaitMs = (input: Pick<LocalCommandInput, "workspace" | "timeoutMs">): number => LOCAL_COMMAND_LIMITS.approvalMs
  + (input.workspace === undefined ? 0 : LOCAL_COMMAND_LIMITS.wakeMs) + (input.timeoutMs ?? LOCAL_COMMAND_LIMITS.defaultTimeoutMs) + 30_000;

const bytes = (value: string) => new TextEncoder().encode(value).length;
const stream = z.string().max(LOCAL_COMMAND_LIMITS.streamChars).refine(value => bytes(value) <= LOCAL_COMMAND_LIMITS.streamChars, "Stream exceeds 1 MiB");
const MAC_OUTCOMES = ["completed", "failed", "denied", "approval_timed_out", "command_timed_out", "cancelled", "interrupted"] as const;
const resultFields = {
  code: z.number().int().nullable().optional(),
  stdout: stream.optional(),
  stderr: stream.optional(),
  /** The directory the command ran in, as resolved on the Mac. */
  cwd: z.string().max(LOCAL_COMMAND_LIMITS.cwdChars).optional(),
  timedOut: z.boolean().optional(),
  denied: z.boolean().optional(),
  stdoutTruncated: z.boolean().optional(),
  stderrTruncated: z.boolean().optional(),
  error: z.string().max(LOCAL_COMMAND_LIMITS.textChars).optional(),
  /** `interrupted` only: true when the computer may have started the command before it restarted (its journal said
   * running), false when it never started it (approved). A Mac sends it only to a server that names DEVICE_MAY_HAVE_RUN_FEATURE. */
  mayHaveRun: z.boolean().optional(),
};
const mayHaveRunRule = (value: { outcome: string; mayHaveRun?: boolean }) => value.mayHaveRun === undefined || value.outcome === "interrupted";
const mayHaveRunMessage = { message: "mayHaveRun belongs to interrupted only.", path: ["mayHaveRun"] };
const failedFor = (reasons: readonly string[]) => (value: { outcome: string; error?: string; code?: number | null }) =>
  value.outcome !== "failed" || (reasons.includes(value.error ?? "") && value.code === undefined);
const failedRule = failedFor(LOCAL_COMMAND_FAILURE_REASONS);
const failedMessage = { message: "A failed command carries a closed reason and no code.", path: ["error"] };

export const LocalCommandResultSchema = z.object({
  outcome: z.enum(LOCAL_COMMAND_OUTCOMES),
  ...resultFields,
  /** The Mac's name, for the transcript. */
  mac: z.string().max(LOCAL_COMMAND_LIMITS.macChars).optional(),
  /** Recovery hint: the latest sender's eligible Macs, by name only. */
  connectedMacs: z.array(z.object({ name: z.string().min(1).max(LOCAL_COMMAND_LIMITS.macChars), isDefault: z.boolean() }).strict()).max(20).optional(),
  /** `workspace_ambiguous` only: the workspaces the name fits. */
  workspaces: z.array(z.string().min(1).max(256)).max(20).optional(),
}).strict().refine(failedFor([...LOCAL_COMMAND_FAILURE_REASONS, ...WORKSPACE_COMMAND_FAILURE_REASONS]), failedMessage).refine(mayHaveRunRule, mayHaveRunMessage)
  .refine(value => value.connectedMacs === undefined || value.outcome === "no_target" || value.outcome === "mac_not_connected",
    { message: "connectedMacs belongs to no_target and mac_not_connected only.", path: ["connectedMacs"] })
  .refine(value => value.workspaces === undefined || value.error === "workspace_ambiguous", { message: "workspaces belongs to workspace_ambiguous only.", path: ["workspaces"] });
export type LocalCommandResult = z.infer<typeof LocalCommandResultSchema>;

/** What a Mac reports for its own run: no Mac name, no hints, only its outcomes. */
export const LocalCommandMacResultSchema = z.object({ outcome: z.enum(MAC_OUTCOMES), ...resultFields }).strict().refine(failedRule, failedMessage)
  .refine(mayHaveRunRule, mayHaveRunMessage);
export type LocalCommandMacResult = z.infer<typeof LocalCommandMacResultSchema>;

const uuid = z.string().uuid();
const iso = z.string().datetime();
const id = z.string().min(1).max(256).refine(value => !/[\u0000-\u001f]/.test(value));
const deviceName = z.string().min(1).max(LOCAL_COMMAND_LIMITS.macChars).refine(value => value.trim() === value && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value));
const capabilities = z.union([z.tuple([z.literal(LOCAL_COMMANDS_FEATURE)]),
  z.tuple([z.literal(LOCAL_COMMANDS_FEATURE), z.literal(LOCAL_COMMANDS_REASON_FEATURE)]),
  z.tuple([z.literal(LOCAL_COMMANDS_FEATURE), z.literal(LOCAL_COMMANDS_REASON_FEATURE), z.literal(DEVICE_LIVENESS_FEATURE)])]);

export const LocalCommandReceiptSchema = z.object({
  requestId: uuid, state: z.enum(["pending", "claimed", "terminal"]), approvalDeadline: iso, runDeadline: iso.nullable(),
  mac: z.string().max(LOCAL_COMMAND_LIMITS.macChars).nullable(), result: LocalCommandResultSchema.nullable(), outputAvailable: z.boolean(),
}).strict();
export type LocalCommandReceipt = z.infer<typeof LocalCommandReceiptSchema>;
export const LocalCommandWorkerCreateSchema = z.object({ requestId: uuid, chatId: id, executionId: id, input: LocalCommandInputSchema }).strict();
export const LocalCommandRetireSenderSchema = z.object({ chatId: id, executionId: id }).strict();

export const LocalCommandPresenceSchema = z.object({ presenceRequired: z.boolean(), reachableUntil: iso.nullable() }).strict();
export type LocalCommandPresence = z.infer<typeof LocalCommandPresenceSchema>;
export const LocalCommandDeviceSchema = z.object({ deviceId: uuid, registrationId: uuid, instanceId: uuid, name: deviceName, capabilities }).strict();
export type LocalCommandDevice = z.infer<typeof LocalCommandDeviceSchema>;
export const LocalCommandRegistrationRequestSchema = z.object({ requestId: uuid, name: deviceName, capabilities }).strict();
export const LocalCommandRegistrationReplySchema = z.object({ device: LocalCommandDeviceSchema, presence: LocalCommandPresenceSchema, heartbeatIntervalMs }).strict();
export const LocalCommandMacSchema = z.object({ deviceId: uuid, name: deviceName, connected: z.boolean(), active: z.boolean(), reachable: z.boolean(), expiresAt: iso.nullable(),
  /** Optional for older backends: the Mac is mirroring the workspace. */
  syncing: z.boolean().optional(),
  /** Sent only when the client requests X-Zeros-Sync-Wanted: 1. */
  syncWanted: z.boolean().optional(),
  /** Sent only on the Macs list to a client declaring mac-machines-v1; null from a desktop that predates it. */
  machineId: LocalCommandMachineIdSchema.nullable().optional(),
  /** Same opt-in: that registration's app holds a live device stream now. */
  online: z.boolean().optional() }).strict();
export type LocalCommandMac = z.infer<typeof LocalCommandMacSchema>;
export const LocalCommandMacsReplySchema = z.object({ macs: z.array(LocalCommandMacSchema).max(20) }).strict();
export const LocalCommandConnectReplySchema = z.object({ mac: LocalCommandMacSchema, presence: LocalCommandPresenceSchema }).strict();
export const LocalCommandDisconnectReplySchema = z.object({ mac: LocalCommandMacSchema }).strict();
/** The device sync update returns the updated Mac row. */
export const WorkspaceSyncFlagReplySchema = z.object({ mac: LocalCommandMacSchema }).strict();

const workspaceLabel = z.object({ id: uuid, name: z.string().max(120), title: z.string().max(120).nullable() }).strict();
const chatLabel = z.object({ id, title: z.string().max(4096) }).strict();
/** A paired machine's request only: an approver's signed decision as the control plane stored it (device-commands.ts says
 * what is signed). The machine verifies it against the request it holds and its own challenge; the control plane's own
 * check of it grants nothing. */
export const LocalCommandApprovalStatementSchema = z.object({ decision: z.enum(["approve", "approve_always", "deny"]), issuedAt: iso,
  approverKeyId: z.string().regex(/^[0-9a-f]{64}$/), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).strict();
export type LocalCommandApprovalStatement = z.infer<typeof LocalCommandApprovalStatementSchema>;
export const LocalCommandPendingNoticeSchema = z.object({
  requestId: uuid, state: z.enum(["pending", "claimed"]), workspace: workspaceLabel, chat: chatLabel, input: LocalCommandInputSchema,
  mac: deviceName, defaultMac: deviceName.nullable(), isDefaultTarget: z.boolean(), createdAt: iso, approvalDeadline: iso, runDeadline: iso.nullable(),
  /** A paired machine's request, once an approver decided it; never on a Mac's. */
  approval: LocalCommandApprovalStatementSchema.optional(),
}).strict();
export type LocalCommandPendingNotice = z.infer<typeof LocalCommandPendingNoticeSchema>;
export const LocalCommandTerminalNoticeSchema = z.object({ requestId: uuid, state: z.literal("terminal"), outcome: z.enum(LOCAL_COMMAND_OUTCOMES) }).strict();
/** Notices never carry a result or output. */
export const LocalCommandNoticeSchema = z.union([LocalCommandPendingNoticeSchema, LocalCommandTerminalNoticeSchema]);
export type LocalCommandNotice = z.infer<typeof LocalCommandNoticeSchema>;
export const LocalCommandClaimSchema = z.object({ decision: z.enum(["approve", "deny"]) }).strict();
export const LocalCommandResultBodySchema = z.object({ result: LocalCommandMacResultSchema }).strict();
export const LocalCommandResultReplySchema = z.object({ outcome: z.enum(LOCAL_COMMAND_OUTCOMES) }).strict();

/** Account-level device channel events, by exact SSE event name. */
export const LocalCommandEventSchemas = {
  ready: z.object({ deviceId: uuid, registrationId: uuid, instanceId: uuid, presence: LocalCommandPresenceSchema, heartbeatIntervalMs,
    features: z.array(z.enum([DEVICE_LIVENESS_FEATURE, DEVICE_SYNC_HINTS_FEATURE, DEVICE_MAY_HAVE_RUN_FEATURE])).max(3).refine(features => new Set(features).size === features.length).optional() }).strict(),
  presence: LocalCommandPresenceSchema,
  sync: z.object({}).strict(),
  request: LocalCommandNoticeSchema,
  heartbeat: z.object({ at: iso, presence: LocalCommandPresenceSchema }).strict(),
  revoked: z.object({ code: z.enum(["session_revoked", "device_registration_changed"]) }).strict(),
  /** Notification delivery shares the account-level device stream. */
  notify: NotifyUserEventSchema,
  /** Sent just before the server ends the stream cleanly, naming why: a deploy's drain or the token's end. The Mac
   * reopens as for any clean end; older Macs skip the unknown event. */
  ending: z.object({ reason: z.enum(["deploy_drain", "token_end"]) }).strict(),
  /** To a paired machine only: its person wants it to ask each time, which it reads and confirms by its own route. */
  "ask-each-time": z.object({}).strict(),
  /** To its person's apps: the commands of paired machines that wait for an answer changed, which they read again. */
  approvals: z.object({}).strict(),
} as const;

export const LocalCommandOrganizationSettingSchema = z.object({ localCommandsEnabled: z.boolean() }).strict();

/** Device routes except registration, and desktop prompt sends, carry this identity. */
export const LOCAL_COMMAND_DEVICE_HEADERS = { deviceId: "X-Zeros-Device-Id", registrationId: "X-Zeros-Device-Registration", instanceId: "X-Zeros-Device-Instance" } as const;

/** ListCommandTargets: what this chat's latest sender can run commands on, as the control plane sees it now. */
export const LocalCommandTargetsRequestSchema = z.object({ chatId: id, contextId: uuid.optional() }).strict();
export const LocalCommandTargetSchema = z.object({ kind: z.enum(["mac", "device"]), name: deviceName,
  platform: z.enum(["darwin", "linux", "win32"]), shell: z.enum(["posix", "powershell"]), reachable: z.boolean(), isDefault: z.boolean() }).strict();
/** Listed only for a worker with WORKSPACE_COMMANDS_FEATURE. A sleeping one wakes for an approved command. */
export const WorkspaceCommandTargetSchema = z.object({ kind: z.literal("workspace"), name: z.string().min(1).max(LOCAL_COMMAND_LIMITS.macChars),
  title: z.string().max(LOCAL_COMMAND_LIMITS.macChars).nullable(), state: z.enum(["running", "sleeping"]) }).strict();
export const LocalCommandTargetsReplySchema = z.object({ targets: z.array(z.union([LocalCommandTargetSchema, WorkspaceCommandTargetSchema])).max(40) }).strict();
export type LocalCommandTarget = z.infer<typeof LocalCommandTargetSchema>;
export type WorkspaceCommandTarget = z.infer<typeof WorkspaceCommandTargetSchema>;
export type CommandTarget = LocalCommandTarget | WorkspaceCommandTarget;
