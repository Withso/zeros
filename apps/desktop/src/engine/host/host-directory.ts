import { FULL_TERMINAL_WORDING } from "./full-terminal";
import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { withImmediate } from "./host-db";
import type { z } from "zod";
import type {
  RemoteAccessFrame, RemoteAuthorityRefusal, RemoteShareCandidates, RemoteWorkspaceAccess, RemoteWorkspaceAccessSummarySchema, RemoteWorkspaceReassignParamsSchema, RemoteWorkspaceShareParamsSchema,
} from "@zeros/protocol/remote-authority";
import {
  REMOTE_DIRECTORY_CONTEXTS, REMOTE_DIRECTORY_FORMATS, RemoteDirectoryReplySchema,
  type RemoteDirectory, type RemoteSignedText,
} from "@zeros/protocol/remote-directory";
import { canonicalRemoteJson, RemoteCapabilitySchema, type RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import type { WorkspaceReservation } from "./bindings";
import { DirectoryAge, type DirectoryClock } from "./directory-age";
import { HostDirectoryStore } from "./directory-store";
import { hostSigned } from "./named-room";
import { acceptDirectory, followKeys, type DirectoryRefusal, type DirectoryTrust } from "./directory-trust";
import { decideLaunch, mayReceive, sharedWith, untrustedCanEdit, type LaunchFacts, type TerminalIsolation } from "./launch-decision";
import type { HostAccessDirectory, HostMember, HostWorkspaceSharing } from "./workspace-access";

type Person = RemoteDirectory["members"][number];
type WorkspaceShare = z.infer<typeof RemoteWorkspaceShareParamsSchema>;
type WorkspaceReassign = z.infer<typeof RemoteWorkspaceReassignParamsSchema>;
type RemoteWorkspaceAccessSummary = z.infer<typeof RemoteWorkspaceAccessSummarySchema>;
type AccessRow = {
  creator_account: string; creator_controller: string | null; owner_account: string; visibility: HostWorkspaceSharing["visibility"];
};

export interface HostDirectoryDeps {
  db: Database.Database;
  identity: { hostId: string; profileId: string };
  signer: RemoteDeviceSigner;
  /** Paired devices that may still connect, and the key each one proves. */
  devices: { activeControllerIds(): string[]; deviceKey(controllerId: string): string | undefined };
  clock?: DirectoryClock;
  /** Read when a terminal is asked for, since the host's shell is found after this. */
  isolatedTerminal?: (forSpace: boolean) => TerminalIsolation;
  /** Whether somebody isolated has run something in this workspace. */
  isolatedRan?: (nativeWorkspaceId: string) => boolean;
  archived?: (nativeWorkspaceId: string) => boolean;
}
/** `age` counts from when it was asked, so an answer held back on the way is as old as its question. */
export interface DirectoryQuestion { nonce: string; age: DirectoryAge; signed: RemoteSignedText }
export class WorkspaceLimitReached extends Error {}
/** `fresh` false: nothing newer yet, which proves nothing, so the directory held keeps ageing. */
export type DirectoryTaken = { ok: true; changed: boolean; fresh: boolean } | { ok: false; reason: DirectoryRefusal };

/** A fresh copy is asked for this often, and at least four times within the age limit. */
const FRESH_MS = 60 * 60_000;
/** On a personal machine only its owner is a person, and each device's own grant decides. */
const EVERYTHING = RemoteCapabilitySchema.options;

const ownClock: DirectoryClock = { wall: Date.now, awake: () => performance.now() };

/**
 * Who may use this enrolled host, as its control plane last said, and for how
 * long that still holds. Every check asks the directory held now, so taking a
 * new one or passing its age limit changes what everyone may do before
 * `onChange` tells anybody.
 */
export class HostDirectory implements HostAccessDirectory {
  /** Devices whose own access changed, once the new state already decides. */
  onChange: (controllerIds: readonly string[]) => void = () => undefined;
  /** Another answer decides from here on. */
  onTaken: () => void = () => undefined;
  /** This host may work longer again without another answer. */
  onRenewed: () => void = () => undefined;
  private people = new Map<string, Person>();
  /** Every device a directory here ever named. Kept here too, for when it can't be saved. */
  private readonly listed: Set<string>;
  private seen = new Map<string, string>();
  /** The control plane knew less than this host, as after a restored backup. Told so, it answers with a higher revision. */
  private behind = false;

  /** Null on a host nobody enrolled: grants alone decide there. */
  static open(deps: HostDirectoryDeps): HostDirectory | null {
    const store = new HostDirectoryStore(deps.db);
    const saved = store.read();
    if (!saved) return null;
    const { machineId, origin, trust, directory, age, paused } = saved;
    return new HostDirectory(deps, store, machineId, origin, trust, directory, new DirectoryAge(deps.clock ?? ownClock, age), paused);
  }

  private constructor(
    private readonly deps: HostDirectoryDeps, private readonly store: HostDirectoryStore, private readonly machineId: string,
    readonly origin: string, private trust: DirectoryTrust, private held: RemoteDirectory | null, private age: DirectoryAge, private paused: boolean,
  ) {
    this.listed = new Set(store.listedDevices());
    this.index();
    this.changed();
  }

  get machine(): HostAccessDirectory["machine"] {
    return this.held ? { kind: this.held.machine.kind, id: this.held.machine.ownerId } : null;
  }

  get expired(): boolean {
    return !!this.held && !this.age.within(this.held.maxAgeMs);
  }

  /** Whether Zeros may install its new versions here by itself. */
  get updatesItself(): boolean { return this.held?.machine.automaticUpdates !== false; }

  /** An administrator's word on work from agents elsewhere. A yes opens nothing: each person decides. Null on a personal machine. */
  get elsewhere(): "allowed" | "disabled" | null {
    return this.held?.machine.kind !== "organization" ? null : this.held.machine.agentsFromElsewhere === false ? "disabled" : "allowed";
  }

  /** No device is let in here by Zeros. */
  get unlisted(): boolean { return this.held !== null && this.people.size === 0; }

  /** The first three are everyone's: nobody lost access. Zeros paused it, or the host can't tell who has it. */
  refusal(controllerId: string): RemoteAuthorityRefusal | null {
    if (this.paused) return "remote-access-paused";
    if (!this.held) return "directory-required";
    if (this.expired) return "directory-expired";
    if (this.person(controllerId)) return null;
    // An app deletes what it saved at `not-a-member`, so only a device that was listed and no longer is hears it.
    return this.listed.has(this.deps.devices.deviceKey(controllerId) ?? "") ? "not-a-member" : "device-not-listed";
  }

  acceptsOrganization(machineId: string): boolean {
    return this.held?.machine.kind === "organization" && this.machineId === machineId && !this.expired;
  }

  /** Whether its person's level includes a full terminal, in the list held now. The computer's owner still has to allow it. */
  offersFullTerminal(controllerId: string): boolean | undefined {
    const person = this.refusal(controllerId) === null && this.held?.machine.kind === "organization" ? this.person(controllerId) : undefined;
    return person && person.trusted && person.fullTerminal;
  }

  organizationProjects(controllerId: string) {
    if (this.held?.machine.kind !== "organization" || this.refusal(controllerId)) return {};
    const allowed = new Map(this.person(controllerId)!.projects.map(row => [row.projectId, row.capabilities]));
    return Object.fromEntries([...this.store.placed(true)].flatMap(([id, project]) => {
      const capabilities = allowed.get(project);
      return capabilities ? [[id, [...capabilities]]] : [];
    }));
  }

  projects(controllerId: string) {
    if (this.held?.machine.kind !== "organization") return null;
    const { projects } = this.held, name = (id: string) => projects.find(row => row.projectId === id)!.name;
    return (this.person(controllerId)?.projects ?? []).map(({ projectId, revision }) => ({ projectId, revision, name: name(projectId) }));
  }

  member(controllerId: string, repositoryId: string): HostMember | undefined {
    const person = this.person(controllerId);
    if (person && this.held?.machine.kind === "personal")
      return { accountId: person.accountId, git: person.git, projectId: null, otherWorkspaces: true, trustedMachine: true, capabilities: EVERYTHING };
    const projectId = this.projectOf(repositoryId);
    const project = projectId && person?.projects.find(row => row.projectId === projectId);
    return person && project ? {
      accountId: person.accountId, git: person.git, projectId, otherWorkspaces: project.otherWorkspaces,
      trustedMachine: person.trusted, capabilities: project.capabilities,
    } : undefined;
  }

  others(accountId: string): boolean {
    return this.held?.members.some(member => member.accountId !== accountId && member.projects.length > 0) ?? false;
  }

  mayRunAgents(accountId: string, repositoryId: string, binding: RemoteWorkspaceBinding | null): boolean {
    const person = this.held?.members.find(member => member.accountId === accountId);
    if (!person) return false;
    if (this.held!.machine.kind === "personal") return true;
    const project = person.projects.find(row => row.projectId === this.projectOf(repositoryId)), sharing = binding ? this.sharing(binding) ?? null : null;
    if (!project || (!binding && !project.capabilities.includes("create-workspace"))) return false;
    if (binding && (!sharing || (sharing.owner !== accountId && !sharedWith(sharing, accountId)))) return false;
    return decideLaunch("agent", { ...this.launchFacts("", sharing), person, capabilities: project.capabilities }).ok && project.capabilities.includes("read");
  }

  sharing(binding: RemoteWorkspaceBinding): HostWorkspaceSharing | undefined {
    const projectId = this.held?.machine.kind === "personal" ? null : this.projectOf(binding.repositoryId);
    const row = projectId !== undefined && this.deps.db.prepare("SELECT * FROM remote_workspace_access WHERE workspace_id = ?").get(binding.workspaceId) as AccessRow | undefined;
    if (projectId === undefined || !row) return undefined;
    const sharedWith = row.visibility !== "shared" ? [] : (this.deps.db.prepare(
      "SELECT account_id FROM remote_workspace_shares WHERE workspace_id = ?").all(binding.workspaceId) as { account_id: string }[]).map(share => share.account_id);
    return { projectId, owner: row.owner_account, visibility: row.visibility, sharedWith,
      creator: { accountId: row.creator_account, device: row.creator_controller }, nativeWorkspaceId: binding.nativeWorkspaceId };
  }

  /** `moved`: what the session was shown that it may no longer see, or sees anew. Only its connection knows. */
  frame(controllerId: string, moved: Pick<RemoteAccessFrame, "changed" | "removed"> = { changed: [], removed: [] }): RemoteAccessFrame {
    const person = !this.refusal(controllerId) && this.person(controllerId);
    const machine = this.held?.machine;
    return {
      type: "access", account: person ? { accountId: person.accountId, name: person.name } : null,
      machine: machine ? { kind: machine.kind, offlineHistory: machine.offlineHistory } : null,
      expiresInMs: this.held?.maxAgeMs == null ? null : Math.max(0, Math.floor(this.held.maxAgeMs - this.age.now())),
      ...moved,
    };
  }

  /**
   * The same value while what this person may read here has not changed: which
   * workspace it is, how they come to see it, and since when. What else they
   * may do is not in it, so allowing them more never throws away the chats a
   * device kept, and other people's changes never move it.
   */
  accessRevision(controllerId: string, binding: RemoteWorkspaceBinding): string {
    const { workspaceId, generation } = binding, person = this.person(controllerId)!, sharing = this.sharing(binding)!;
    const row = this.recorded(workspaceId);
    const since = sharing.owner === person.accountId ? ["owner", row.owner_revision]
      : sharing.visibility === "shared" ? ["shared", this.deps.db.prepare("SELECT since FROM remote_workspace_shares WHERE workspace_id = ? AND account_id = ?")
        .pluck().get(workspaceId, person.accountId) as number]
        : ["project", row.visible_since];
    const project = person.projects.find(row => row.projectId === sharing.projectId);
    return createHash("sha256").update(canonicalRemoteJson([workspaceId, generation, person.accountId, sharing.projectId, project?.revision ?? null, since])).digest("hex");
  }

  seesNewFiles(controllerId: string, binding: RemoteWorkspaceBinding): boolean {
    const accountId = this.person(controllerId)?.accountId;
    return (!!accountId && this.sharing(binding)?.owner === accountId) || this.accepted(controllerId, "untracked-files");
  }

  /** For a row this person may see. */
  summary(controllerId: string, binding: RemoteWorkspaceBinding): RemoteWorkspaceAccessSummary {
    const sharing = this.sharing(binding)!;
    return { accessRevision: this.accessRevision(controllerId, binding), owner: this.named(sharing.owner), visibility: sharing.visibility };
  }

  /** `capabilities`: what the device's grant and the directory both allow there now. */
  view(controllerId: string, binding: RemoteWorkspaceBinding, capabilities: RemoteWorkspaceAccess["may"]["capabilities"]): RemoteWorkspaceAccess {
    const { workspaceId } = binding, actor = this.person(controllerId)!, sharing = this.sharing(binding)!, row = this.recorded(workspaceId);
    const facts = { ...this.launchFacts(controllerId, sharing), capabilities };
    const terminal = decideLaunch("terminal", facts);
    return {
      workspaceId, accessRevision: this.accessRevision(controllerId, binding),
      github: this.deps.db.prepare("SELECT project FROM host_repository_github WHERE repository_id = ?").pluck().get(binding.repositoryId) as string | undefined ?? null,
      may: {
        capabilities, share: sharing.owner === actor.accountId && sharing.projectId !== null, agents: decideLaunch("agent", facts).ok,
        terminal: !terminal.ok ? "none" : terminal.shell === "full" ? "full" : "isolated", untrackedFiles: capabilities.includes("read") && this.seesNewFiles(controllerId, binding),
      },
      sharing: {
        projectId: sharing.projectId, creator: this.named(sharing.creator.accountId), owner: this.named(sharing.owner), ownerRevision: row.owner_revision,
        visibility: sharing.visibility, sharedWith: sharing.sharedWith.map(id => this.named(id)), revision: row.revision,
      },
    };
  }

  /** Never cut: a directory names 200 people at most, its owner among them. */
  candidates(controllerId: string, binding: RemoteWorkspaceBinding): RemoteShareCandidates | null {
    const sharing = this.sharing(binding), members = this.held?.members ?? [];
    if (!sharing?.projectId || this.refusal(controllerId) || this.person(controllerId)?.accountId !== sharing.owner) return null;
    const { projectId, owner } = sharing;
    const people = members.filter(({ accountId }) => accountId !== owner && mayReceive(members, accountId, projectId))
      .map(({ accountId, name }) => ({ accountId, name })).sort((a, b) => a.name.localeCompare(b.name));
    return { project: this.held!.projects.find(row => row.projectId === projectId)?.name ?? "", people, cut: false };
  }

  /** By its owner alone. Whoever loses sight of it is told, and what they run there ends. */
  share(controllerId: string, binding: RemoteWorkspaceBinding, { visibility, accounts, expectedRevision }: WorkspaceShare): RemoteAuthorityRefusal | null {
    return this.changeWorkspace(controllerId, binding, sharing => {
      const { workspaceId } = binding, { db } = this.deps;
      if (accounts.some(id => id === sharing.owner || !this.mayReceive(id, sharing.projectId!))) return "access-changed";
      const moved = db.prepare(`UPDATE remote_workspace_access SET visible_since = CASE WHEN visibility = @visibility THEN visible_since ELSE revision + 1 END,
        visibility = @visibility, revision = revision + 1 WHERE workspace_id = @workspaceId AND revision = @expectedRevision`)
        .run({ visibility, workspaceId, expectedRevision }).changes;
      if (!moved) return "access-changed";
      for (const id of sharing.sharedWith) if (!accounts.includes(id))
        db.prepare("DELETE FROM remote_workspace_shares WHERE workspace_id = ? AND account_id = ?").run(workspaceId, id);
      for (const id of accounts) if (!sharing.sharedWith.includes(id))
        db.prepare("INSERT INTO remote_workspace_shares VALUES (?, ?, ?)").run(workspaceId, id, expectedRevision + 1);
      return null;
    });
  }

  /** By its owner alone, to someone who may see it in its project. Who else sees it stays as it was. */
  reassign(controllerId: string, binding: RemoteWorkspaceBinding, { toAccountId, expectedOwnerAccountId, expectedOwnerRevision }: WorkspaceReassign): RemoteAuthorityRefusal | null {
    return this.changeWorkspace(controllerId, binding, sharing => {
      const { workspaceId, repositoryId } = binding, { db } = this.deps;
      if (sharing.owner !== expectedOwnerAccountId || !this.mayReceive(toAccountId, sharing.projectId!)) return "access-changed";
      if (this.atLimit(toAccountId, repositoryId)) return "workspace-limit";
      const moved = db.prepare("UPDATE remote_workspace_access SET owner_account = ?, owner_revision = owner_revision + 1, revision = revision + 1 WHERE workspace_id = ? AND owner_revision = ?")
        .run(toAccountId, workspaceId, expectedOwnerRevision).changes;
      if (!moved) return "access-changed";
      db.prepare("DELETE FROM remote_workspace_shares WHERE workspace_id = ? AND account_id = ?").run(workspaceId, toAccountId);
      return null;
    });
  }

  private changeWorkspace(controllerId: string, binding: RemoteWorkspaceBinding, change: (sharing: HostWorkspaceSharing) => RemoteAuthorityRefusal | null): RemoteAuthorityRefusal | null {
    const failure = withImmediate(this.deps.db, () => {
      const sharing = this.sharing(binding);
      const refused = this.refusal(controllerId);
      if (refused) return refused;
      return !sharing?.projectId || this.person(controllerId)?.accountId !== sharing.owner ? "owner-required" : change(sharing);
    });
    if (!failure) this.onChange(this.deps.devices.activeControllerIds());
    return failure;
  }

  private mayReceive(accountId: string, projectId: string): boolean {
    return mayReceive(this.held?.members ?? [], accountId, projectId);
  }

  full(binding: RemoteWorkspaceBinding): boolean {
    const owner = this.sharing(binding)?.owner;
    return !!owner && this.atLimit(owner, binding.repositoryId);
  }

  /** Workspaces they own in this project here, a create still under way included and archived ones not. */
  private atLimit(accountId: string, repositoryId: string): boolean {
    const projectId = this.projectOf(repositoryId);
    const limit = this.held?.members.find(member => member.accountId === accountId)?.projects.find(project => project.projectId === projectId)?.workspaceLimit;
    if (limit === null || limit === undefined) return false;
    const owned = this.deps.db.prepare(`SELECT b.native_workspace_id AS native FROM remote_workspace_access a
      LEFT JOIN remote_workspace_bindings b ON b.workspace_id = a.workspace_id
      LEFT JOIN remote_workspace_reservations r ON r.workspace_id = a.workspace_id AND r.abandoned_at IS NULL AND b.workspace_id IS NULL
      JOIN host_repository_projects p ON p.repository_id = coalesce(b.repository_id, r.repository_id) AND p.project_id = ?
      WHERE a.owner_account = ? AND NOT EXISTS (SELECT 1 FROM remote_workspace_retirements t WHERE t.workspace_id = a.workspace_id)`).all(projectId, accountId) as { native: string | null }[];
    return owned.filter(({ native }) => native === null || !this.deps.archived?.(native)).length >= limit;
  }

  /**
   * Someone who lost a project loses what was shared with them in it, so being
   * let in again never brings it back. Its owner may share it again. Someone
   * taken off the machine also loses what they let agents from elsewhere do,
   * and the modes they chose last. What they allowed their agents for longer
   * than once goes with the project or with their full terminal.
   */
  dropLostShares(): void {
    const { db } = this.deps;
    withImmediate(db, () => {
      for (const table of ["host_automation", "host_person_modes"] as const)
        for (const id of db.prepare(`SELECT DISTINCT account_id FROM ${table}`).pluck().all() as string[])
          if (!this.held?.members.some(member => member.accountId === id)) db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(id);
      for (const { account_id: id, repository_id: repositoryId } of db.prepare("SELECT DISTINCT account_id, repository_id FROM host_kept_approvals").all() as { account_id: string; repository_id: string }[]) {
        const person = this.held?.members.find(member => member.accountId === id), projectId = this.projectOf(repositoryId);
        const stays = !!person && (this.held?.machine.kind === "personal" || (person.trusted && person.fullTerminal && person.projects.some(project => project.projectId === projectId)));
        if (!stays) db.prepare("DELETE FROM host_kept_approvals WHERE account_id = ? AND repository_id = ?").run(id, repositoryId);
      }
      const rows = db.prepare(`SELECT s.workspace_id, s.account_id, p.project_id FROM remote_workspace_shares s
        JOIN remote_workspace_bindings b ON b.workspace_id = s.workspace_id JOIN host_repository_projects p ON p.repository_id = b.repository_id`).all() as
        { workspace_id: string; account_id: string; project_id: string }[];
      const lost = rows.filter(row => !this.mayReceive(row.account_id, row.project_id));
      for (const row of lost) db.prepare("DELETE FROM remote_workspace_shares WHERE workspace_id = ? AND account_id = ?").run(row.workspace_id, row.account_id);
      for (const id of new Set(lost.map(row => row.workspace_id))) db.prepare(`UPDATE remote_workspace_access SET revision = revision + 1,
        visible_since = CASE WHEN EXISTS (SELECT 1 FROM remote_workspace_shares WHERE workspace_id = @id) THEN visible_since ELSE revision + 1 END,
        visibility = CASE WHEN EXISTS (SELECT 1 FROM remote_workspace_shares WHERE workspace_id = @id) THEN visibility ELSE 'private' END WHERE workspace_id = @id`).run({ id });
    });
  }

  /** Signs this machine's agents in, which everyone here then uses. */
  administers(controllerId: string): boolean {
    const role = this.person(controllerId)?.role;
    return this.held?.machine.kind === "personal" || role === "owner" || role === "admin";
  }

  private recorded(workspaceId: string) {
    return this.deps.db.prepare("SELECT owner_revision, revision, visible_since FROM remote_workspace_access WHERE workspace_id = ?").get(workspaceId) as
      { owner_revision: number; revision: number; visible_since: number };
  }

  named(accountId: string) {
    return { accountId, name: this.deps.db.prepare("SELECT name FROM host_people WHERE account_id = ?").pluck().get(accountId) as string | undefined ?? null };
  }

  private accepted(controllerId: string, consent: "untracked-files" | "full-terminal"): boolean {
    return this.deps.db.prepare("SELECT 1 FROM host_device_consents WHERE controller_id = ? AND consent = ? AND wording = ?")
      .get(controllerId, consent, consent === "full-terminal" ? FULL_TERMINAL_WORDING : 1) !== undefined;
  }

  launchFacts(controllerId: string, sharing: HostWorkspaceSharing | null): Omit<LaunchFacts, "capabilities"> {
    const person = this.person(controllerId) ?? null;
    // Asked only for a workspace this person sees: a hidden one costs as much as one that never was.
    const isolatedRan = !!sharing?.projectId && !!sharing.nativeWorkspaceId && this.deps.isolatedRan?.(sharing.nativeWorkspaceId) === true;
    return {
      machine: this.held?.machine.kind ?? "organization", person,
      fullTerminalAccepted: this.accepted(controllerId, "full-terminal"),
      isolatedTerminal: this.deps.isolatedTerminal?.(person?.trusted === false || isolatedRan) ?? "none", isolatedRan,
      owns: !!person && sharing?.owner === person.accountId,
      untrustedCanEdit: this.held ? untrustedCanEdit(this.held, sharing) : true,
    };
  }

  /** Records whose a new workspace is, private to them, with its reservation. */
  reserved({ operationId, workspaceId, repositoryId }: Pick<WorkspaceReservation, "operationId" | "workspaceId" | "repositoryId">): void {
    const receipt = this.deps.db.prepare("SELECT controller_id FROM remote_receipts WHERE operation_id = ?").get(operationId) as { controller_id: string } | undefined;
    const creator = receipt && !this.refusal(receipt.controller_id) ? this.member(receipt.controller_id, repositoryId) : undefined;
    if (!receipt || !creator) throw new Error("A workspace on an enrolled host needs the person who made it");
    if (this.atLimit(creator.accountId, repositoryId)) throw new WorkspaceLimitReached();
    this.deps.db.prepare("INSERT INTO remote_workspace_access (workspace_id, creator_account, creator_controller, owner_account) VALUES (?, ?, ?, ?)")
      .run(workspaceId, creator.accountId, receipt.controller_id, creator.accountId);
  }

  /**
   * The question to put to the control plane, in this host's own name. It may
   * wait for something newer, unless what is held needs proving again or
   * `atOnce` says so.
   */
  question(atOnce = false): DirectoryQuestion {
    const clock = this.clock;
    const wait = this.held !== null && (this.behind || !atOnce && !this.paused && this.age.within(Math.min(FRESH_MS, (this.held.maxAgeMs ?? Infinity) / 4)));
    const nonce = randomBytes(32).toString("base64url");
    const signed = hostSigned(this.deps.signer, REMOTE_DIRECTORY_CONTEXTS.request, {
      ...this.deps.identity, nonce, at: clock.wall(), formats: { ...REMOTE_DIRECTORY_FORMATS },
      keySequence: this.trust.sequence, after: wait ? this.held?.revision ?? null : null,
    });
    return { nonce, age: new DirectoryAge(clock), signed };
  }

  /**
   * Takes the answer to `question`. It decides from here on, even if it can't
   * be saved: a full disk must not keep a person's access. That error is
   * thrown after, so the host asks again. Then each device it changed
   * something for is told, and what it may no longer run ends.
   */
  take(reply: unknown, { nonce, age }: Pick<DirectoryQuestion, "nonce" | "age">): DirectoryTaken {
    const parsed = RemoteDirectoryReplySchema.safeParse(reply);
    if (!parsed.success) return { ok: false, reason: "invalid" };
    if (parsed.data.state === "unchanged") return { ok: true, changed: false, fresh: false };
    const trust = followKeys(this.trust, parsed.data.keys);
    const answer = acceptDirectory({
      signed: parsed.data.directory, trust, nonce, held: this.held,
      audience: { ...this.deps.identity, hostKey: this.deps.signer.publicKey },
    });
    this.behind = !answer.ok && answer.reason === "older";
    if (!answer.ok) return answer;
    if (answer.directory.machine.machineId !== this.machineId) return { ok: false, reason: "wrong-host" };
    this.trust = trust;
    this.held = answer.directory;
    this.paused = false;
    this.age = age;
    this.index();
    try {
      this.store.saveAnswer({ trust, directory: answer.directory, age: age.save() });
      if (answer.changed) this.dropLostShares();
    } finally {
      this.onTaken();
      this.tell();
      this.onRenewed();
    }
    return { ok: true, changed: answer.changed, fresh: true };
  }

  /**
   * Zeros paused connections between computers: from here on nobody is let in, whatever the directory held says, and
   * across a restart. Only a directory signed after that ends it. Throws, once everyone was told, when it can't be saved.
   */
  pause(): void {
    this.paused = true;
    try { this.store.pause(this.clock.wall()); } finally { this.tell(); }
  }

  /** Looks at the clocks. When the limit has just passed, everyone is refused already, and is told here. */
  look(): void {
    this.tell();
  }

  /** Keeps the age for the next start. */
  save(): void {
    this.store.saveAge(this.age.save());
  }

  private tell(): void {
    const changed = this.changed();
    if (changed.length) this.onChange(changed);
  }

  /** Which devices' own access differs from the last time this was asked. */
  private changed(): string[] {
    const now = new Map(this.deps.devices.activeControllerIds().map(id => {
      const person = this.person(id);
      return [id, canonicalRemoteJson([this.refusal(id), this.machine, person ? { ...person, devices: [] } : null])];
    }));
    const before = this.seen;
    this.seen = now;
    return [...now].filter(([id, access]) => before.has(id) && before.get(id) !== access).map(([id]) => id);
  }

  private get clock(): DirectoryClock { return this.deps.clock ?? ownClock; }

  private index(): void {
    this.people = new Map(this.held?.members.flatMap(person => person.devices.map(key => [key, person] as const)));
    for (const key of this.people.keys()) this.listed.add(key);
  }

  private person(controllerId: string): Person | undefined {
    const key = this.deps.devices.deviceKey(controllerId);
    return key ? this.people.get(key) : undefined;
  }

  private projectOf(repositoryId: string): string | undefined {
    return (this.deps.db.prepare("SELECT project_id FROM host_repository_projects WHERE repository_id = ?").get(repositoryId) as { project_id: string } | undefined)?.project_id;
  }
}
