import { z } from "zod";
import { RemoteCapabilitySchema, type RemoteGrant } from "@zeros/protocol/remote-host";
import { RemoteDeviceKeySchema } from "@zeros/protocol/remote-pairing";
import type { HostControllers } from "./controllers";
import type { HostPairings, PairingApproval } from "./pairing";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";
import type { HostRepositories } from "./repositories";

export interface AttachDesktopInput {
  pairingId: string;
  controllerKey: string;
  /** The Zeros account signed in to the desktop app. */
  account: string;
}

/** `ready` when this account's app may attach now; anything else names what is missing. */
export type DesktopStanding = "ready" | "code-required" | "no-repositories" | "in-use";
export type AttachDesktopResult =
  | Extract<PairingApproval, { ok: true }>
  | { ok: false; reason: Extract<PairingApproval, { ok: false }>["reason"] | Exclude<DesktopStanding, "ready">; message?: string };

const everything = (ids: readonly string[]): RemoteGrant["repositories"] =>
  Object.fromEntries(ids.map(id => [id, [...RemoteCapabilitySchema.options]]));
const FILE = "desktop-attachment";
const ACCOUNT_FILE = "enrolled-account";
const record = z.strictObject({
  version: z.literal(1), account: z.string().min(1).max(256),
  controllerKey: RemoteDeviceKeySchema,
  /** The app this one replaces, until this one's registration commits. */
  previousKey: RemoteDeviceKeySchema.optional(),
});
type Attached = z.infer<typeof record>;

/** Kept beside the Relay room, not in it: earlier releases refuse a room with a field they do not know. */
export function recordEnrolledAccount(root: string, account: string): void {
  writePrivateFile(root, ACCOUNT_FILE, account, { exclusive: false });
}

/** The account that reserved this host's room; null when an earlier release reserved it, or it cannot be read. */
export function enrolledAccount(root: string): string | null {
  try { return readPrivateFile(root, ACCOUNT_FILE, 256) || null; } catch { return null; }
}

/**
 * Attaches the desktop app of the same OS user to this host without a typed
 * code: that user can already approve any device through the admin channel.
 * One Zeros account holds the attachment, and one app at a time. An app that
 * lost its device key takes over from the one it replaces. Once the owner
 * revokes it, attaching again needs a code.
 */
export class DesktopAttachment {
  private saved: Attached | "unreadable" | null | undefined;

  constructor(private readonly deps: {
    root: string;
    controllers: Pick<HostControllers, "device" | "grant">;
    repositories: Pick<HostRepositories, "approvedIds" | "list">;
    /** Null where nothing can attach: a stopped host's grants are only read. */
    pairings: Pick<HostPairings, "pending" | "approve"> | null;
    /** The account a Relay host is enrolled to, when it recorded one. It decides over the one recorded here. */
    enrolled?: string | null;
    /** Whether a controller is connected or has a turn running. */
    inUse?: (controllerId: string) => boolean;
  }) {}

  owns(account: string, controllerId: string): boolean {
    const saved = this.read(), current = this.current();
    return !!saved && saved !== "unreadable" && saved.account === account && (this.deps.enrolled ?? account) === account &&
      current?.controllerId === controllerId && !current.revoked && !!this.deps.controllers.grant(controllerId);
  }

  standing(account: string): DesktopStanding {
    const saved = this.read();
    if (saved === "unreadable" || (this.deps.enrolled ?? saved?.account ?? account) !== account) return "code-required";
    const current = this.current();
    if (current?.revoked && saved?.account === account) return "code-required";
    // Nobody else can approve or stop the other app's turns, so taking over waits until it is closed and they ended.
    if (current && !current.revoked && this.deps.inUse?.(current.controllerId)) return "in-use";
    return Object.keys(this.usable()).length ? "ready" : "no-repositories";
  }

  attach({ pairingId, controllerKey, account }: AttachDesktopInput): AttachDesktopResult {
    const { controllers, pairings } = this.deps;
    const standing = this.standing(account);
    if (standing === "code-required") return { ok: false, reason: standing };
    const current = this.current();
    if (current && current.deviceKey === controllerKey) {
      const grant = controllers.grant(current.controllerId);
      return grant ? { ok: true, controllerId: grant.controllerId, grant } : { ok: false, reason: "code-required" };
    }
    const pairing = pairings?.pending().find(entry => entry.pairingId === pairingId && entry.controllerKey === controllerKey);
    if (!pairings || !pairing) return { ok: false, reason: "unknown" };
    if (pairing.state !== "confirmed") return { ok: false, reason: "not-confirmed" };
    if (standing !== "ready") return { ok: false, reason: standing };
    const before = this.read() as Attached | null;
    // Written before the grant commits: whichever of the two keys the database then knows is the attached app.
    this.write({ version: 1, account, controllerKey, ...(current ? { previousKey: current.deviceKey } : {}) });
    const approved = pairings.approve(pairingId, { repositories: this.usable(), ...(current && !current.revoked ? { replaces: current.controllerId } : {}) });
    if (!approved.ok) this.write(before);
    return approved;
  }

  /**
   * Every approved repository for the attached app, worked out when access is
   * checked. A stored change would move the grant's epoch, and a turn started
   * before it could no longer be approved or stopped.
   */
  derived(controllerId: string): RemoteGrant["repositories"] | undefined {
    const current = this.current();
    return current && !current.revoked && current.controllerId === controllerId ? everything(this.deps.repositories.approvedIds()) : undefined;
  }

  /** A stored grant may only name folders that are there now. {@link derived} adds the others while they are missing. */
  private usable(): RemoteGrant["repositories"] {
    return everything(this.deps.repositories.list().filter(row => row.state === "approved").map(row => row.repositoryId));
  }

  private current() {
    const saved = this.read();
    if (!saved || saved === "unreadable") return undefined;
    const { controllers } = this.deps;
    return controllers.device(saved.controllerKey) ?? (saved.previousKey ? controllers.device(saved.previousKey) : undefined);
  }

  private read(): Attached | "unreadable" | null {
    if (this.saved === undefined) {
      try {
        const text = readPrivateFile(this.deps.root, FILE, 4096);
        this.saved = text === null ? null : record.parse(JSON.parse(text));
      } catch { this.saved = "unreadable"; }
    }
    return this.saved;
  }

  private write(value: Attached | null): void {
    if (value) writePrivateFile(this.deps.root, FILE, JSON.stringify(value), { exclusive: false });
    else removePrivateFile(this.deps.root, FILE);
    this.saved = value;
  }
}
