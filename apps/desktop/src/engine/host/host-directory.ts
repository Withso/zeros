import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { withImmediate } from "./host-db";
import type { RemoteAccessFrame, RemoteAuthorityRefusal, RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import {
  REMOTE_DIRECTORY_CONTEXTS, REMOTE_DIRECTORY_FORMATS, RemoteDirectoryReplySchema,
  type RemoteDirectory, type RemoteSignedText,
} from "@zeros/protocol/remote-directory";
import { canonicalRemoteJson, RemoteCapabilitySchema, type RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import type { WorkspaceReservation } from "./bindings";
import { DirectoryAge, type DirectoryClock } from "./directory-age";
import { HostDirectoryStore } from "./directory-store";
import { acceptDirectory, followKeys, type DirectoryRefusal, type DirectoryTrust } from "./directory-trust";
import { untrustedCanEdit, type LaunchFacts, type TerminalIsolation } from "./launch-decision";
import type { HostAccessDirectory, HostMember, HostWorkspaceSharing } from "./workspace-access";

type Person = RemoteDirectory["members"][number];
type AccessRow = {
  creator_account: string; creator_controller: string | null; owner_account: string; visibility: HostWorkspaceSharing["visibility"];
};

export interface HostDirectoryDeps {
  db: Database.Database;
  identity: { hostId: string; profileId: string };
  signer: RemoteDeviceSigner;
  /** Paired devices that may still connect, and the key each one proves. */
  devices: { activeControllerIds(): string[]; deviceKey(controllerId: string): string | undefined; pairedAt(controllerId: string): number | undefined };
  clock?: DirectoryClock;
  /** Read when a terminal is asked for, since the host's shell is found after this. */
  isolatedTerminal?: () => TerminalIsolation;
}
/** `age` counts from when it was asked, so an answer held back on the way is as old as its question. */
export interface DirectoryQuestion { nonce: string; age: DirectoryAge; signed: RemoteSignedText }
/** `fresh` false: nothing newer yet, which proves nothing, so the directory held keeps ageing. */
export type DirectoryTaken = { ok: true; changed: boolean; fresh: boolean } | { ok: false; reason: DirectoryRefusal };

/** A fresh copy is asked for this often, and at least four times within the age limit. */
const FRESH_MS = 60 * 60_000;
/** How long a device's own app has to be named by the directory after it was paired. */
const LISTING_MS = 10 * 60_000;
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
  private people = new Map<string, Person>();
  private readonly listed = new Set<string>();
  private seen = new Map<string, string>();
  /** The control plane knew less than this host, as after a restored backup. Told so, it answers with a higher revision. */
  private behind = false;

  /** Null on a host nobody enrolled: grants alone decide there. */
  static open(deps: HostDirectoryDeps): HostDirectory | null {
    const store = new HostDirectoryStore(deps.db);
    const saved = store.read();
    if (!saved) return null;
    const { machineId, origin, trust, directory, age } = saved;
    return new HostDirectory(deps, store, machineId, origin, trust, directory, new DirectoryAge(deps.clock ?? ownClock, age));
  }

  private constructor(
    private readonly deps: HostDirectoryDeps, private readonly store: HostDirectoryStore, private readonly machineId: string,
    readonly origin: string, private trust: DirectoryTrust, private held: RemoteDirectory | null, private age: DirectoryAge,
  ) {
    this.index();
    this.changed();
  }

  get machine(): HostAccessDirectory["machine"] {
    return this.held ? { kind: this.held.machine.kind, id: this.held.machine.ownerId } : null;
  }

  /** `directory-required` and `directory-expired` are everyone's: nobody lost access, the host just can't tell who has it. */
  refusal(controllerId: string): RemoteAuthorityRefusal | null {
    if (!this.held) return "directory-required";
    if (!this.age.within(this.held.maxAgeMs)) return "directory-expired";
    if (this.person(controllerId)) return null;
    const key = this.deps.devices.deviceKey(controllerId), pairedAt = this.deps.devices.pairedAt(controllerId);
    const since = pairedAt === undefined ? Infinity : this.clock.wall() - pairedAt;
    return key && !this.listed.has(key) && since >= 0 && since < LISTING_MS ? "device-not-listed" : "not-a-member";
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

  sharing(binding: RemoteWorkspaceBinding): HostWorkspaceSharing | undefined {
    const projectId = this.held?.machine.kind === "personal" ? null : this.projectOf(binding.repositoryId);
    const row = projectId !== undefined && this.deps.db.prepare("SELECT * FROM remote_workspace_access WHERE workspace_id = ?").get(binding.workspaceId) as AccessRow | undefined;
    if (projectId === undefined || !row) return undefined;
    const sharedWith = row.visibility !== "shared" ? [] : (this.deps.db.prepare(
      "SELECT account_id FROM remote_workspace_shares WHERE workspace_id = ?").all(binding.workspaceId) as { account_id: string }[]).map(share => share.account_id);
    return { projectId, owner: row.owner_account, visibility: row.visibility, sharedWith,
      creator: { accountId: row.creator_account, device: row.creator_controller } };
  }

  frame(controllerId: string): RemoteAccessFrame {
    const person = !this.refusal(controllerId) && this.person(controllerId);
    const machine = this.held?.machine;
    return {
      type: "access", account: person ? { accountId: person.accountId, name: person.name } : null,
      machine: machine ? { kind: machine.kind, offlineHistory: machine.offlineHistory } : null,
      expiresInMs: this.held?.maxAgeMs == null ? null : Math.max(0, Math.floor(this.held.maxAgeMs - this.age.now())),
      changed: [], removed: [],
    };
  }

  view(controllerId: string, binding: RemoteWorkspaceBinding, capabilities: RemoteWorkspaceAccess["may"]["capabilities"]): RemoteWorkspaceAccess {
    const db = this.deps.db;
    const { workspaceId } = binding;
    const actor = this.person(controllerId)!;
    const sharing = this.sharing(binding)!;
    const row = db.prepare("SELECT owner_revision, revision FROM remote_workspace_access WHERE workspace_id = ?")
      .get(workspaceId) as { owner_revision: number; revision: number };
    const person = (accountId: string) => ({ accountId, name: db.prepare<[string], { name: string }>(
      "SELECT name FROM host_people WHERE account_id = ?").get(accountId)?.name ?? null });
    const owner = sharing.owner === actor.accountId;
    const project = actor.projects.find(p => p.projectId === sharing.projectId);
    const since = db.prepare("SELECT since FROM remote_workspace_shares WHERE workspace_id = ? AND account_id = ?")
      .get(workspaceId, actor.accountId);
    const may = {
      capabilities, share: owner && !!project, agents: capabilities.includes("run-agent"),
      terminal: !capabilities.includes("terminal") ? "none" as const : actor.fullTerminal ? "full" as const : "isolated" as const,
      untrackedFiles: capabilities.includes("edit"),
    };
    const accessRevision = createHash("sha256").update(canonicalRemoteJson([
      workspaceId, binding.generation, actor.accountId, project?.revision ?? null, may, owner ? row.owner_revision : since ?? row.revision,
    ])).digest("hex");
    return { workspaceId, accessRevision, may, sharing: {
      projectId: sharing.projectId, creator: person(sharing.creator.accountId), owner: person(sharing.owner), ownerRevision: row.owner_revision,
      visibility: sharing.visibility, sharedWith: sharing.sharedWith.map(person), revision: row.revision,
    } };
  }

  share(controllerId: string, binding: RemoteWorkspaceBinding, change: Parameters<NonNullable<HostAccessDirectory["share"]>>[2]): RemoteAuthorityRefusal | null {
    const db = this.deps.db;
    const { workspaceId } = binding;
    const failure = withImmediate(db, () => {
      const sharing = this.sharing(binding);
      if (!sharing || this.refusal(controllerId) || this.person(controllerId)?.accountId !== sharing.owner) return "owner-required";
      if (!sharing.projectId || change.accounts.some(id => id === sharing.owner ||
          !this.held?.members.some(m => m.accountId === id && m.projects.some(p =>
            p.projectId === sharing.projectId && p.otherWorkspaces && p.capabilities.includes("read"))))) return "access-changed";
      if (!db.prepare("UPDATE remote_workspace_access SET visibility = ?, revision = revision + 1 WHERE workspace_id = ? AND revision = ?")
        .run(change.visibility, workspaceId, change.expectedRevision).changes) return "access-changed";
      for (const id of sharing.sharedWith) if (!change.accounts.includes(id))
        db.prepare("DELETE FROM remote_workspace_shares WHERE workspace_id = ? AND account_id = ?").run(workspaceId, id);
      for (const id of change.accounts) if (!sharing.sharedWith.includes(id))
        db.prepare("INSERT INTO remote_workspace_shares VALUES (?, ?, ?)").run(workspaceId, id, change.expectedRevision + 1);
      return null;
    });
    if (!failure) this.onChange(this.deps.devices.activeControllerIds());
    return failure;
  }

  launchFacts(controllerId: string, sharing: HostWorkspaceSharing | null): Omit<LaunchFacts, "capabilities"> {
    const person = this.person(controllerId) ?? null;
    return {
      machine: this.held?.machine.kind ?? "organization", person,
      fullTerminalAccepted: this.deps.db.prepare("SELECT 1 FROM host_device_consents WHERE controller_id = ? AND consent = 'full-terminal'").get(controllerId) !== undefined,
      isolatedTerminal: this.deps.isolatedTerminal?.() ?? "none",
      untrustedCanEdit: this.held ? untrustedCanEdit(this.held, sharing) : true,
    };
  }

  /** Records whose a new workspace is, private to them, with its reservation. */
  reserved({ operationId, workspaceId, repositoryId }: Pick<WorkspaceReservation, "operationId" | "workspaceId" | "repositoryId">): void {
    const receipt = this.deps.db.prepare("SELECT controller_id FROM remote_receipts WHERE operation_id = ?").get(operationId) as { controller_id: string } | undefined;
    const creator = receipt && !this.refusal(receipt.controller_id) ? this.member(receipt.controller_id, repositoryId) : undefined;
    if (!receipt || !creator) throw new Error("A workspace on an enrolled host needs the person who made it");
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
    const wait = this.held !== null && (this.behind || !atOnce && this.age.within(Math.min(FRESH_MS, (this.held.maxAgeMs ?? Infinity) / 4)));
    const nonce = randomBytes(32).toString("base64url");
    const payload = canonicalRemoteJson({
      ...this.deps.identity, nonce, at: clock.wall(), formats: { ...REMOTE_DIRECTORY_FORMATS },
      keySequence: this.trust.sequence, after: wait ? this.held?.revision ?? null : null,
    });
    const { publicKey } = this.deps.signer;
    return {
      nonce, age: new DirectoryAge(clock),
      signed: {
        payload, keyId: createHash("sha256").update(publicKey).digest("base64url").slice(0, 16),
        signature: this.deps.signer.sign(Buffer.from(`${REMOTE_DIRECTORY_CONTEXTS.request}\0${payload}`, "utf8")),
      },
    };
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
    this.age = age;
    this.index();
    try {
      this.store.saveAnswer({ trust, directory: answer.directory, age: age.save() });
    } finally {
      this.tell();
    }
    return { ok: true, changed: answer.changed, fresh: true };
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
    for (const key of this.people.keys()) this.listed.add(key);
    this.people = new Map(this.held?.members.flatMap(person => person.devices.map(key => [key, person] as const)));
  }

  private person(controllerId: string): Person | undefined {
    const key = this.deps.devices.deviceKey(controllerId);
    return key ? this.people.get(key) : undefined;
  }

  private projectOf(repositoryId: string): string | undefined {
    return (this.deps.db.prepare("SELECT project_id FROM host_repository_projects WHERE repository_id = ?").get(repositoryId) as { project_id: string } | undefined)?.project_id;
  }
}
