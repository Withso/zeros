import { screenShare } from "./screen-share.js";
import { organizationRoom, selectUsage } from "./usage.js";
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { z } from "zod";
import { audit } from "../audit.js";
import { HttpError, requireOrganizationRole, roleAtLeast, type OrganizationRole } from "../authz.js";
import { ed25519Verified } from "../cloud/local-commands/machines.js";
import { withSystemTx, type Tx } from "../db.js";
import { githubGitAuthor } from "../github-git-author.js";
import { heldOpen } from "../request-timing.js";
import {
  REMOTE_DIRECTORY_CONTEXTS, REMOTE_DIRECTORY_DEFAULT_AGE_MS, directoryFormatFor, REMOTE_DIRECTORY_FORMATS, REMOTE_DIRECTORY_MAX_BYTES,
  RemoteDirectoryRequestSchema, type RemoteDirectory, type RemoteDirectoryReply, type SignedText,
} from "./directory-contract.js";
import type { DirectorySigner } from "./directory-signer.js";
import {
  REMOTE_MACHINE_CONTEXTS, REMOTE_MACHINE_PROOF_MS, REMOTE_PERSONAL_MACHINE_LIMIT, remoteMachineDeviceProof, remoteMachineHostProof, RemoteMachineRoomSchema,
  type RemoteMachine, type RemoteMachineDetail, type RemoteMachineDeviceSchema, type RemoteMachineEnrollSchema,
  type RemoteMachinePersonSchema, type RemoteMachineProjectSchema, type RemoteMachineSettingsSchema,
} from "./machine-contract.js";
import type { MachineScope, RemoteMachineSignals } from "./machine-signals.js";
import { requireNotPaused } from "./pause.js";
import { MAY_CONNECT } from "./staff.js";

type Input<T extends z.ZodType> = z.infer<T>;
export type MachineRow = {
  id: string; org_id: string | null; owner_user_id: string | null; host_id: string; profile_id: string; host_key: string; name: string | null;
  trusted_people: boolean; offline_history: "allowed" | "prohibited"; max_age_ms: string | null; automatic_updates: boolean; agents_from_elsewhere: boolean; revision: string; facts_sha256: Buffer | null;
  last_answered_at: Date | null; released_at: Date | null; room_id: string | null; room_slot: string | null;
};
export type MachineRoom = { roomId: string; slot: string };
type Facts = Omit<RemoteDirectory, "format" | "audience" | "revision" | "nonce" | "issuedAt">;
type Capabilities = RemoteDirectory["members"][number]["projects"][number]["capabilities"];

export const REMOTE_MACHINE_LIMITS = Object.freeze({ organization: 200, personal: REMOTE_PERSONAL_MACHINE_LIMIT, people: 200, projects: 200, devices: 20 });
/** What an administrator may use of the largest directory a host reads. The rest is for names that grow later. */
const EDIT_BYTES = REMOTE_DIRECTORY_MAX_BYTES - 64 * 1024;
const HOLD_MS = 25_000, SEEN_MS = 5 * 60_000;
/** Moves past every number used before it, also after a backup was restored. */
const NEXT = (old: string, atLeast = "0") => `greatest(${old} + 1, ${atLeast}, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)`;

const notFound = () => new HttpError(404, "not_found", "Computer not found");
const proofInvalid = () => new HttpError(403, "machine_proof_invalid", "The key did not sign this request");
const limited = (what: string) => new HttpError(409, "machine_limit", `This computer has reached its limit of ${what}`);
const tooLarge = () => new HttpError(409, "machine_directory_full",
  "This computer has too many people and projects for one list. Remove some people or projects first.");
const changed = () => new HttpError(409, "machine_changed", "Who can use this computer changed. Check it, then try again.");
export const released = () => new HttpError(410, "machine_released", "This computer was removed from its owner's account");

/** The latest record of a host. One that was released and enrolled again has two. */
const OF_HOST = "SELECT * FROM remote_machines WHERE host_id = $1 AND profile_id = $2 ORDER BY released_at DESC NULLS FIRST LIMIT 1";
/** `room` is this computer's from now on. A record from before it was released can still name it, and must not end it. */
async function takeRoom(tx: Tx, machine: MachineRow, room: MachineRoom | null): Promise<void> {
  if (room) await tx.query("UPDATE remote_machines SET room_id = NULL, room_slot = NULL WHERE owner_user_id = $1 AND room_id = $2 AND id <> $3",
    [machine.owner_user_id, room.roomId, machine.id]);
  await tx.query("UPDATE remote_machines SET room_id = $2, room_slot = $3 WHERE id = $1", [machine.id, room?.roomId ?? null, room?.slot ?? null]);
}

/**
 * Refuses a Relay room for a computer of this person that was released, and
 * notes the one that is about to be registered. A computer Zeros doesn't know
 * is as before.
 */
export async function admitMachineToRelay(tx: Tx, userId: string, { hostId, profileId }: { hostId: string; profileId: string }, room?: MachineRoom, countUsage = false): Promise<void> {
  const machine = (await tx.query<MachineRow>(`${OF_HOST} FOR UPDATE`, [hostId, profileId])).rows[0];
  if (countUsage && machine?.org_id && !machine.released_at && room) {
    // Only a signed room statement can put this ticket into use.
    await tx.query(`INSERT INTO remote_usage_rooms(machine_id, pending_by, pending_room_id, pending_slot)
      SELECT $1, user_id, $4, $5 FROM organization_members WHERE user_id=$2 AND org_id=$3 AND role IN ('owner','admin')
      ON CONFLICT (machine_id) DO UPDATE SET pending_by=excluded.pending_by, pending_room_id=$4, pending_slot=$5`,
    [machine.id, userId, machine.org_id, room.roomId, room.slot]);
    return;
  }
  if (machine?.owner_user_id !== userId) return;
  if (machine.released_at) throw released();
  if (room) await takeRoom(tx, machine, room);
}

type PersonTerms = Pick<Input<typeof RemoteMachinePersonSchema>, "trusted" | "fullTerminal" | "projects">;
const sameTerms = (one: PersonTerms | null, other: PersonTerms | null) => {
  const text = (terms: PersonTerms | null) => JSON.stringify(terms && [terms.trusted, terms.fullTerminal, terms.projects
    .map(row => [row.projectId, [...row.capabilities].sort(), row.otherWorkspaces, row.workspaceLimit]).sort(([a], [b]) => String(a) < String(b) ? -1 : 1)]);
  return text(one) === text(other);
};
const kindOf = (row: Pick<MachineRow, "org_id">) => row.org_id ? "organization" as const : "personal" as const;

/** A name as a host shows it: no character that hides or reorders others, and never an email address instead. */
const shown = (name: string | null, otherwise: string) =>
  [...(name ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")].slice(0, 200).join("").trim() || otherwise;

/** Everything a machine's directory says, in one fixed order, so equal facts are equal text. */
async function factsOf(tx: Tx, machine: MachineRow): Promise<Facts> {
  const organization = machine.org_id !== null;
  const people = organization ? (await tx.query<{ id: string; name: string | null; role: OrganizationRole; trusted: boolean; full_terminal: boolean }>(`
    SELECT u.id, u.display_name AS name, m.role, p.trusted, p.full_terminal
    FROM remote_machine_people p JOIN organization_members m ON m.org_id = p.org_id AND m.user_id = p.user_id
      JOIN organizations o ON o.id = p.org_id AND o.deleted_at IS NULL
      JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL AND u.auth_status = 'active'
    WHERE p.machine_id = $1 AND $2::boolean ORDER BY u.id`, [machine.id, machine.released_at === null])).rows
    : (await tx.query<{ id: string; name: string | null; role: OrganizationRole; trusted: boolean; full_terminal: boolean }>(
      "SELECT id, display_name AS name, 'owner' AS role, false AS trusted, false AS full_terminal FROM users WHERE id = $1", [machine.owner_user_id])).rows;
  const ids = people.map(person => person.id);
  const devices = (await tx.query<{ user_id: string; device_key: string }>(`SELECT d.user_id, d.device_key FROM remote_machine_devices d
    JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL AND u.auth_status = 'active' AND ${MAY_CONNECT("u")}
    WHERE d.machine_id = $1 ORDER BY d.device_key`, [machine.id])).rows;
  const access = organization ? (await tx.query<{ user_id: string; project_id: string; name: string; revision: string; capabilities: Capabilities;
    other_workspaces: boolean; workspace_limit: number | null }>(`
    SELECT a.user_id, a.project_id, c.name, a.revision, a.capabilities, a.other_workspaces, a.workspace_limit
    FROM remote_machine_projects a JOIN cloud_projects c ON c.id = a.project_id AND c.org_id = $2 AND c.level = 'organization'
    WHERE a.machine_id = $1 AND a.user_id = ANY($3) ORDER BY a.project_id`, [machine.id, machine.org_id, ids])).rows : [];
  const authors = new Map((await tx.query<{ owner_user_id: string; github_user_id: string | null; github_login: string; git_author_name: string | null }>(
    "SELECT owner_user_id, github_user_id, github_login, git_author_name FROM github_authorizations WHERE app_variant = 'github.com' AND owner_user_id = ANY($1)",
    [ids])).rows.map(row => [row.owner_user_id, row]));
  return {
    maxAgeMs: machine.max_age_ms === null ? null : Number(machine.max_age_ms),
    machine: {
      machineId: machine.id, kind: kindOf(machine), ownerId: (machine.org_id ?? machine.owner_user_id)!,
      trustedPeople: machine.trusted_people, offlineHistory: machine.offline_history,
      ...(!machine.automatic_updates && { automaticUpdates: false }), ...(!machine.agents_from_elsewhere && { agentsFromElsewhere: false }),
    },
    projects: [...new Map(access.map(row => [row.project_id, { projectId: row.project_id, name: shown(row.name, "Project") }])).values()],
    members: people.map(person => {
      const author = authors.get(person.id), git = githubGitAuthor(author);
      return {
        accountId: person.id, name: shown(person.name, "Member"), role: person.role, trusted: person.trusted, fullTerminal: person.full_terminal,
        git: git && author?.github_user_id ? { githubUserId: author.github_user_id, name: shown(git.name, author.github_login), email: git.email } : null,
        devices: devices.filter(row => row.user_id === person.id).map(row => row.device_key),
        projects: access.filter(row => row.user_id === person.id).map(row => ({
          projectId: row.project_id, revision: Number(row.revision), capabilities: row.capabilities,
          otherWorkspaces: row.other_workspaces, workspaceLimit: row.workspace_limit,
        })),
      };
    }),
  };
}

/** What a host that reads no newer format can be told. A yes it can't be told is a no there. */
const upTo = (newest: number, facts: Facts): Facts => newest >= 3 ? facts : newest === 2 ? { ...facts, machine: { ...facts.machine, agentsFromElsewhere: undefined } } : ({
  ...facts, machine: { ...facts.machine, automaticUpdates: undefined, agentsFromElsewhere: undefined },
  members: facts.members.map(person => ({ ...person, agentsMayControl: undefined, projects: person.projects.map(project => ({ ...project, agentsMayControl: undefined })) })),
});

const documentOf = (machine: MachineRow, format: RemoteDirectory["format"], facts: Facts, revision: number, nonce: string, issuedAt: number): RemoteDirectory => ({
  format, audience: { hostId: machine.host_id, profileId: machine.profile_id, hostKey: machine.host_key },
  revision, nonce, issuedAt, ...facts,
});

/** Computers people control from another device, who may use each, and the signed directory each one asks for. */
export class RemoteMachines {
  constructor(readonly pool: pg.Pool, private readonly signer: DirectorySigner, private readonly signals: Pick<RemoteMachineSignals, "open">,
    private readonly options: { now?: () => number; holdMs?: number; manyDevices?: boolean; countUsage?: boolean; slowUsage?: boolean } = {}) {}

  async chatPace(id: string, visible: boolean) {
    if (!this.options.countUsage || !this.options.slowUsage) return;
    const share = await screenShare(this.pool, id, visible, this.now());
    return share ? `${share.position}/${share.count}@${this.now()}` : "normal";
  }

  async usage(owner: string, machines: string[], selected: string | null) {
    if (!this.options.countUsage) throw new HttpError(404, "not_found", "Not found");
    return withSystemTx(this.pool, tx => selectUsage(tx, owner, machines, selected));
  }

  private now() { return (this.options.now ?? Date.now)(); }

  private fresh(at: number, withinMs = REMOTE_MACHINE_PROOF_MS) {
    if (Math.abs(this.now() - at) > withinMs)
      throw new HttpError(409, "machine_clock_wrong", "The clock on this computer or device is wrong. Correct it, then try again.");
  }

  // ── The host's own question ──

  /**
   * Answers a host that signed `question` with the key it was enrolled with. A
   * machine that was released still hears so for 30 days, as a directory that
   * names no device.
   */
  async directory(question: SignedText, signal: AbortSignal, proven: (machineId: string) => void = () => undefined,
    requestRoom?: () => void): Promise<RemoteDirectoryReply> {
    const parsed = RemoteDirectoryRequestSchema.safeParse((() => { try { return JSON.parse(question.payload) as unknown; } catch { return null; } })());
    if (!parsed.success) throw new HttpError(400, "invalid_request", "That is not a directory request");
    const request = parsed.data;
    const row = await this.ofHost(REMOTE_DIRECTORY_CONTEXTS.request, question, request, proven);
    const scope = { machineId: row.id, organizationId: row.org_id, ownerId: row.owner_user_id };
    if (request.formats.oldest > REMOTE_DIRECTORY_FORMATS.newest || request.formats.newest < REMOTE_DIRECTORY_FORMATS.oldest)
      throw new HttpError(409, "machine_update_required", "Update Zeros on this computer");

    let reply: RemoteDirectoryReply;
    const waiting = this.signals.open(scope);
    const until = performance.now() + (this.options.holdMs ?? HOLD_MS);
    try {
      for (;;) {
        const directory = await this.current(scope, request);
        if (directory) {
          reply = { state: "directory", directory: this.signer.sign(directory), keys: this.signer.links(request.keySequence) ?? [] };
          break;
        }
        const left = until - performance.now();
        if (left <= 0 || signal.aborted || waiting.over()) {
          reply = { state: "unchanged" };
          break;
        }
        await heldOpen(waiting.wait(left, signal));
      }
    } finally {
      waiting.close();
    }
    // Optional accounting must never change the access decision or its signed body.
    if (requestRoom && this.options.countUsage && row.org_id && !row.released_at && !signal.aborted) {
      const missing = await withSystemTx(this.pool, async tx => (await tx.query(`SELECT 1 FROM remote_machines m
        WHERE m.id=$1 AND m.released_at IS NULL AND NOT EXISTS
        (SELECT 1 FROM remote_usage_rooms r WHERE r.machine_id=m.id AND r.reported)`, [row.id])).rowCount).catch(() => 0);
      if (missing) requestRoom();
    }
    return reply;
  }

  /**
   * A personal host says which Relay room is its own. After a release nothing
   * it says counts, and the refusal tells it so.
   */
  async room(statement: SignedText, proven: (machineId: string) => void = () => undefined): Promise<void> {
    const parsed = RemoteMachineRoomSchema.safeParse((() => { try { return JSON.parse(statement.payload) as unknown; } catch { return null; } })());
    if (!parsed.success) throw new HttpError(400, "invalid_request", "That does not name a room");
    const { id } = await this.ofHost(REMOTE_MACHINE_CONTEXTS.room, statement, parsed.data, proven);
    await withSystemTx(this.pool, async tx => {
      const machine = (await tx.query<MachineRow>("SELECT * FROM remote_machines WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!machine) throw proofInvalid();
      if (machine.org_id && this.options.countUsage) {
        if (machine.released_at) throw released();
        return organizationRoom(tx, id, parsed.data.room);
      }
      if (machine.org_id) throw new HttpError(409, "not_personal", "Only a personal computer's room is kept");
      if (machine.released_at) throw released();
      await takeRoom(tx, machine, parsed.data.room);
    });
  }

  /** What an enrolled computer says, and which one it is. Without `at` it names a number of its own instead of the time. */
  async said<T extends { hostId: string; profileId: string; at?: number }>(context: string, text: SignedText, schema: z.ZodType<T>, withinMs: number | undefined,
    proven: (machineId: string) => void): Promise<{ machine: MachineRow; said: T }> {
    const parsed = schema.safeParse((() => { try { return JSON.parse(text.payload) as unknown; } catch { return null; } })());
    if (!parsed.success) throw new HttpError(400, "invalid_request", "That isn't something a computer says here");
    return { machine: await this.ofHost(context, text, parsed.data, proven, withinMs), said: parsed.data };
  }

  private async ofHost(context: string, { payload, signature }: SignedText, { hostId, profileId, at }: { hostId: string; profileId: string; at?: number },
    proven: (machineId: string) => void, withinMs?: number): Promise<MachineRow> {
    const row = await withSystemTx(this.pool, async tx => (await tx.query<MachineRow>(OF_HOST, [hostId, profileId])).rows[0]);
    if (!row || !ed25519Verified(row.host_key, Buffer.from(`${context}\0${payload}`, "utf8"), signature)) throw proofInvalid();
    proven(row.id);
    if (at !== undefined) this.fresh(at, withinMs);
    return row;
  }

  /** The directory now, or null while the host holds exactly this one and did not ask for a fresh copy. */
  private current({ machineId }: MachineScope, { after, nonce, formats }: Pick<Input<typeof RemoteDirectoryRequestSchema>, "after" | "nonce" | "formats">): Promise<RemoteDirectory | null> {
    return withSystemTx(this.pool, async tx => {
      const machine = (await tx.query<MachineRow>("SELECT * FROM remote_machines WHERE id = $1 FOR NO KEY UPDATE", [machineId])).rows[0];
      if (!machine) throw proofInvalid();
      // One that was removed is still told so.
      if (!machine.released_at) await requireNotPaused(tx);
      const all = await factsOf(tx, machine), facts = upTo(formats.newest, all), format = Math.max(directoryFormatFor(facts), formats.oldest) as RemoteDirectory["format"];
      // Of what this host is told, so a host that begins to read more is told more under a new number.
      const digest = createHash("sha256").update(JSON.stringify(format === 1 ? facts : [format, facts])).digest();
      let revision = Number(machine.revision);
      // A host that holds a higher number outlived a restored backup: only a higher one still reaches it.
      if (!machine.facts_sha256?.equals(digest) || (after ?? 0) > revision)
        revision = Number((await tx.query<{ revision: string }>(`UPDATE remote_machines SET facts_sha256 = $2, revision = ${NEXT("revision", "$3::bigint + 1")}
          WHERE id = $1 RETURNING revision`, [machineId, digest, after ?? 0])).rows[0]!.revision);
      if (!machine.last_answered_at || Date.now() - machine.last_answered_at.getTime() > SEEN_MS)
        await tx.query("UPDATE remote_machines SET last_answered_at = clock_timestamp() WHERE id = $1", [machineId]);
      return revision === after ? null : documentOf(machine, format, facts, revision, nonce, this.now());
    });
  }

  // ── People ──

  async enroll(userId: string, input: Input<typeof RemoteMachineEnrollSchema>) {
    const { organizationId, hostId, profileId, hostKey } = input;
    if (!ed25519Verified(hostKey, Buffer.from(remoteMachineHostProof({ accountId: userId, organizationId, hostId, profileId, at: input.at }), "utf8"), input.signature))
      throw proofInvalid();
    this.fresh(input.at);
    const machineId = await withSystemTx(this.pool, async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 347)) /*lock_purpose='remote-machine-enroll'*/", [organizationId ?? userId]);
      if (organizationId) await requireOrganizationRole(tx, organizationId, userId, "admin");
      const existing = (await tx.query<MachineRow>("SELECT * FROM remote_machines WHERE host_id = $1 AND profile_id = $2 AND released_at IS NULL",
        [hostId, profileId])).rows[0];
      // The answer to an enrollment can be lost: asked again, it is the same machine.
      if (existing?.host_key === hostKey && existing.org_id === organizationId && (organizationId !== null || existing.owner_user_id === userId)) return existing.id;
      if (existing) throw new HttpError(409, "machine_already_enrolled", "This computer is already enrolled. Release it first.");
      const count = Number((await tx.query<{ n: string }>(`SELECT count(*) AS n FROM remote_machines WHERE released_at IS NULL AND
        (org_id = $1 OR ($1::uuid IS NULL AND owner_user_id = $2))`, [organizationId, userId])).rows[0]!.n);
      const limit = organizationId || this.options.manyDevices ? REMOTE_MACHINE_LIMITS.organization : REMOTE_MACHINE_LIMITS.personal;
      if (count >= limit)
        throw new HttpError(409, "machine_limit", "Release a computer before adding another");
      const id = randomUUID();
      await tx.query(`INSERT INTO remote_machines (id, org_id, owner_user_id, host_id, profile_id, host_key, name, offline_history, max_age_ms, enrolled_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [id, organizationId, organizationId ? null : userId, hostId, profileId, hostKey, input.name,
        organizationId ? "prohibited" : "allowed", organizationId ? REMOTE_DIRECTORY_DEFAULT_AGE_MS : null, userId]);
      if (organizationId) await audit(tx, organizationId, userId, "remote_machine.enrolled", { machine_id: id });
      else await tx.query("INSERT INTO remote_machine_people (machine_id, user_id) VALUES ($1, $2)", [id, userId]);
      return id;
    });
    return { machineId, trust: { sequence: this.signer.sequence, key: this.signer.publicKey } };
  }

  /** Machines this person is one of the people of, or administers. */
  list(userId: string, withProjects = false): Promise<RemoteMachine[]> {
    return withSystemTx(this.pool, async tx => {
      const rows = (await tx.query<MachineRow & { role: OrganizationRole | null; named: boolean; devices: string[]; projects: string[] }>(`
        SELECT r.*, m.role, p.user_id IS NOT NULL AS named,
          ARRAY(SELECT d.device_key FROM remote_machine_devices d WHERE d.machine_id = r.id AND d.user_id = $1 ORDER BY d.device_key) AS devices,
          ARRAY(SELECT a.project_id FROM remote_machine_projects a JOIN cloud_projects c ON c.id = a.project_id AND c.org_id = r.org_id AND c.level = 'organization'
            WHERE $2::boolean AND a.machine_id = r.id AND a.user_id = $1 ORDER BY a.project_id) AS projects
        FROM remote_machines r
          LEFT JOIN remote_machine_people p ON p.machine_id = r.id AND p.user_id = $1
          LEFT JOIN organization_members m ON m.org_id = r.org_id AND m.user_id = $1
          LEFT JOIN organizations o ON o.id = r.org_id
        WHERE r.released_at IS NULL AND (r.owner_user_id = $1 OR (m.user_id IS NOT NULL AND o.deleted_at IS NULL AND (p.user_id IS NOT NULL OR m.role IN ('owner','admin'))))
        ORDER BY r.name, r.id LIMIT 1000`, [userId, withProjects])).rows;
      return rows.map(row => ({
        ...view(row, row.owner_user_id === userId || (row.role !== null && roleAtLeast(row.role, "admin")), row.named ? row.devices : null),
        ...(withProjects && row.named && row.org_id !== null && { projects: row.projects }),
      }));
    });
  }

  /** `asked`: the rules that an app says it knows. An older one reads the answer strictly. */
  detail(userId: string, machineId: string, asked: { updates?: boolean; elsewhere?: boolean } = {}): Promise<RemoteMachineDetail> {
    return withSystemTx(this.pool, async tx => {
      const machine = await this.administered(tx, userId, machineId, false);
      const facts = await factsOf(tx, machine), own = facts.members.find(person => person.accountId === userId);
      return {
        machine: view(machine, true, own?.devices ?? null),
        settings: { trustedPeople: machine.trusted_people, offlineHistory: machine.offline_history, maxAgeMs: facts.maxAgeMs, ...(asked.updates && { automaticUpdates: machine.automatic_updates }), ...(asked.elsewhere && { agentsFromElsewhere: machine.agents_from_elsewhere }) },
        people: facts.members.map(person => ({
          accountId: person.accountId, name: person.name, trusted: person.trusted, fullTerminal: person.fullTerminal, devices: person.devices.length,
          projects: person.projects.map(({ revision: _revision, ...project }) => project),
        })),
        organization: machine.org_id === null ? null : {
          members: (await tx.query<{ id: string; name: string | null }>(`SELECT u.id, u.display_name AS name FROM organization_members m
            JOIN users u ON u.id = m.user_id AND u.deleted_at IS NULL AND u.auth_status = 'active' WHERE m.org_id = $1 ORDER BY u.display_name, u.id LIMIT 1000`,
          [machine.org_id])).rows.map(row => ({ accountId: row.id, name: shown(row.name, "Member") })),
          projects: (await tx.query<{ id: string; name: string }>("SELECT id, name FROM cloud_projects WHERE org_id = $1 AND level = 'organization' ORDER BY lower(name), id LIMIT 1000",
            [machine.org_id])).rows.map(row => ({ projectId: row.id, name: shown(row.name, "Project") })),
        },
      };
    });
  }

  /** A project for repositories on this organization's machines. It holds no repository, so no cloud build ever looks at it. */
  async addProject(userId: string, machineId: string, { name }: Input<typeof RemoteMachineProjectSchema>): Promise<{ projectId: string }> {
    return withSystemTx(this.pool, async tx => {
      const machine = await this.administered(tx, userId, machineId, true);
      if (!machine.org_id) throw new HttpError(409, "machine_personal", "A personal computer has no projects");
      const count = Number((await tx.query<{ n: string }>("SELECT count(*) AS n FROM cloud_projects WHERE org_id = $1 AND level = 'organization'", [machine.org_id])).rows[0]!.n);
      if (count >= 1000) throw new HttpError(409, "machine_limit", "This organization has too many projects");
      const projectId = randomUUID();
      const made = await tx.query(`INSERT INTO cloud_projects(id, org_id, name, level, created_by) VALUES ($1, $2, $3, 'organization', $4)
        ON CONFLICT DO NOTHING`, [projectId, machine.org_id, name, userId]);
      if (!made.rowCount) throw new HttpError(409, "project_name_taken", "This organization already has a project with that name");
      await audit(tx, machine.org_id, userId, "remote_machine.project_added", { project_id: projectId });
      return { projectId };
    });
  }

  settings(userId: string, machineId: string, input: Input<typeof RemoteMachineSettingsSchema>): Promise<void> {
    return this.edit(userId, machineId, "remote_machine.changed", async (tx, machine) => {
      const { name, expected, ...rules } = input;
      if (!machine.org_id && Object.keys(rules).length)
        throw new HttpError(409, "machine_personal", "Those settings are for an organization's computer");
      if ((expected?.trustedPeople ?? machine.trusted_people) !== machine.trusted_people || (expected?.offlineHistory ?? machine.offline_history) !== machine.offline_history ||
        (expected?.automaticUpdates ?? machine.automatic_updates) !== machine.automatic_updates || (expected?.agentsFromElsewhere ?? machine.agents_from_elsewhere) !== machine.agents_from_elsewhere ||
        (expected?.maxAgeMs !== undefined && expected.maxAgeMs !== Number(machine.max_age_ms))) throw changed();
      await tx.query(`UPDATE remote_machines SET name = coalesce($2, name), trusted_people = coalesce($3, trusted_people),
        offline_history = coalesce($4, offline_history), max_age_ms = coalesce($5, max_age_ms), automatic_updates = coalesce($6, automatic_updates),
        agents_from_elsewhere = coalesce($7, agents_from_elsewhere) WHERE id = $1`,
      [machineId, name ?? null, rules.trustedPeople ?? null, rules.offlineHistory ?? null, rules.maxAgeMs ?? null, rules.automaticUpdates ?? null, rules.agentsFromElsewhere ?? null]);
      if (rules.trustedPeople === false)
        await tx.query("UPDATE remote_machine_people SET trusted = false, full_terminal = false WHERE machine_id = $1 AND trusted", [machineId]);
      return { fields: Object.keys(input).filter(field => field !== "expected") };
    });
  }

  /** Says who a person is here from now on, replacing what was said before. */
  setPerson(userId: string, machineId: string, personId: string, input: Input<typeof RemoteMachinePersonSchema>): Promise<void> {
    return this.edit(userId, machineId, "remote_machine.person_set", async (tx, machine) => {
      if (!machine.org_id) throw new HttpError(409, "machine_personal", "A personal computer has only its owner");
      if (input.expected !== undefined) {
        const now = (await factsOf(tx, machine)).members.find(person => person.accountId === personId) ?? null;
        if (!sameTerms(input.expected, now)) throw changed();
      }
      if (input.trusted && !machine.trusted_people) {
        if (!input.allowTrust) throw new HttpError(409, "machine_trust_off", "Allow trusted people on this computer first");
        await tx.query("UPDATE remote_machines SET trusted_people = true WHERE id = $1", [machineId]);
        await audit(tx, machine.org_id, userId, "remote_machine.changed", { machine_id: machineId, fields: ["trustedPeople"] });
      }
      const member = (await tx.query("SELECT 1 FROM organization_members WHERE org_id = $1 AND user_id = $2 FOR KEY SHARE", [machine.org_id, personId])).rowCount;
      if (!member) throw new HttpError(404, "not_found", "That person is not in this organization");
      const projects = input.projects.map(project => project.projectId);
      const known = (await tx.query("SELECT 1 FROM cloud_projects WHERE id = ANY($1) AND org_id = $2 AND level = 'organization'", [projects, machine.org_id])).rowCount;
      if (known !== projects.length) throw new HttpError(404, "not_found", "Project not found");
      await tx.query(`INSERT INTO remote_machine_people (machine_id, user_id, org_id, trusted, full_terminal) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (machine_id, user_id) DO UPDATE SET trusted = excluded.trusted, full_terminal = excluded.full_terminal`,
      [machineId, personId, machine.org_id, input.trusted, input.fullTerminal]);
      await tx.query("DELETE FROM remote_machine_projects WHERE machine_id = $1 AND user_id = $2 AND NOT project_id = ANY($3)", [machineId, personId, projects]);
      for (const project of input.projects)
        await tx.query(`INSERT INTO remote_machine_projects AS held (machine_id, user_id, project_id, revision, capabilities, other_workspaces, workspace_limit)
          VALUES ($1, $2, $3, ${NEXT("0")}, $4, $5, $6)
          ON CONFLICT (machine_id, user_id, project_id) DO UPDATE SET revision = CASE
            WHEN ('read' = ANY(held.capabilities), held.other_workspaces) IS DISTINCT FROM ('read' = ANY(excluded.capabilities), excluded.other_workspaces)
              THEN ${NEXT("held.revision")} ELSE held.revision END, capabilities = excluded.capabilities,
            other_workspaces = excluded.other_workspaces, workspace_limit = excluded.workspace_limit
          WHERE (held.capabilities, held.other_workspaces, held.workspace_limit) IS DISTINCT FROM (excluded.capabilities, excluded.other_workspaces, excluded.workspace_limit)`,
        [machineId, personId, project.projectId, [...project.capabilities].sort(), project.otherWorkspaces, project.workspaceLimit]);
      return { user_id: personId, trusted: input.trusted, full_terminal: input.fullTerminal, projects };
    });
  }

  removePerson(userId: string, machineId: string, personId: string): Promise<void> {
    return this.edit(userId, machineId, "remote_machine.person_removed", async (tx, machine) => {
      if (!machine.org_id) throw new HttpError(409, "machine_personal", "A personal computer has only its owner");
      const people = (await factsOf(tx, machine)).members.filter(person => roleAtLeast(person.role, "admin"));
      if (people.length === 1 && people[0]!.accountId === personId)
        throw new HttpError(409, "machine_last_administrator", "This is the last person here who can administer this computer. Add another first.");
      await tx.query("DELETE FROM remote_machine_people WHERE machine_id = $1 AND user_id = $2", [machineId, personId]);
      return { user_id: personId };
    });
  }

  /** The device's own key signed for this account and machine. Knowing a key, or being an administrator, is not enough. */
  async addDevice(userId: string, machineId: string, input: Input<typeof RemoteMachineDeviceSchema>, sessionId: string | null = null): Promise<void> {
    if (!ed25519Verified(input.deviceKey, Buffer.from(remoteMachineDeviceProof({ accountId: userId, machineId, at: input.at }), "utf8"), input.signature)) throw proofInvalid();
    this.fresh(input.at);
    await withSystemTx(this.pool, async tx => {
      const machine = await this.locked(tx, machineId);
      if (!machine || !(await tx.query("SELECT 1 FROM remote_machine_people WHERE machine_id = $1 AND user_id = $2", [machineId, userId])).rowCount) throw notFound();
      const held = (await tx.query<{ user_id: string }>("SELECT user_id FROM remote_machine_devices WHERE machine_id = $1 AND device_key = $2",
        [machineId, input.deviceKey])).rows[0];
      if (held?.user_id === userId) {
        await tx.query("UPDATE remote_machine_devices SET provider_session_id = $3 WHERE machine_id = $1 AND device_key = $2 AND provider_session_id IS DISTINCT FROM $3",
          [machineId, input.deviceKey, sessionId]);
        return;
      }
      if (held) throw new HttpError(409, "machine_device_taken", "Another account uses this device here. Pair it again.");
      if ((await tx.query("SELECT 1 FROM remote_machine_removed_devices WHERE machine_id = $1 AND device_key = $2", [machineId, input.deviceKey])).rowCount)
        throw new HttpError(409, "machine_device_removed", "This device was removed from this computer. Pair it again.");
      const count = Number((await tx.query<{ n: string }>("SELECT count(*) AS n FROM remote_machine_devices WHERE machine_id = $1 AND user_id = $2",
        [machineId, userId])).rows[0]!.n);
      if (count >= REMOTE_MACHINE_LIMITS.devices) throw limited("devices for one person");
      await tx.query("INSERT INTO remote_machine_devices (machine_id, user_id, device_key, provider_session_id) VALUES ($1, $2, $3, $4)",
        [machineId, userId, input.deviceKey, sessionId]);
      await this.fits(tx, machine);
    });
  }

  /** By its own person, or an administrator of the machine. */
  async removeDevice(userId: string, machineId: string, deviceKey: string): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const own = await tx.query(`DELETE FROM remote_machine_devices d USING remote_machines r WHERE d.machine_id = $1 AND d.user_id = $2 AND d.device_key = $3
        AND r.id = d.machine_id AND r.released_at IS NULL`, [machineId, userId, deviceKey]);
      if (own.rowCount) return;
      const machine = await this.administered(tx, userId, machineId, true);
      const removed = (await tx.query<{ user_id: string }>("DELETE FROM remote_machine_devices WHERE machine_id = $1 AND device_key = $2 RETURNING user_id",
        [machineId, deviceKey])).rows[0];
      if (removed && machine.org_id) await audit(tx, machine.org_id, userId, "remote_machine.device_removed", { machine_id: machineId, user_id: removed.user_id });
    });
  }

  /** Ends everyone's access. The host hears it as a directory that names no device. */
  async release(userId: string, machineId: string): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const machine = await this.administered(tx, userId, machineId, true);
      await this.end(tx, machineId);
      if (machine.org_id) await audit(tx, machine.org_id, userId, "remote_machine.released", { machine_id: machineId });
    });
  }

  /**
   * Ends this person's own computer, once, and answers the Relay room it left.
   * Asked again while its record is kept, it answers the same until the room is `freed`.
   */
  releaseOwn(userId: string, machineId: string, freed: boolean): Promise<MachineRoom | null> {
    return withSystemTx(this.pool, async tx => {
      const machine = (await tx.query<MachineRow>("SELECT * FROM remote_machines WHERE id = $1 AND owner_user_id = $2 FOR UPDATE", [machineId, userId])).rows[0];
      if (!machine) throw notFound();
      if (freed) {
        if (!machine.released_at) throw new HttpError(409, "machine_not_released", "Remove this computer first");
        await takeRoom(tx, machine, null);
        return null;
      }
      if (!machine.released_at) await this.end(tx, machineId);
      return machine.room_id === null ? null : { roomId: machine.room_id, slot: machine.room_slot! };
    });
  }

  private async end(tx: Tx, machineId: string): Promise<void> {
    await tx.query("DELETE FROM remote_machine_people WHERE machine_id = $1", [machineId]);
    await tx.query("UPDATE remote_machines SET released_at = clock_timestamp(), name = NULL WHERE id = $1", [machineId]);
  }

  private async edit(userId: string, machineId: string, action: string, change: (tx: Tx, machine: MachineRow) => Promise<Record<string, unknown>>): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const machine = await this.administered(tx, userId, machineId, true);
      const subject = await change(tx, machine);
      await this.fits(tx, machine);
      if (machine.org_id) await audit(tx, machine.org_id, userId, action, { machine_id: machineId, ...subject });
    });
  }

  /** Refuses the change its transaction made when a host could no longer read the directory. */
  private async fits(tx: Tx, machine: MachineRow): Promise<void> {
    const facts = await factsOf(tx, (await this.locked(tx, machine.id))!);
    if (facts.members.length > REMOTE_MACHINE_LIMITS.people) throw limited("people");
    if (facts.projects.length > REMOTE_MACHINE_LIMITS.projects) throw limited("projects");
    if (Buffer.byteLength(JSON.stringify(documentOf(machine, 2, facts, Number.MAX_SAFE_INTEGER, "n".repeat(43), Number.MAX_SAFE_INTEGER))) > EDIT_BYTES) throw tooLarge();
  }

  private async locked(tx: Tx, machineId: string): Promise<MachineRow | undefined> {
    return (await tx.query<MachineRow>("SELECT * FROM remote_machines WHERE id = $1 AND released_at IS NULL FOR UPDATE", [machineId])).rows[0];
  }

  /** The machine, for its owner or an administrator of its organization. Anyone else learns nothing of it, unless they use it. */
  private async administered(tx: Tx, userId: string, machineId: string, lock: boolean): Promise<MachineRow> {
    const machine = lock ? await this.locked(tx, machineId)
      : (await tx.query<MachineRow>("SELECT * FROM remote_machines WHERE id = $1 AND released_at IS NULL", [machineId])).rows[0];
    if (!machine) throw notFound();
    if (!machine.org_id) {
      if (machine.owner_user_id !== userId) throw notFound();
      return machine;
    }
    const role = (await tx.query<{ role: OrganizationRole; named: boolean }>(`SELECT m.role,
      EXISTS(SELECT 1 FROM remote_machine_people p WHERE p.machine_id = $3 AND p.user_id = m.user_id) AS named
      FROM organization_members m JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL WHERE m.org_id = $1 AND m.user_id = $2`,
    [machine.org_id, userId, machineId])).rows[0];
    if (role && roleAtLeast(role.role, "admin")) return machine;
    throw role?.named ? new HttpError(403, "forbidden", "Requires admin role") : notFound();
  }
}

const view = (row: MachineRow, administer: boolean, devices: string[] | null): RemoteMachine => ({
  machineId: row.id, kind: kindOf(row), organizationId: row.org_id, name: row.name ?? "", hostId: row.host_id, profileId: row.profile_id,
  hostKey: row.host_key, lastAnsweredAt: row.last_answered_at?.toISOString() ?? null, administer, devices,
});
