import type Database from "better-sqlite3";
import type { z } from "zod";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import {
  RemoteMachineDetailSchema, RemoteMachineEnrolledSchema, remoteMachineHostProof, type RemoteMachineDetail, type RemoteMachinePersonSchema,
} from "@zeros/protocol/remote-machines";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import type { VerifiedCliAccount } from "../../cli-account";
import type { HostDirectory } from "./host-directory";
import { HostDirectoryStore } from "./directory-store";
import { hostDeviceSigner, type HostKeyStore } from "./device-key-store";
import { readHostIdentity, withImmediate, type HostIdentity } from "./host-db";
import { canEdit, mayReceive } from "./launch-decision";
import { askDirectoryAt, DIRECTORY_PROBLEM_TEXT, type AskDirectory, type DirectoryProblem } from "./directory-requests";
import { HANDOVER_PROBLEM_TEXT, type HandoverProblem } from "./handover-requests";
import { askAddingAt, HostAdding } from "./adding";
import { NamedRoom, nameRoom } from "./named-room";

/** A reason written for the person at the terminal. */
export class EnrollmentError extends Error {}

/** What this host itself records. Its people and their projects are the control plane's to say. */
export interface EnrollmentView {
  machineId: string;
  /** The control plane this host asks. */
  origin: string;
  /** From the directory it holds. Null until the first one. */
  kind: "personal" | "organization" | null;
  /** The account a personal computer belongs to, from that directory. */
  owner?: string;
  revision: number | null;
  directoryExpired?: true;
  repositories: Array<{ repositoryId: string; projectId: string | null }>;
}
export interface EditableWorkspace { workspaceId: string; repositoryId: string }
/** Null `owner`: made before this host was enrolled. `here`: still one of its people. Never a title, branch or path. */
export interface OwnedWorkspace extends EditableWorkspace { owner: { accountId: string; name: string | null; here: boolean } | null }
/** `trusted`: whoever had it last is trusted here, so what they left needs no second look. */
/** `isolated`: only a closed space keeps them apart here, and that shows them the whole folder. */
export interface Assigned { name: string; trusted: boolean; isolated?: true }

/** The enrollment as `host.db` records it, for a host that is running or not. */
export class HostEnrollments {
  /** After a repository moved to another project, or a workspace to another owner: who may use it changed. */
  onChanged: () => void = () => undefined;
  private readonly store: HostDirectoryStore;

  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now,
    private readonly directory?: Pick<HostDirectory, "expired"> | null) {
    this.store = new HostDirectoryStore(db);
  }

  show(): EnrollmentView | null {
    const held = this.store.read();
    if (!held) return null;
    const placed = this.store.placed(), machine = held.directory?.machine;
    return {
      machineId: held.machineId, origin: held.origin, kind: machine?.kind ?? null, ...(machine?.kind === "personal" && { owner: machine.ownerId }), revision: held.directory?.revision ?? null,
      ...(this.directory?.expired && { directoryExpired: true }),
      repositories: this.approved().map(repositoryId => ({ repositoryId, projectId: placed.get(repositoryId) ?? null })),
    };
  }

  place(repositoryId: string, projectId: string | null): void {
    const held = this.store.read();
    if (!held) throw new EnrollmentError("This host is not enrolled, so its repositories need no project.");
    if (held.directory?.machine.kind === "personal") throw new EnrollmentError("A personal computer has no projects: its owner sees every workspace on it.");
    if (!this.approved().includes(repositoryId)) throw new EnrollmentError(`No approved repository ${repositoryId} is on this host.`);
    this.store.place(repositoryId, projectId, this.now());
    this.onChanged();
  }

  /** Workspaces here that this person can change files in now. */
  editable(accountId: string): EditableWorkspace[] {
    const person = this.store.read()?.directory?.members.find(member => member.accountId === accountId);
    if (!person) return [];
    const placed = this.store.placed();
    const shares = this.db.prepare("SELECT account_id FROM remote_workspace_shares WHERE workspace_id = ?");
    const rows = this.db.prepare(`SELECT b.workspace_id, b.repository_id, a.owner_account, a.visibility FROM remote_workspace_bindings b
      JOIN remote_workspace_access a ON a.workspace_id = b.workspace_id
      WHERE NOT EXISTS (SELECT 1 FROM remote_workspace_retirements t WHERE t.workspace_id = b.workspace_id) ORDER BY b.repository_id, b.workspace_id`).all() as
      Array<{ workspace_id: string; repository_id: string; owner_account: string; visibility: "private" | "shared" | "project" }>;
    return rows.filter(row => canEdit(person, {
      projectId: placed.get(row.repository_id) ?? "", owner: row.owner_account, visibility: row.visibility,
      sharedWith: (shares.all(row.workspace_id) as { account_id: string }[]).map(share => share.account_id),
    })).map(row => ({ workspaceId: row.workspace_id, repositoryId: row.repository_id }));
  }

  /** Every workspace still in use here and whose it is, for this computer's administrator. */
  owners(): OwnedWorkspace[] {
    const members = this.enrolledHost().directory?.members ?? [];
    return (this.db.prepare(`SELECT b.workspace_id, b.repository_id, a.owner_account, p.name FROM remote_workspace_bindings b
      LEFT JOIN remote_workspace_access a ON a.workspace_id = b.workspace_id LEFT JOIN host_people p ON p.account_id = a.owner_account
      WHERE NOT EXISTS (SELECT 1 FROM remote_workspace_retirements t WHERE t.workspace_id = b.workspace_id) ORDER BY b.repository_id, b.workspace_id`).all() as
      Array<{ workspace_id: string; repository_id: string; owner_account: string | null; name: string | null }>).map(row => ({
      workspaceId: row.workspace_id, repositoryId: row.repository_id,
      owner: row.owner_account === null ? null : { accountId: row.owner_account, name: row.name, here: members.some(member => member.accountId === row.owner_account) },
    }));
  }

  /**
   * This computer's administrator gives a workspace an owner: one its owner
   * left behind, or one made before the host was enrolled. Remotely only its
   * owner can. Their own limit does not stop it, and who else sees it stays.
   */
  assign(workspaceId: string, accountId: string): Assigned {
    const { directory } = this.enrolledHost();
    if (directory?.machine.kind !== "organization") throw new EnrollmentError("Every workspace on a personal computer is its owner's.");
    const workspace = this.owners().find(row => row.workspaceId === workspaceId);
    if (!workspace) throw new EnrollmentError(`No such workspace ${workspaceId} is in use on this host. List them with zeros host workspaces owners.`);
    const project = this.store.placed().get(workspace.repositoryId);
    if (!project) throw new EnrollmentError(`Repository ${workspace.repositoryId} is in no project, so nobody would see it. Place it first with zeros host repositories place.`);
    const person = directory.members.find(member => member.accountId === accountId);
    if (!person || !mayReceive(directory.members, accountId, project))
      throw new EnrollmentError("That person can't see workspaces of this project here. Let them in first with zeros host people set.");
    const before = directory.members.find(member => member.accountId === workspace.owner?.accountId);
    withImmediate(this.db, () => {
      this.db.prepare("INSERT INTO remote_workspace_access (workspace_id, creator_account, owner_account) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(workspaceId, accountId, accountId);
      this.db.prepare("UPDATE remote_workspace_access SET owner_account = ?, owner_revision = owner_revision + 1, revision = revision + 1 WHERE workspace_id = ? AND owner_account <> ?")
        .run(accountId, workspaceId, accountId);
      this.db.prepare("DELETE FROM remote_workspace_shares WHERE workspace_id = ? AND account_id = ?").run(workspaceId, accountId);
    });
    this.onChanged();
    return { name: person.name, trusted: workspace.owner?.accountId === accountId || before?.trusted === true,
      ...(!person.trusted && person.projects.some(row => row.projectId === project && row.capabilities.includes("terminal")) && { isolated: true as const }) };
  }

  private enrolledHost() {
    const held = this.store.read();
    if (!held) throw new EnrollmentError("This host is not enrolled. Each paired device's own access decides.");
    return held;
  }

  private approved(): string[] {
    return (this.db.prepare("SELECT repository_id FROM host_repositories WHERE retired_at IS NULL ORDER BY repository_id").all() as { repository_id: string }[])
      .map(row => row.repository_id);
  }
}

export type EnrollmentAccount = Pick<VerifiedCliAccount, "accountId" | "base" | "serverNow" | "machineRequest">;
export type MachinePerson = z.infer<typeof RemoteMachinePersonSchema>;

/** What each refusal means to the person who asked. Anything else is worth another try. */
const REFUSED: Record<string, string> = {
  forbidden: "Only an administrator of this organization can do that.",
  not_found: "Zeros has no such computer, organization, person or project for this login.",
  machine_already_enrolled: "This computer is already enrolled by someone else. They must release it first.",
  machine_limit: "That is more than one computer, person or organization can have. Remove something first.",
  machine_clock_wrong: "This computer's clock is wrong. Correct it, then try again.",
  machine_proof_invalid: "Zeros did not accept this host's key.",
  machine_trust_off: "This computer does not allow trusted people yet. Turn that on first: zeros host people trust on.",
  machine_directory_full: "This computer has too many people and projects for one list. Remove some first.",
  machine_personal: "This is a personal computer: only its owner uses it.",
  "remote-access-paused": REMOTE_AUTHORITY_REFUSALS["remote-access-paused"],
  project_name_taken: "This organization already has a project with that name.",
};

/** Zeros' own answers about one enrolled computer, as the signed-in person. */
export class MachineAdministration {
  constructor(private readonly account: EnrollmentAccount, private readonly machineId: string) {}

  async detail(): Promise<RemoteMachineDetail> {
    return RemoteMachineDetailSchema.parse(await ask(this.account, "GET", this.path()));
  }
  async settings(change: Record<string, unknown>) { await ask(this.account, "PATCH", this.path(), change); }
  async setPerson(accountId: string, person: MachinePerson) { await ask(this.account, "PUT", this.path(`/people/${accountId}`), person); }
  async removePerson(accountId: string) { await ask(this.account, "DELETE", this.path(`/people/${accountId}`)); }
  async addProject(name: string): Promise<string> {
    return ((await ask(this.account, "POST", this.path("/projects"), { name })) as { projectId: string }).projectId;
  }
  async release() { await ask(this.account, "DELETE", this.path()); }

  private path(rest = "") { return `/v1/remote-hosts/machines/${this.machineId}${rest}`; }
}

/**
 * Enrolls this host for `organizationId`, or as the signed-in person's own
 * computer. The host's key signs for exactly that. A lost answer is safe: asked
 * again, Zeros names the same machine.
 */
export async function enrollHost(db: Database.Database, identity: HostIdentity, signer: RemoteDeviceSigner, account: EnrollmentAccount,
  { organizationId, name }: { organizationId: string | null; name: string }): Promise<string> {
  const store = new HostDirectoryStore(db);
  if (store.read()) throw new EnrollmentError("This host is already enrolled. Release it first: zeros host release.");
  const { hostId, profileId } = identity, at = Math.round(account.serverNow?.() ?? Date.now());
  const proof = remoteMachineHostProof({ accountId: account.accountId, organizationId, hostId, profileId, at });
  const enrolled = RemoteMachineEnrolledSchema.parse(await ask(account, "POST", "/v1/remote-hosts/machines", {
    organizationId, hostId, profileId, hostKey: signer.publicKey, name, at, signature: signer.sign(Buffer.from(proof, "utf8")),
  }));
  store.enroll({
    machineId: enrolled.machineId, origin: account.base, trust: enrolled.trust, personalOwner: organizationId ? null : account.accountId,
  }, Date.now());
  return enrolled.machineId;
}

type Method = Parameters<NonNullable<EnrollmentAccount["machineRequest"]>>[0];
async function ask(account: EnrollmentAccount, method: Method, path: string, body?: unknown): Promise<unknown> {
  if (!account.machineRequest) throw new EnrollmentError("This Zeros login cannot manage computers.");
  const reply = await account.machineRequest(method, path, body);
  if (reply.status >= 200 && reply.status < 300) return reply.data;
  if (reply.status === 404 && !reply.code) throw new EnrollmentError("This Zeros server does not enroll computers.");
  throw new EnrollmentError((reply.code && REFUSED[reply.code]) ?? "Zeros did not confirm that. Try again.");
}

/** How this computer tells Zeros its Relay room, and hears whether it was removed. Null: nobody enrolled it. */
export function enrolledRoom(db: Database.Database, keys: HostKeyStore, room: { roomId: string; slot: string } | null, signal: AbortSignal) {
  const enrolled = new HostDirectoryStore(db).read(), identity = readHostIdentity(db);
  if (!enrolled || !identity) return null;
  const signer = hostDeviceSigner(db, keys);
  return { machine: { hostId: identity.hostId, profileId: identity.profileId }, name: () => nameRoom({ origin: enrolled.origin, identity, signer, room, signal }) };
}

/** The questions of a host that runs by itself: it also hears there that its owner removed the computer. */
export class EnrolledHost {
  private named?: NamedRoom;
  private people?: HostDirectoryStore;
  private send?: AskDirectory;
  private letIn: boolean | null = null;
  /** Adds a device that its owner asks for through Zeros, while setup waits. */
  adding?: HostAdding;

  constructor(private readonly deps: { say(line: string): void; removed(): void; signal: AbortSignal; pairing?: Pick<ConstructorParameters<typeof HostAdding>[0], "busy" | "invite"> }) {}

  readonly directory = {
    problem: (reason: DirectoryProblem) => {
      this.deps.say(DIRECTORY_PROBLEM_TEXT[reason]);
      if (reason === "refused") void this.tell();
    },
    ask: (...[question, signal]: Parameters<AskDirectory>) => {
      // The answer before this one is saved by now.
      const before = this.letIn;
      this.letIn = this.listed();
      if (this.letIn === false && before !== false) void this.tell();
      return (this.send ??= askDirectoryAt(this.people!.read()!.origin, {
        reportRoom: () => { void this.named?.requested().catch(() => {}); },
      }))(question, signal);
    },
  };

  /** Work that agents hand to it, asked of the same Zeros. */
  readonly handovers = {
    problem: (reason: HandoverProblem) => {
      const line = HANDOVER_PROBLEM_TEXT[reason];
      if (line) this.deps.say(line);
    },
  };

  /** With this start's Relay room, or none. Undefined: a room nobody can name. */
  open(db: Database.Database, keys: HostKeyStore, room: { roomId: string; slot: string } | null | undefined) {
    const { signal, removed } = this.deps;
    this.people = new HostDirectoryStore(db);
    if (room === undefined) return;
    const own = enrolledRoom(db, keys, room, signal);
    if (!own) return;
    this.letIn = this.listed();
    this.named = new NamedRoom({ signal, name: own.name, removed });
    const { people, deps: { pairing } } = this, identity = readHostIdentity(db), origin = people.read()?.origin;
    if (!pairing || !identity || !origin) return;
    this.adding = new HostAdding({ ...pairing, identity, signer: hostDeviceSigner(db, keys), server: askAddingAt(origin), machine: () => {
      const { machineId, directory } = people.read() ?? {};
      return machineId && directory?.machine.kind === "personal" ? { machineId, ownerId: directory.machine.ownerId } : null;
    } });
    signal.addEventListener("abort", () => this.adding?.stop(), { once: true });
  }

  async tell() { return this.named?.tell(); }

  private listed() { return this.people?.read()?.directory?.members.some(member => member.devices.length > 0) ?? null; }
}
