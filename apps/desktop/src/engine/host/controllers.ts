import type Database from "better-sqlite3";
import { z } from "zod";
import type { HostDirectory } from "./host-directory";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  RemoteGrantSchema,
  remoteGrantStanding,
  RemotePreparationSchema,
  type RemoteGrant,
  type RemotePreparation,
  type RemotePrincipal,
} from "@zeros/protocol/remote-host";
import { RemoteDeviceKeySchema, RemoteDeviceNameSchema } from "@zeros/protocol/remote-pairing";
import { withImmediate } from "./host-db";
import { personalAccess, personalProjects, type PersonalProjectChoice } from "./personal-projects";
import { personalHost } from "./clone-key";
import { FULL_TERMINAL_WORDING } from "./full-terminal";
import { coversSource, parseAllowedSource } from "./repository-source";

/**
 * Controllers the host's own administrator admitted, with their grants and
 * fixture credentials. The host issues each credential itself: a random
 * secret shown once at issue, stored only as a hash bound to the host, the
 * profile and the controller id, and compared in constant time. Every change
 * to a grant is a new epoch, so sessions, cursors and prompts taken under the
 * old grant stop applying at once.
 *
 * This class is the administration side. A controller connection only ever
 * receives the read-only {@link ControllerAuthority} view of it.
 */

export class HostControllerError extends Error {
  readonly code = "HOST_CONTROLLER";
}

/** The device's version refuses a grant that names no repository, so pairing it would only end in an error there. */
export class OutdatedControllerError extends HostControllerError {
  constructor(name: string) {
    super(`"${name}" runs an older version of Zeros that needs an approved repository to pair. ` +
      "Update Zeros on that device, or approve a repository on this host first.");
  }
}

/** What the controller transport may ask: who a credential belongs to, and the current grant. Nothing here changes a grant. */
export interface ControllerAuthority {
  /** The current grant when the credential matches a controller whose grant still stands; otherwise undefined. */
  authenticate(controllerId: string, secret: string): RemoteGrant | undefined;
  grant(controllerId: string): RemoteGrant | undefined;
  /** Controllers whose grant still stands; events are buffered for these only. */
  activeControllerIds(): string[];
  /** Called after any change to a controller's grant, including revocation. */
  onChange(listener: (controllerId: string) => void): () => void;
  /**
   * The device key a paired controller registered, revoked or not, so the host
   * can verify possession before it tells a revoked controller its access ended.
   * Undefined for unknown and fixture controllers.
   */
  deviceKey(controllerId: string): string | undefined;
  /** The paired controller that registered this device key, revoked or not. */
  byDeviceKey(deviceKey: string): RemoteGrant | undefined;
}

export interface DeviceApproval {
  organizationMachine?: string;
  repositories: RemoteGrant["repositories"];
  /** Lets the device bring repositories to this host, from these sources only. */
  preparation?: RemotePreparation;
  expiresAt?: number;
  ownWorkspaces?: true;
  /** A controller whose grant ends in the same transaction. */
  replaces?: string;
}

export interface DeviceRegistration extends DeviceApproval {
  deviceKey: string;
  displayName: string;
  /** False for a device whose version refuses a grant that names no repository. */
  takesEmptyGrant?: boolean;
}

export type WorkspaceScope = "repository" | "created";
export type DeviceConsent = "full-terminal" | "untracked-files";
/** `prepared`: the repositories it may use only because it brought them. */
export type ListedController = RemoteGrant & { wanted?: DeviceConsent; ownWorkspaces?: true; prepared?: string[]; fullTerminal?: true; untrackedFiles?: true; deviceName?: string; organizationProjects?: true; /** Whether its person may have a full terminal once the owner here allows it. Absent while the list names nobody for it. */ offersFullTerminal?: boolean; allPersonalProjects?: RemoteGrant["repositories"][string] };

export interface IssuedController {
  controllerId: string;
  /** Shown once; the host keeps only its hash. */
  secret: string;
  grant: RemoteGrant;
}

type Row = {
  controller_id: string;
  host_id: string;
  profile_id: string;
  credential_kind: "fixture" | "device";
  workspace_scope: WorkspaceScope;
  secret_hash: string | null;
  device_key: string | null;
  display_name: string | null;
  grant_epoch: number;
  repositories: string;
  preparation: string | null;
  issued_at: number;
  expires_at: number | null;
  revoked_at: number | null;
};

const SECRET = /^[A-Za-z0-9_-]{43}$/;

function credentialHash(hostId: string, profileId: string, controllerId: string, secret: string): Buffer {
  return createHash("sha256")
    .update(`zeros.remote.controller-credential\0${hostId}\0${profileId}\0${controllerId}\0${secret}`)
    .digest();
}

/** Compared against when no controller matches, so an unknown id costs the same as a wrong secret. */
const DECOY = createHash("sha256").update("zeros.remote.controller-credential.decoy").digest();

// A paired organization device starts with no repository or preparation. Earlier
// hosts reject that shape. Releasing the directory first revokes every device.
const directoryGrant = z.strictObject(RemoteGrantSchema.shape);
type OrganizationDirectory = () => Pick<HostDirectory, "acceptsOrganization" | "organizationProjects"> & Partial<Pick<HostDirectory, "offersFullTerminal">> | null;

export class HostControllers implements ControllerAuthority {
  private readonly directory?: OrganizationDirectory;
  private readonly macProjects?: (controllerId: string) => readonly string[];
  private readonly wanted = new Map<string, DeviceConsent>();
  private readonly listeners = new Set<(controllerId: string) => void>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly newSecret: () => string;
  private readonly repositoryActive: (repositoryId: string) => boolean;
  private readonly derived: (controllerId: string) => RemoteGrant["repositories"] | undefined;
  private readonly retired: (repositoryId: string) => boolean;

  constructor(
    private readonly db: Database.Database,
    private readonly identity: { hostId: string; profileId: string },
    deps: {
      now?: () => number; newId?: () => string; newSecret?: () => string;
      directory?: OrganizationDirectory;
      /** Only the app engine can supply its owner's live project selection. */
      macProjects?: (controllerId: string) => readonly string[];
      /** Whether a repository is approved and not retired; a grant may only name such repositories. */
      repositoryActive?: (repositoryId: string) => boolean;
      /** Whether the owner retired a repository for good, whatever grants still name it. */
      retired?: (repositoryId: string) => boolean;
      /** Access worked out when it is checked, added to the stored grant without a new epoch. */
      derived?: (controllerId: string) => RemoteGrant["repositories"] | undefined;
    } = {},
  ) {
    this.directory = deps.directory;
    this.macProjects = deps.macProjects;
    this.derived = deps.derived ?? (() => undefined);
    this.retired = deps.retired ?? (() => false);
    this.repositoryActive = deps.repositoryActive ?? (() => true);
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    this.newSecret = deps.newSecret ?? (() => randomBytes(32).toString("base64url"));
  }

  /** Admin only. Admits a new controller with a grant of its own and returns its secret, once. */
  issue(input: { repositories: RemoteGrant["repositories"]; preparation?: RemotePreparation; expiresAt?: number }): IssuedController {
    const controllerId = this.newId();
    const secret = this.newSecret();
    if (!SECRET.test(secret)) throw new HostControllerError("A controller secret must be 32 random bytes in base64url.");
    const grant = this.checked({
      ...this.identity, controllerId, epoch: 1, repositories: input.repositories, preparation: input.preparation, issuedAt: this.now(),
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    });
    const hash = credentialHash(grant.hostId, grant.profileId, controllerId, secret).toString("hex");
    withImmediate(this.db, () => {
      this.unexpired(grant);
      this.db.prepare(`INSERT INTO host_controllers
        (controller_id, host_id, profile_id, credential_kind, secret_hash, grant_epoch, repositories, preparation, issued_at, expires_at, revoked_at)
        VALUES (?, ?, ?, 'fixture', ?, 1, ?, ?, ?, ?, NULL)`)
        .run(controllerId, grant.hostId, grant.profileId, hash, JSON.stringify(grant.repositories), storedPreparation(grant.preparation),
          grant.issuedAt, grant.expiresAt ?? null);
    });
    return { controllerId, secret, grant };
  }

  /**
   * Admin only, through an approved pairing. Registers a paired controller's
   * device key with its first grant in one transaction. `commit` runs inside
   * that transaction after the insert (the pairing's final state check); if
   * it throws, nothing is registered. A key registered before, even to a
   * revoked controller, is refused, so re-pairing needs a fresh key.
   */
  register(input: DeviceRegistration, commit: (grant: RemoteGrant) => void = () => undefined): RemoteGrant {
    if (!RemoteDeviceKeySchema.safeParse(input.deviceKey).success) throw new HostControllerError("That is not a device key.");
    if (!RemoteDeviceNameSchema.safeParse(input.displayName).success) throw new HostControllerError("That is not a device name.");
    if (input.takesEmptyGrant === false && !Object.keys(input.repositories).length) throw new OutdatedControllerError(input.displayName);
    const controllerId = this.newId();
    const organization = input.organizationMachine;
    if (this.macProjects && (organization !== undefined || input.preparation || Object.values(input.repositories).some(caps =>
      caps.length !== 2 || !caps.includes("read") || !caps.includes("run-agent"))))
      throw new HostControllerError("A paired Mac can only read and run agents in the selected personal projects.");
    if (organization !== undefined && (input.takesEmptyGrant !== true || input.preparation || Object.keys(input.repositories).length ||
      !this.directory?.()?.acceptsOrganization(organization))) throw new HostControllerError("This organization approval is no longer available.");
    const grant = this.checked({
      ...this.identity, controllerId, epoch: 1, repositories: input.repositories, preparation: input.preparation, issuedAt: this.now(),
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    }, organization !== undefined || (this.macProjects !== undefined && input.takesEmptyGrant === true));
    withImmediate(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM host_controllers WHERE device_key = ?").get(input.deviceKey))
        throw new HostControllerError("That device key is already registered. Re-pairing needs a fresh device key.");
      this.db.prepare(`INSERT INTO host_controllers
        (controller_id, host_id, profile_id, credential_kind, secret_hash, device_key, display_name, grant_epoch, repositories, preparation, issued_at, expires_at, revoked_at, workspace_scope)
        VALUES (?, ?, ?, 'device', NULL, ?, ?, 1, ?, ?, ?, ?, NULL, ?)`)
        .run(controllerId, grant.hostId, grant.profileId, input.deviceKey, input.displayName, JSON.stringify(grant.repositories),
          storedPreparation(grant.preparation), grant.issuedAt, grant.expiresAt ?? null, input.ownWorkspaces ? "created" : "repository");
      if (input.replaces) this.end(input.replaces);
      commit(grant);
      // Last, right before the transaction completes: the repository checks
      // and the pairing's own commit check may have taken long enough for a
      // short lifetime to lapse.
      this.unexpired(grant);
    });
    if (input.replaces) this.changed(input.replaces);
    return grant;
  }

  /** Admin only. The device registered with this key, revoked or not, without its access. */
  device(deviceKey: string): { controllerId: string; deviceKey: string; revoked: boolean } | undefined {
    const row = this.db.prepare("SELECT controller_id, revoked_at FROM host_controllers WHERE device_key = ? AND host_id = ? AND profile_id = ?")
      .get(deviceKey, this.identity.hostId, this.identity.profileId) as Pick<Row, "controller_id" | "revoked_at"> | undefined;
    return row && { controllerId: row.controller_id, deviceKey, revoked: row.revoked_at !== null };
  }

  workspaceScope(controllerId: string): WorkspaceScope | undefined {
    const row = this.row(controllerId);
    return row?.revoked_at === null ? row.workspace_scope : undefined;
  }

  deviceKey(controllerId: string): string | undefined {
    const row = typeof controllerId === "string" ? this.row(controllerId) : undefined;
    return row?.credential_kind === "device" && row.device_key ? row.device_key : undefined;
  }

  byDeviceKey(deviceKey: string): RemoteGrant | undefined {
    const row = this.db.prepare("SELECT * FROM host_controllers WHERE device_key = ? AND host_id = ? AND profile_id = ?")
      .get(deviceKey, this.identity.hostId, this.identity.profileId) as Row | undefined;
    return row ? this.fromRow(row) : undefined;
  }

  /** Admin only. The name a paired controller gave, for listings. */
  displayName(controllerId: string): string | undefined {
    return this.row(controllerId)?.display_name ?? undefined;
  }

  /** Admin only. Replaces a controller's repositories and lifetime under a new epoch. The preparation permission stays as it is. */
  regrant(controllerId: string, input: { repositories: RemoteGrant["repositories"]; expiresAt?: number }): RemoteGrant {
    const current = this.changeable(controllerId);
    return this.change(current, { ...current, repositories: input.repositories, expiresAt: input.expiresAt });
  }

  /**
   * Admin only. Lets a controller bring repositories from these sources, on
   * these terms from now on. What it brought from an address still allowed
   * stays; the rest of that access ends for good. The epoch stays, so its
   * agents, prompts and connections do too.
   */
  allowPreparation(controllerId: string, input: RemotePreparation): RemoteGrant {
    const current = this.changeable(controllerId);
    if (!current.preparation && !Object.keys(current.repositories).length)
      throw new HostControllerError("This device follows its organization's projects, and nothing is cloned on an organization's computer.");
    const preparation = this.checkedPreparation(input);
    if (current.preparation && sameTerms(current.preparation, preparation)) return this.record(controllerId)!;
    this.changePreparation(current, preparation);
    return this.record(controllerId)!;
  }

  /**
   * Admin only. Takes the permission back with every repository it gave,
   * whatever became of the repositories the grant names. A controller left
   * with nothing is revoked; one that never had it is left as it is.
   */
  withdrawPreparation(controllerId: string): RemoteGrant | undefined {
    const row = this.row(controllerId);
    const current = row && this.fromRow(row, false);
    if (!current?.preparation || current.revokedAt !== undefined) return this.record(controllerId);
    if (!Object.keys(current.repositories).length) return this.revoke(controllerId);
    this.changePreparation(current, null);
    return this.record(controllerId);
  }

  /** The host owner's own yes to a full terminal for this device, or its end. On an organization's computer the directory must allow it too. */
  setFullTerminal(controllerId: string, allowed: boolean): void {
    this.setConsent(controllerId, "full-terminal", allowed);
  }

  setUntrackedFiles(controllerId: string, allowed: boolean): void {
    this.setConsent(controllerId, "untracked-files", allowed);
  }

  noteMissing(controllerId: string, consent: DeviceConsent): void {
    if (!this.deviceKey(controllerId) || this.wanted.get(controllerId) === consent) return;
    if (this.db.prepare("SELECT 1 FROM host_device_consents WHERE controller_id = ? AND consent = ? AND wording = 1").get(controllerId, consent)) return;
    this.wanted.set(controllerId, consent);
  }

  private setConsent(controllerId: string, consent: DeviceConsent, allowed: boolean): void {
    const current = this.changeable(controllerId);
    if (allowed) {
      this.unexpired(current);
      if (!this.deviceKey(controllerId)) throw new HostControllerError("Choose a paired device.");
      if (consent === "full-terminal" && !this.db.prepare("SELECT 1 FROM host_directory").get())
        throw new HostControllerError("This host is not enrolled, so its devices have no full terminal.");
      this.db.prepare(`INSERT INTO host_device_consents (controller_id, consent, wording, accepted_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (controller_id, consent) DO UPDATE SET wording = excluded.wording, accepted_at = excluded.accepted_at`)
        .run(controllerId, consent, consent === "full-terminal" ? FULL_TERMINAL_WORDING : 1, this.now());
    } else this.db.prepare("DELETE FROM host_device_consents WHERE controller_id = ? AND consent = ?").run(controllerId, consent);
    if (this.wanted.get(controllerId) === consent) this.wanted.delete(controllerId);
    this.changed(controllerId);
  }

  private changePreparation(current: RemoteGrant, preparation: RemotePreparation | null): void {
    const { controllerId } = current;
    withImmediate(this.db, () => {
      if (preparation) this.unexpired(current);
      this.db.prepare("UPDATE host_controllers SET preparation = ? WHERE controller_id = ?").run(preparation ? JSON.stringify(preparation) : null, controllerId);
      if (!preparation || !current.preparation) return;
      const parse = (sources: string[]) => sources.flatMap(source => parseAllowedSource(source) ?? []);
      const allowed = parse(preparation.sources);
      // One prepared before its address was recorded came from some earlier one: it stays while all of those do.
      const allKept = parse(current.preparation.sources).every(source => coversSource(allowed, source));
      const rows = this.db.prepare("SELECT repository_id, source FROM host_prepared_repositories WHERE controller_id = ?").all(controllerId) as Array<{ repository_id: string; source: string | null }>;
      const remove = this.db.prepare("DELETE FROM host_prepared_repositories WHERE controller_id = ? AND repository_id = ?");
      for (const { repository_id: id, source } of rows) {
        const from = source === null ? null : parseAllowedSource(source);
        if (from ? !coversSource(allowed, from) : !allKept) remove.run(controllerId, id);
      }
    });
    this.changed(controllerId);
  }

  personalProjects(controllerId: string, choice?: PersonalProjectChoice) {
    const apply = () => {
      const grant = this.changeable(controllerId);
      this.unexpired(grant);
      return personalProjects(this.db, grant, this.deviceKey(controllerId) ?? null, this.workspaceScope(controllerId) === "created", this.now(), choice);
    };
    if (choice === undefined) return apply();
    const view = withImmediate(this.db, apply);
    this.changed(controllerId);
    return view;
  }

  /** The unrevoked grant as its owner gave it, without derived access. */
  private changeable(controllerId: string): RemoteGrant {
    const row = this.row(controllerId);
    const current = row && this.fromRow(row, false);
    if (!current || current.revokedAt !== undefined) throw new HostControllerError("That controller is unknown or revoked.");
    return current;
  }

  private change(current: RemoteGrant, input: Record<string, unknown>): RemoteGrant {
    const next = this.checked({ ...input, epoch: current.epoch + 1 });
    withImmediate(this.db, () => {
      this.unexpired(next);
      this.db.prepare("UPDATE host_controllers SET grant_epoch = ?, repositories = ?, preparation = ?, expires_at = ? WHERE controller_id = ? AND grant_epoch = ?")
        .run(next.epoch, JSON.stringify(next.repositories), storedPreparation(next.preparation), next.expiresAt ?? null, current.controllerId, current.epoch);
    });
    this.changed(current.controllerId);
    return this.record(current.controllerId)!;
  }

  /** Admin only. Revokes for good: the epoch moves on, the credential stops working, and connected sessions are told to close. */
  revoke(controllerId: string): RemoteGrant | undefined {
    const current = this.record(controllerId);
    if (!current) return undefined;
    if (current.revokedAt === undefined) {
      withImmediate(this.db, () => this.end(controllerId));
    }
    this.changed(controllerId);
    return this.record(controllerId);
  }

  /** Admin only. Every controller this profile admitted, revoked ones included. */
  list(includeNames = false): ListedController[] {
    const rows = this.db.prepare("SELECT * FROM host_controllers WHERE host_id = ? AND profile_id = ? ORDER BY issued_at, controller_id")
      .all(this.identity.hostId, this.identity.profileId) as Row[];
    const permitted = this.db.prepare("SELECT controller_id FROM host_device_consents WHERE consent = ? AND wording = ?").pluck();
    const full = new Set(permitted.all("full-terminal", FULL_TERMINAL_WORDING));
    const untracked = new Set(permitted.all("untracked-files", 1));
    return rows.flatMap<ListedController>(row => {
      const grant = this.fromRow(row, "list");
      if (!grant) return [];
      const prepared = this.preparedBy(row);
      return {
        ...grant, ...(row.workspace_scope === "created" ? { ownWorkspaces: true as const } : {}), ...(prepared.length ? { prepared } : {}),
        ...(row.revoked_at === null && this.wanted.has(row.controller_id) && { wanted: this.wanted.get(row.controller_id) }),
        ...(includeNames && row.display_name && { deviceName: row.display_name }),
        ...(untracked.has(row.controller_id) ? { untrackedFiles: true as const } : {}),
        ...(full.has(row.controller_id) ? { fullTerminal: true as const } : {}),
      };
    });
  }

  /** Admin only. The stored grant, revoked or not. */
  record(controllerId: string): RemoteGrant | undefined {
    const row = this.row(controllerId);
    return row ? this.fromRow(row) : undefined;
  }

  /**
   * The grant a controller may act under. A host-issued revocation is final
   * whatever the clock says: the shared protocol check compares revokedAt with
   * now, so a clock set back after a revocation would otherwise revive it.
   */
  grant(controllerId: string): RemoteGrant | undefined {
    const grant = this.record(controllerId);
    return grant && grant.revokedAt === undefined ? grant : undefined;
  }

  activeControllerIds(kind?: "device"): string[] {
    const now = this.now();
    const rows = this.db.prepare("SELECT * FROM host_controllers WHERE host_id = ? AND profile_id = ? AND revoked_at IS NULL ORDER BY issued_at, controller_id")
      .all(this.identity.hostId, this.identity.profileId) as Row[];
    return rows.flatMap(row => {
      if (kind && row.credential_kind !== kind) return [];
      const grant = this.fromRow(row, false);
      return grant && remoteGrantStanding(grant, principalOf(grant), now).ok ? [grant.controllerId] : [];
    });
  }

  authenticate(controllerId: string, secret: string): RemoteGrant | undefined {
    const row = typeof controllerId === "string" ? this.row(controllerId) : undefined;
    const presented = typeof secret === "string" && SECRET.test(secret)
      ? credentialHash(this.identity.hostId, this.identity.profileId, controllerId, secret)
      : DECOY;
    // A paired controller has no secret: it is admitted only by its device key.
    const stored = row?.secret_hash ? Buffer.from(row.secret_hash, "hex") : DECOY;
    const matches = stored.length === presented.length && timingSafeEqual(stored, presented);
    if (!row || row.credential_kind !== "fixture" || !matches || presented === DECOY || row.revoked_at !== null) return undefined;
    const grant = this.fromRow(row);
    if (!grant || !remoteGrantStanding(grant, principalOf(grant), this.now()).ok) return undefined;
    return grant;
  }

  onChange(listener: (controllerId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Tells the controller's sessions what it may do now, after its derived access changed. */
  accessChanged(controllerId: string): void {
    this.changed(controllerId);
  }

  private end(controllerId: string): void {
    this.db.prepare("UPDATE host_controllers SET grant_epoch = grant_epoch + 1, revoked_at = ? WHERE controller_id = ? AND revoked_at IS NULL")
      .run(this.now(), controllerId);
  }

  private changed(controllerId: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(controllerId);
      } catch {
        // A listener's failure never undoes or hides an administrator's change.
      }
    }
  }

  private row(controllerId: string): Row | undefined {
    const row = this.db.prepare("SELECT * FROM host_controllers WHERE controller_id = ?").get(controllerId) as Row | undefined;
    return row && row.host_id === this.identity.hostId && row.profile_id === this.identity.profileId ? row : undefined;
  }

  private preparedBy(row: Row): string[] {
    if (row.preparation === null) return [];
    // An owner who grants one of them by name decides what it allows from then on.
    return (this.db.prepare(`SELECT p.repository_id FROM host_prepared_repositories p WHERE p.controller_id = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) granted WHERE granted.key = p.repository_id) ORDER BY p.prepared_at, p.repository_id`)
      .all(row.controller_id, row.repositories) as Array<{ repository_id: string }>).map(prepared => prepared.repository_id);
  }

  /** Access worked out from what the grant permits, never stored in it. */
  private preparedAccess(row: Row, preparation: RemotePreparation): RemoteGrant["repositories"] {
    return Object.fromEntries(this.preparedBy(row).map(id => [id, preparation.capabilities]));
  }

  private fromRow(row: Row, derived: boolean | "list" = true): ListedController | undefined {
    let repositories: RemoteGrant["repositories"];
    let preparation: RemotePreparation | undefined;
    try {
      repositories = JSON.parse(row.repositories) as RemoteGrant["repositories"];
      if (row.preparation !== null) preparation = RemotePreparationSchema.parse(JSON.parse(row.preparation));
    } catch {
      return undefined;
    }
    const paired = repositories;
    const mac = this.macProjects;
    const organization = !mac && row.credential_kind === "device" && row.repositories === "{}" && row.preparation === null;
    if (mac && derived) {
      if (row.credential_kind !== "device" || !row.device_key || preparation) return undefined;
      const selected = row.revoked_at === null && (row.expires_at === null || row.expires_at > this.now())
        ? mac(row.controller_id) : [];
      repositories = Object.fromEntries(selected.map(id => [id, ["read", "run-agent"]]));
    } else if (organization) {
      if (derived && row.revoked_at === null && (row.expires_at === null || row.expires_at > this.now()))
        repositories = this.directory?.()?.organizationProjects(row.controller_id) ?? {};
    } else if (derived) {
      if (preparation) repositories = { ...repositories, ...this.preparedAccess(row, preparation) };
      repositories = { ...repositories, ...this.derived(row.controller_id) };
    }
    const parsed = (organization || mac ? directoryGrant : RemoteGrantSchema).safeParse({
      hostId: row.host_id, profileId: row.profile_id, controllerId: row.controller_id, epoch: row.grant_epoch,
      repositories, ...(preparation ? { preparation } : {}), issuedAt: row.issued_at,
      ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
      ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at }),
    });
    if (!parsed.success) return undefined;
    if (!organization && !mac && derived && row.device_key && row.revoked_at === null && (row.expires_at === null || row.expires_at > this.now())) {
      const extra = personalAccess(this.db, { ...parsed.data, repositories: paired }, row.device_key);
      if (extra) {
        parsed.data.repositories = { ...extra.repositories, ...parsed.data.repositories };
        if (derived === "list") Object.assign(parsed.data, { allPersonalProjects: extra.capabilities });
      }
    }
    if (organization && derived === "list" && row.revoked_at === null) {
      const offersFullTerminal = this.directory?.()?.offersFullTerminal?.(row.controller_id);
      return { ...parsed.data, organizationProjects: true, ...(offersFullTerminal !== undefined && { offersFullTerminal }) };
    }
    if (organization) return parsed.data;
    // Retiring a repository is final and ends everyone's access. The stored grant keeps naming it, under the same
    // epoch, and stands even when it names nothing else.
    return derived ? { ...parsed.data, repositories: Object.fromEntries(Object.entries(parsed.data.repositories).filter(([id]) => !this.retired(id))) } : parsed.data;
  }

  /**
   * Inside the write transaction, after the slow repository checks: a grant
   * whose lifetime ran out while it was being verified is never recorded.
   */
  private unexpired(grant: RemoteGrant): void {
    if (grant.expiresAt !== undefined && grant.expiresAt <= this.now())
      throw new HostControllerError("That grant expired while it was being approved. Choose a lifetime that ends in the future.");
  }

  private checked(grant: Record<string, unknown>, allowEmpty = false): RemoteGrant {
    const clean = Object.fromEntries(Object.entries(grant).filter(([, value]) => value !== undefined));
    const parsed = (allowEmpty ? directoryGrant : RemoteGrantSchema).safeParse(clean);
    if (!parsed.success) throw new HostControllerError("That grant is not valid: name at least one repository, each with at least one capability.");
    // A grant that has already lapsed would be recorded and reported as
    // approved while admitting nothing; refuse it before anything is written.
    if (parsed.data.expiresAt !== undefined && parsed.data.expiresAt <= this.now())
      throw new HostControllerError("That grant has already expired. Choose a lifetime that ends in the future.");
    // Running an agent reads the repository, so it is granted only beside Read,
    // which the owner chooses themselves: Zeros never adds it.
    const runWithoutRead = Object.entries(parsed.data.repositories)
      .filter(([, capabilities]) => capabilities.includes("run-agent") && !capabilities.includes("read"))
      .map(([repositoryId]) => repositoryId);
    if (runWithoutRead.length)
      throw new HostControllerError(`Run agent needs Read on the same repository (${runWithoutRead.join(", ")}). Choose both, or neither.`);
    if (parsed.data.preparation) this.checkedPreparation(parsed.data.preparation);
    const unknown = Object.keys(parsed.data.repositories).filter(repositoryId => !this.repositoryActive(repositoryId));
    if (unknown.length) throw new HostControllerError(`A grant may only name approved repositories (${unknown.join(", ")}).`);
    return parsed.data;
  }

  private checkedPreparation(input: RemotePreparation): RemotePreparation {
    const parsed = RemotePreparationSchema.safeParse(input);
    if (!parsed.success) throw new HostControllerError("Name 1 to 32 addresses, and at least one capability for what is brought from them.");
    const preparation = parsed.data;
    const refused = preparation.sources.findIndex(source => {
      const address = parseAllowedSource(source);
      return !address || (address.kind === "ssh" && !personalHost(this.db));
    });
    // Never repeated back: it can hold a credential.
    if (refused >= 0)
      throw new HostControllerError(`Address ${refused + 1} is not one repositories can be brought from. ` +
        "Use HTTPS or a file URL, or grant an SSH address on an enrolled personal machine.");
    if (!preparation.capabilities.includes("create-workspace"))
      throw new HostControllerError("Bringing repositories needs create-workspace among the capabilities it gives.");
    if (preparation.capabilities.includes("run-agent") && !preparation.capabilities.includes("read"))
      throw new HostControllerError("Run agent needs Read on the repositories it brings too. Choose both, or neither.");
    return preparation;
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) => new Set([...a, ...b]).size === new Set(a).size && new Set(a).size === new Set(b).size;
const sameTerms = (a: RemotePreparation, b: RemotePreparation) => sameSet(a.sources, b.sources) && sameSet(a.capabilities, b.capabilities);

const storedPreparation = (preparation: RemotePreparation | undefined) => preparation ? JSON.stringify(preparation) : null;

/** The principal a grant authenticates, at its current epoch. */
export function principalOf(grant: RemoteGrant): RemotePrincipal {
  return { hostId: grant.hostId, profileId: grant.profileId, controllerId: grant.controllerId, grantEpoch: grant.epoch };
}

/** The read-only view a controller connection receives: no method on it changes a grant or a credential. */
export function controllerAuthority(controllers: ControllerAuthority): ControllerAuthority {
  return Object.freeze({
    authenticate: (controllerId: string, secret: string) => controllers.authenticate(controllerId, secret),
    grant: (controllerId: string) => controllers.grant(controllerId),
    activeControllerIds: () => controllers.activeControllerIds(),
    onChange: (listener: (controllerId: string) => void) => controllers.onChange(listener),
    deviceKey: (controllerId: string) => controllers.deviceKey(controllerId),
    byDeviceKey: (deviceKey: string) => controllers.byDeviceKey(deviceKey),
  });
}
