// What a paired computer accepts in place of a `y` at its own terminal: an approver's signed statement (the Zeros app,
// or the Dev approver), and this computer's own Always allow. Dev previews only.
//
// The control plane relays statements but cannot make one: it holds no approver key. So this computer trusts only the
// approver keys it pinned at pairing (after the person compared codes), and checks each statement against what it holds
// itself, never against bytes the server relayed:
// - the signature, over the message rebuilt here from this computer's machine id, the request it holds, the digest of the
//   exact input it would run, and the random challenge it made for that request and journaled;
// - `issuedAt`, on this computer's clock, inside the request's life (DEVICE_APPROVAL_LIMITS.skewMs either side).
// A server notice of a revoked key only removes that pin; nothing a server sends adds or replaces one. A deny needs no
// signature: refusing is always safe.
import { createHash, createPublicKey, verify } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  DEVICE_APPROVAL_LIMITS, DeviceApprovalStatementSchema, DeviceApproverKeyIdSchema, deviceApprovalInput, deviceApprovalInputMessage, deviceApprovalMessage,
  type DeviceApprovalStatement,
} from "@zeros/protocol/device-commands";
import type { LocalCommandPendingNotice } from "@zeros/protocol/local-commands";
import type { MachineRecord } from "./cli-machine-store";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./engine/host/private-file";

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
export const approverKeyId = (publicKey: string) => createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");
function ed25519Verifies(publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    const raw = Buffer.from(publicKey, "base64url"), signed = Buffer.from(signature, "base64url");
    if (raw.length !== 32 || signed.length !== 64) return false;
    return verify(null, message, createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: "der", type: "spki" }), signed);
  } catch { return false; }
}

/** Why a statement was not acted on; closed, for this terminal's one line. */
export type ApprovalRefusal = "malformed" | "no_challenge" | "unpinned" | "out_of_time" | "signature";

/**
 * An approver's statement on `notice`, checked only against what this computer holds: `notice` is the request it would
 * run, `challenge` the value it journaled for it, `record` its pins, `now` its own clock. Approvals verify here or are
 * refused; a deny is honoured as it is, since refusing is always safe.
 */
export function verifiedApproval(input: { statement: unknown; notice: LocalCommandPendingNotice; challenge: string | undefined;
  record: MachineRecord; userId: string; platform: string; shell: string; now: number }):
  { ok: true; decision: DeviceApprovalStatement["decision"]; approverKeyId: string } | { ok: false; reason: ApprovalRefusal } {
  const parsed = DeviceApprovalStatementSchema.safeParse(input.statement);
  if (!parsed.success) return { ok: false, reason: "malformed" };
  const statement = parsed.data;
  if (statement.decision === "deny") return { ok: true, decision: "deny", approverKeyId: statement.approverKeyId };
  if (!input.challenge || !input.record.machineId) return { ok: false, reason: "no_challenge" };
  // Only a key pinned here, whose id is its own key's digest.
  const pin = input.record.approvers.find(approver => approver.keyId === statement.approverKeyId && approverKeyId(approver.publicKey) === approver.keyId);
  if (!pin) return { ok: false, reason: "unpinned" };
  const issued = Date.parse(statement.issuedAt), skew = DEVICE_APPROVAL_LIMITS.skewMs;
  if (!(issued >= Date.parse(input.notice.createdAt) - skew && issued <= Date.parse(input.notice.approvalDeadline) + skew && issued <= input.now + skew))
    return { ok: false, reason: "out_of_time" };
  // Rebuilt here from this computer's own values: the input it would run, its own challenge and machine id.
  const inputDigest = createHash("sha256").update(deviceApprovalInputMessage(deviceApprovalInput(input.notice.input,
    { platform: input.platform, shell: input.shell }))).digest("hex");
  const message = deviceApprovalMessage({ decision: statement.decision, userId: input.userId, machineId: input.record.machineId,
    requestId: input.notice.requestId, workspaceId: input.notice.workspace.id, chatId: input.notice.chat.id, inputDigest, challenge: input.challenge,
    issuedAt: statement.issuedAt });
  if (!ed25519Verifies(pin.publicKey, message, statement.signature)) return { ok: false, reason: "signature" };
  return { ok: true, decision: statement.decision, approverKeyId: pin.keyId };
}

/** The record without the pins `revoked` names, or null when it names none of them. It never adds or changes a pin. */
export function withoutRevoked(record: MachineRecord, revoked: unknown): MachineRecord | null {
  const parsed = z.array(DeviceApproverKeyIdSchema).max(DEVICE_APPROVAL_LIMITS.revocations).safeParse(revoked);
  if (!parsed.success) return null;
  const gone = new Set(parsed.data);
  const approvers = record.approvers.filter(approver => !gone.has(approver.keyId));
  return approvers.length === record.approvers.length ? null : { ...record, approvers };
}

/** `workspaces`: the ones a person said always for; `approverKeyId` names the app that did, null for this terminal. An older
 * CLI wrote none: it meant every workspace this computer was paired with. One that doesn't know the field reads the file as off. */
const AlwaysAllowSchema = z.strictObject({ version: z.literal(1), machineId: z.uuid(), enabledAt: z.iso.datetime(), via: z.enum(["terminal", "app"]),
  approverKeyId: DeviceApproverKeyIdSchema.nullable(),
  workspaces: z.array(z.strictObject({ workspaceId: z.uuid(), approverKeyId: DeviceApproverKeyIdSchema.nullable() })).max(64).optional() });
export type AlwaysAllow = z.infer<typeof AlwaysAllowSchema>;
const ALWAYS_ALLOW_BYTES = 16_384;

/**
 * This computer's Always allow for one paired machine: `<vault>/<lease>.always-allow.json`. It is on only while that file
 * is a regular file of this account with mode 0600 and one name (on Windows, private by the vault's access list, as the
 * journal beside it), opened without following a link, holding this machine's id. Anything else (a link, another owner or
 * mode, a damaged or foreign record, an unreadable file) is off.
 * Written atomically (a new private file renamed into place); removed to turn it off.
 */
export function alwaysAllowFile(root: string, lease: string, deps: { uid?: number; platform?: NodeJS.Platform } = {}) {
  const name = `${lease}.always-allow.json`, file = join(root, name), platform = deps.platform ?? process.platform;
  const text = (): string | null => {
    if (platform === "win32") return readPrivateFile(root, name, ALWAYS_ALLOW_BYTES, { platform });
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd), uid = deps.uid ?? process.getuid?.();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || uid === undefined || stat.uid !== uid || stat.size > ALWAYS_ALLOW_BYTES) return null;
      const buffer = Buffer.alloc(ALWAYS_ALLOW_BYTES + 1);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      return length > ALWAYS_ALLOW_BYTES ? null : buffer.subarray(0, length).toString("utf8");
    } finally { closeSync(fd); }
  };
  return {
    /** Changes with the file, without reading it. */
    stamp(): string { const stat = lstatSync(file, { throwIfNoEntry: false }); return stat ? `${stat.ino} ${stat.mtimeMs} ${stat.size}` : ""; },
    read(machineId: string | null): AlwaysAllow | null {
      if (!machineId) return null;
      try {
        const stored = text(), parsed = stored === null ? undefined : AlwaysAllowSchema.safeParse(JSON.parse(stored));
        return parsed?.success && parsed.data.machineId === machineId ? parsed.data : null;
      } catch { return null; }
    },
    enable(state: Omit<AlwaysAllow, "version">): void {
      writePrivateFile(root, name, JSON.stringify(AlwaysAllowSchema.parse({ version: 1, ...state })), { exclusive: false }, { platform });
    },
    /** True when it was on. */
    disable(): boolean {
      try { return removePrivateFile(root, name); } catch { return false; }
    },
  };
}
export type AlwaysAllowFile = ReturnType<typeof alwaysAllowFile>;

/** The workspaces whose commands run without asking: those whose app is still pinned, or that this terminal allowed. */
export function alwaysAllowed(state: AlwaysAllow | null, record: MachineRecord): NonNullable<AlwaysAllow["workspaces"]> {
  if (!state || state.machineId !== record.machineId) return [];
  const paired = [...new Set(record.approvers.map(pin => pin.workspaceId))];
  return (state.workspaces ?? paired.map(workspaceId => ({ workspaceId, approverKeyId: state.via === "app" ? state.approverKeyId : null })))
    .filter(entry => entry.approverKeyId === null || record.approvers.some(pin => pin.keyId === entry.approverKeyId));
}
export function alwaysAllowCovers(state: AlwaysAllow | null, record: MachineRecord, notice: LocalCommandPendingNotice): boolean {
  return alwaysAllowed(state, record).some(entry => entry.workspaceId === notice.workspace.id);
}
/** Always for one more workspace, beside those that have it. */
export function alwaysAllowAlso(state: AlwaysAllow | null, record: MachineRecord, workspaceId: string, by: Pick<AlwaysAllow, "enabledAt" | "via" | "approverKeyId">):
  Omit<AlwaysAllow, "version"> {
  return { machineId: record.machineId!, ...by, workspaces: [...alwaysAllowed(state, record).filter(entry => entry.workspaceId !== workspaceId),
    { workspaceId, approverKeyId: by.approverKeyId }].slice(-64) };
}
