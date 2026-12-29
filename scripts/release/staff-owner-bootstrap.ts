import { createHash } from "node:crypto";
import { z } from "zod";
import { FirstStaffRefusal, firstStaffRefusals, manageFirstStaff, manageStaffRole, validateStaffRoleRequest } from "../../apps/control-plane/src/manage-staff.js";
import { roleConnectionString, type PlanetScaleRequest, type ReleaseMigrationDeps } from "../../apps/control-plane/src/manage-release-migration.js";
import { releaseSource, SHA } from "./contracts";
import { poll, sleep } from "./io";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const providerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const counter = z.string().regex(/^[1-9]\d{0,19}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const failures = ["configuration", "intent", "source", "approval", "identity", "journal", "create", "role", "staff", "database", "cleanup", "recovery", "cancelled",
  "firstSecret", "secondSecret", "firstAccount", "secondAccount", "firstIdentity", "secondIdentity", "different", "outsideStaff", "secondOwner",
  "removal", "approvalChanged", "identifiers", "operation"] as const;
const messages: Partial<Record<typeof failures[number], string>> = {
  ...firstStaffRefusals,
  firstSecret: "The secret STAFF_EXPECTED_EMAIL is missing or isn't an address.",
  secondSecret: "The secret STAFF_DEVELOPER_EMAIL is missing or isn't an address.",
  identifiers: "Leave all three identifiers empty for first-owner.",
  operation: "Removal requires first-owner.",
};
const sourceSchema = z.object({ repository: z.string(), channel: z.literal("production"), branch: z.string().regex(/^release\/\d+\.\d+\.\d+$/),
  sourceSha: z.string().regex(SHA), runId: counter, runAttempt: counter }).strict();
const requestSchema = z.object({ subjectUserId: z.string().uuid(), actorUserId: z.string().uuid(), ownerOrganizationId: z.string().uuid(),
  role: z.literal("platform_owner"), reasonSha256: digest }).strict();
const firstRequest = z.object({ basis: z.literal("first-owner"), change: z.enum(["grant", "remove"]) }).strict();
const roleChange = z.object({
  previousRole: z.enum(["platform_owner", "developer", "support_admin"]).nullable(),
  nextRole: z.enum(["platform_owner", "developer"]).nullable(),
}).strict();
const firstResult = z.object({
  state: z.enum(["planned", "changed", "unchanged"]), first: roleChange, second: roleChange,
}).strict();
const journalSchema = z.object({
  version: z.literal(1), source: sourceSchema, mode: z.enum(["plan", "apply"]), request: z.union([requestSchema, firstRequest]),
  target: z.object({ organization: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), database: z.literal("zeros-control-plane-production"),
    branch: z.literal("main"), databaseId: providerId.nullable(), branchId: providerId.nullable() }).strict(),
  role: z.object({ name: z.string().regex(/^zeros-production-staff-[1-9]\d{0,19}$/), creatorSha256: digest, ttlSeconds: z.literal(3600),
    phase: z.enum(["planned", "requested", "owned", "deleted"]), id: providerId.nullable(), expiresAt: z.string().datetime({ offset: true }).nullable(),
    deleted: z.boolean(), absentObservedAt: z.string().datetime({ offset: true }).nullable() }).strict(),
  staff: z.union([firstResult, z.object({ state: z.enum(["planned", "changed", "unchanged"]), previousRole: z.enum(["platform_owner", "developer", "support_admin"]).nullable(),
    nextRole: z.literal("platform_owner"), targetFingerprint: z.string().regex(/^[a-f0-9]{16}$/), accountRevision: z.number().int().positive(),
    approval: z.string().nullable() }).strict()]).nullable(),
  staffApplyAttempted: z.boolean(), failure: z.enum(failures).nullable(),
}).strict();
export type StaffOwnerBootstrapJournal = z.infer<typeof journalSchema>;
export class StaffOwnerBootstrapError extends Error {
  constructor(readonly code: typeof failures[number], readonly journal?: StaffOwnerBootstrapJournal) {
    super(messages[code] ?? `Production staff bootstrap ${code} failed`);
  }
}
export type StaffOwnerBootstrapConfig = ReturnType<typeof staffOwnerBootstrapConfig>;
export type StaffOwnerBootstrapDeps = {
  planetScale: PlanetScaleRequest;
  createPool: ReleaseMigrationDeps["createPool"];
  verifySource: () => Promise<void>;
  saveJournal: (journal: StaffOwnerBootstrapJournal) => Promise<void>;
  now?: () => Date;
  pause?: typeof sleep;
  signal?: AbortSignal;
};

export function staffOwnerBootstrapConfig(env: NodeJS.ProcessEnv, event: unknown) {
  const reject = (): never => { throw new StaffOwnerBootstrapError("configuration"); };
  let source;
  try { source = releaseSource(env); } catch { return reject(); }
  const channel = source.channel;
  if (channel !== "production") return reject();
  const database = `zeros-control-plane-${channel}` as const;
  // Read free-form inputs from the checked event file. GitHub prints job environment
  // values even when a dispatch fails validation.
  const dispatch = z.object({ repository: z.object({ full_name: z.string(), fork: z.literal(false) }).passthrough(),
    ref: z.string(), sender: z.object({ login: z.string().min(1) }).passthrough(),
    inputs: z.object({
      basis: z.enum(["organization", "first-owner"]).default("organization"),
      change: z.enum(["grant", "remove"]).default("grant"),
      subject_user_id: z.string().default(""), actor_user_id: z.string().default(""), owner_organization_id: z.string().default(""),
      reason: z.string().trim().min(16).max(512), confirm: z.literal(database),
    }),
  }).safeParse(event);
  if (!dispatch.success) return reject();
  const { basis, change, subject_user_id: subjectUserId, actor_user_id: actorUserId,
    owner_organization_id: ownerOrganizationId, reason } = dispatch.data.inputs;
  if (basis === "first-owner" && (subjectUserId || actorUserId || ownerOrganizationId)) {
    throw new StaffOwnerBootstrapError("identifiers");
  }
  if (basis === "organization" && change !== "grant") throw new StaffOwnerBootstrapError("operation");
  const email = z.string().trim().email().max(320).toLowerCase();
  const expectedEmail = email.safeParse(env.STAFF_EXPECTED_EMAIL);
  if (!expectedEmail.success) {
    if (basis === "first-owner") throw new StaffOwnerBootstrapError("firstSecret");
    return reject();
  }
  const target = (() => {
    if (basis === "organization") {
      if (![subjectUserId, actorUserId, ownerOrganizationId].every(id => z.string().uuid().safeParse(id).success)) return reject();
      return { basis, subjectUserId, actorUserId, ownerOrganizationId } as const;
    }
    const second = email.safeParse(env.STAFF_DEVELOPER_EMAIL);
    if (!second.success) throw new StaffOwnerBootstrapError("secondSecret");
    if (expectedEmail.data === second.data) throw new StaffOwnerBootstrapError("different");
    return { basis, change, developerEmail: second.data } as const;
  })();
  const inputs = z.object({ mode: z.enum(["plan", "apply"]),
    organization: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), runId: counter, runAttempt: counter }).safeParse({
    mode: env.STAFF_BOOTSTRAP_MODE,
    organization: env.PLANETSCALE_ORG, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT,
  });
  if (!inputs.success || env.CI !== "true" || env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_HEAD_REF || dispatch.data.repository.full_name !== source.repository ||
    ![source.branch, `refs/heads/${source.branch}`].includes(dispatch.data.ref) || dispatch.data.sender.login !== env.GITHUB_ACTOR || env.GITHUB_REF_NAME !== source.branch ||
    env.GITHUB_REF !== `refs/heads/${source.branch}` || env.GITHUB_WORKFLOW_SHA !== source.sourceSha ||
    env.GITHUB_WORKFLOW_REF !== `${source.repository}/.github/workflows/staff-owner-bootstrap.yml@refs/heads/${source.branch}` ||
    env.PLANETSCALE_DATABASE !== database || env.PLANETSCALE_BRANCH !== "main" ||
    env.STAFF_BOOTSTRAP_ROLE !== undefined ||
    !env.PLANETSCALE_SERVICE_TOKEN_ID?.trim() || !env.PLANETSCALE_SERVICE_TOKEN?.trim()) return reject();
  return { ...source, channel, target, reason, expectedEmail: expectedEmail.data, ...inputs.data,
    database, databaseBranch: "main" as const, creatorSha256: hash(env.PLANETSCALE_SERVICE_TOKEN_ID) };
}

export function prepareStaffOwnerBootstrap(config: StaffOwnerBootstrapConfig): StaffOwnerBootstrapJournal {
  return journalSchema.parse({ version: 1, source: { repository: config.repository, channel: config.channel, branch: config.branch,
    sourceSha: config.sourceSha, runId: config.runId, runAttempt: config.runAttempt }, mode: config.mode,
    request: config.target.basis === "first-owner" ? { basis: config.target.basis, change: config.target.change } : {
      subjectUserId: config.target.subjectUserId, actorUserId: config.target.actorUserId, ownerOrganizationId: config.target.ownerOrganizationId,
      role: "platform_owner", reasonSha256: hash(config.reason) },
    target: { organization: config.organization, database: config.database, branch: "main", databaseId: null, branchId: null },
    role: { name: `zeros-${config.channel}-staff-${config.runId}`, creatorSha256: config.creatorSha256, ttlSeconds: 3600,
      phase: "planned", id: null, expiresAt: null, deleted: false, absentObservedAt: null }, staff: null, staffApplyAttempted: false, failure: null });
}

const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};

export async function readStaffOwnerBootstrapTarget(config: StaffOwnerBootstrapConfig, request: PlanetScaleRequest) {
  const databaseReply = await request("GET", `/databases/${config.database}`), database = record(databaseReply.body);
  const defaultBranch = typeof database.default_branch === "string" ? database.default_branch : database.default_branch?.name;
  const branchReply = await request("GET", `/databases/${config.database}/branches/main`), branch = record(branchReply.body);
  if (databaseReply.status !== 200 || database.name !== config.database || database.kind !== "postgresql" || defaultBranch !== "main" ||
    !providerId.safeParse(database.id).success || branchReply.status !== 200 || branch.name !== "main" || branch.kind !== "postgresql" ||
    branch.production !== true || !providerId.safeParse(branch.id).success) throw new StaffOwnerBootstrapError("identity");
  return { databaseId: database.id as string, branchId: branch.id as string };
}

export async function runStaffOwnerBootstrap(config: StaffOwnerBootstrapConfig, retained: unknown, deps: StaffOwnerBootstrapDeps): Promise<StaffOwnerBootstrapJournal> {
  const parsed = journalSchema.safeParse(retained), expected = prepareStaffOwnerBootstrap(config);
  if (!parsed.success) throw new StaffOwnerBootstrapError("intent");
  const journal = parsed.data;
  if (journal.staff && ("approval" in journal.staff) !== (config.target.basis === "organization")) {
    throw new StaffOwnerBootstrapError("intent");
  }
  if (JSON.stringify(journal.source) !== JSON.stringify(expected.source) || JSON.stringify(journal.request) !== JSON.stringify(expected.request) ||
    journal.mode !== expected.mode || journal.role.name !== expected.role.name || journal.role.creatorSha256 !== expected.role.creatorSha256 ||
    journal.target.organization !== expected.target.organization || journal.target.database !== expected.target.database || journal.target.branch !== expected.target.branch ||
    journal.role.deleted !== (journal.role.phase === "deleted") || journal.role.deleted && (!journal.role.id || !journal.role.absentObservedAt)) {
    throw new StaffOwnerBootstrapError("intent");
  }
  const now = deps.now ?? (() => new Date()), branchPath = `/databases/${config.database}/branches/main`;
  const rolesPath = `${branchPath}/roles`;
  let stage: typeof failures[number] = "source", failure: typeof failures[number] | null = null;
  let pool: ReturnType<ReleaseMigrationDeps["createPool"]> | undefined;
  let login: { id: string; name: string; username: string; password: string; access_host_url: string } | undefined;
  let dispatched = false, acknowledged = false, recovery = config.runAttempt !== "1" || journal.role.phase !== "planned" || journal.staffApplyAttempted;
  const checkCancelled = () => { if (deps.signal?.aborted) throw new StaffOwnerBootstrapError("cancelled"); };
  const save = async () => {
    try { await deps.saveJournal(journalSchema.parse(journal)); }
    catch { throw new StaffOwnerBootstrapError("journal"); }
  };
  const owned = (value: unknown, acknowledgedId = false) => {
    const role = record(value);
    if (!providerId.safeParse(role.id).success || role.name !== journal.role.name || role.branch?.id !== journal.target.branchId ||
      role.branch?.name !== "main" || (role.actor?.id === undefined ? !acknowledgedId : hash(String(role.actor.id)) !== journal.role.creatorSha256)) {
      throw new StaffOwnerBootstrapError("role");
    }
    return role;
  };
  const inventory = async () => {
    const roles: Record<string, any>[] = [], seen = new Set<string>();
    for (let page = 1; page <= 10; page++) {
      const response = await deps.planetScale("GET", `${rolesPath}?per_page=100&page=${page}`), rows = record(response.body).data;
      if (response.status !== 200 || !Array.isArray(rows) || rows.length > 100) throw new StaffOwnerBootstrapError("cleanup");
      for (const value of rows) {
        const role = record(value);
        if (!providerId.safeParse(role.id).success || seen.has(role.id)) throw new StaffOwnerBootstrapError("cleanup");
        seen.add(role.id); roles.push(role);
      }
      if (rows.length < 100) return roles.filter(role => role.name === journal.role.name);
    }
    throw new StaffOwnerBootstrapError("cleanup");
  };
  const reconcileIdentity = async () => {
    const matches = await inventory();
    if (matches.length !== 1) throw new StaffOwnerBootstrapError("cleanup");
    const role = owned(matches[0]);
    journal.role.id = role.id; journal.role.phase = "owned"; await save();
  };
  const verifyIdentity = async () => {
    const target = await readStaffOwnerBootstrapTarget(config, deps.planetScale);
    if (journal.target.databaseId && journal.target.databaseId !== target.databaseId || journal.target.branchId && journal.target.branchId !== target.branchId) {
      throw new StaffOwnerBootstrapError("identity");
    }
    Object.assign(journal.target, target);
  };
  const cleanup = async () => {
    if (!journal.role.id) await reconcileIdentity();
    const route = `${rolesPath}/${journal.role.id}`;
    const before = await deps.planetScale("GET", route);
    if (before.status !== 404) {
      if (before.status !== 200 || owned(before.body, acknowledged).id !== journal.role.id) throw new StaffOwnerBootstrapError("cleanup");
      await deps.planetScale("DELETE", route).catch(() => undefined);
      const after = await deps.planetScale("GET", route);
      if (after.status !== 404) throw new StaffOwnerBootstrapError("cleanup");
    }
    await verifyIdentity();
    journal.role.phase = "deleted"; journal.role.deleted = true; journal.role.absentObservedAt = now().toISOString(); await save();
  };
  try {
    checkCancelled(); await deps.verifySource();
    stage = "identity";
    await verifyIdentity(); await save();
    stage = "cleanup";
    const existing = await inventory();
    if (existing.length || recovery) {
      recovery = true;
      if (!journal.role.deleted) await reconcileIdentity();
      throw new StaffOwnerBootstrapError("recovery");
    }
    stage = "source"; checkCancelled(); await deps.verifySource();
    stage = "journal"; journal.role.phase = "requested";
    try { await save(); } catch (error) { journal.role.phase = "planned"; throw error; }
    stage = "create"; checkCancelled(); dispatched = true;
    const created = await deps.planetScale("POST", rolesPath, { name: journal.role.name, inherited_roles: ["postgres"], with_replication: false, ttl: 3600 });
    if (created.status < 200 || created.status >= 300) throw new StaffOwnerBootstrapError("create");
    stage = "role";
    const role = owned(created.body, true);
    journal.role.id = role.id; journal.role.phase = "owned"; acknowledged = true; await save();
    const expiresAt = z.string().datetime({ offset: true }).safeParse(role.expires_at);
    const issuedAt = now().getTime();
    if (!expiresAt.success || Date.parse(expiresAt.data) <= issuedAt || Date.parse(expiresAt.data) > issuedAt + 3_600_000 + 60_000 ||
      !/^[A-Za-z0-9_]+\.[a-z0-9]+$/.test(role.username ?? "") || typeof role.password !== "string" || !role.password || role.password.length > 8192 ||
      !/^[a-z0-9.-]+\.pg\.psdb\.cloud$/.test(role.access_host_url ?? "")) throw new StaffOwnerBootstrapError("role");
    journal.role.expiresAt = expiresAt.data; await save();
    login = { id: role.id, name: role.name, username: role.username, password: role.password, access_host_url: role.access_host_url };
    await poll(async () => {
      checkCancelled();
      const reply = await deps.planetScale("GET", `${rolesPath}/${role.id}`);
      if (reply.status !== 200) throw new StaffOwnerBootstrapError("role");
      const current = owned(reply.body, true);
      if (current.id !== role.id || current.username !== login!.username || current.expired || current.deleted_at || current.disabled_at ||
        current.expires_at !== expiresAt.data) throw new StaffOwnerBootstrapError("role");
      return current.ready === true;
    }, { attempts: 12, timeoutMs: 120_000, sleep: deps.pause ?? sleep });
    stage = "database"; checkCancelled();
    const databaseUrl = roleConnectionString(login), staffPool = deps.createPool(databaseUrl);
    pool = staffPool;
    const run = (approval?: string) => {
      const common = { databaseUrl, channel: config.channel, execute: approval !== undefined, approval,
        productionConfirmed: approval === undefined ? undefined : "true", expectedEmail: config.expectedEmail, reason: config.reason };
      const target = config.target;
      if (target.basis === "first-owner") return manageFirstStaff(staffPool, { ...common, ...target });
      return manageStaffRole(staffPool, validateStaffRoleRequest({ ...common, railwayEnvironmentName: config.channel, subjectUserId: target.subjectUserId,
        actorUserId: target.actorUserId, ownerOrganizationId: target.ownerOrganizationId, nextRole: "platform_owner" }));
    };
    stage = "staff";
    let result = await run();
    if (config.mode === "apply" && result.state === "planned") {
      if (!result.approval) throw new StaffOwnerBootstrapError("staff");
      stage = "source"; checkCancelled(); await deps.verifySource();
      stage = "staff"; checkCancelled();
      journal.staffApplyAttempted = true; await save(); checkCancelled();
      result = await run(result.approval);
    }
    journal.staff = "first" in result
      ? firstResult.parse({ state: result.state, first: result.first, second: result.second })
      : { state: result.state, previousRole: result.previousRole, nextRole: "platform_owner", targetFingerprint: result.targetFingerprint,
          accountRevision: result.accountRevision, approval: result.approval };
    await save();
  } catch (error) {
    failure = error instanceof StaffOwnerBootstrapError || error instanceof FirstStaffRefusal ? error.code : stage;
  }
  finally {
    if (pool) {
      try { await pool.end(); } catch { failure ??= "database"; }
    }
    if (login) login.password = "";
    if (!journal.role.deleted && (journal.role.id || dispatched || recovery)) {
      try { await cleanup(); } catch { failure = "cleanup"; }
    }
    journal.failure = failure;
    try { await save(); } catch { failure = "journal"; journal.failure = failure; }
  }
  if (failure) throw new StaffOwnerBootstrapError(failure, journal);
  if (!journal.staff || !journal.role.deleted) throw new StaffOwnerBootstrapError("cleanup", journal);
  return journal;
}
