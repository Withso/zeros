import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { memberNotOnHoldSql } from "../organization-seats.js";
import { botStaff } from "./bot-access.js";
import { CloudV2AgentSchema } from "./agent-providers.js";
import { PROJECT_REPOSITORY_LIMIT, type CloudProject, type CloudProjectRepository } from "./projects.js";

const body = {
  version: z.literal(1),
  color: z.enum(["#4ea8f2", "#4cd37c", "#f3c43f", "#ff8b5e", "#ff6f95", "#e86fd8",
    "#8f7df2", "#59d2c4", "#ece9f4", "#bfa98e", "#5c6068", "#2f6e5c"]),
  shading: z.enum(["fabric", "plastic", "crisp", "smooth", "flat"]),
};
const accent = z.enum(["#2a2a31", "#f4f1ea", "#c9ccd3", "#e8b84a", "#e05a6a", "#ff7aa8",
  "#e8a23a", "#5cbf7a", "#4ea8f2", "#3f5fd6", "#9b6bf0", "#8a5a3c"]);
export const CloudBotAvatarSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...body,
    type: z.enum(["clover", "flower", "bloom", "star", "ghost", "circle", "hexagon", "square", "triangle",
      "blob", "drop", "cloud", "pill", "pebble", "cat", "alien", "bean"]),
    eyeShape: z.enum(["cute", "sparkle", "pill", "button"]),
    blush: z.boolean(),
    hat: z.enum(["none", "headphones", "bowtie", "bucket", "beanie", "beret", "cap", "bow", "crown"]),
    accessory: accent,
    glasses: z.enum(["none", "round", "square", "shades", "tea", "monocle"]),
    frame: accent,
  }),
  z.strictObject({
    ...body,
    type: z.enum(["droid", "mech", "bracket", "cog", "keycap", "key", "hexplate", "diamond", "arch", "chip",
      "trigon", "shield", "mushroom", "cloudlet", "slant", "stepped", "blossom", "card", "capsule", "pentagon"]),
    glowColor: z.enum(["#9fe8ff", "#b7ffcf", "#ffd59a", "#ff9fd1", "#ffffff"]),
  }),
]);
export type CloudBotAvatar = z.infer<typeof CloudBotAvatarSchema>;

const name = z.string().trim().min(1).max(40).regex(/^[^\p{Cc}\p{Cs}]+$/u);
const instructions = z.string().max(32_768).refine(value => !value.includes("\0") && !/\p{Cs}/u.test(value)).nullable();
export const CloudBotCreateSchema = z.strictObject({
  name, avatar: CloudBotAvatarSchema, instructions: instructions.default(null),
  projectId: z.uuid().toLowerCase().optional(), agent: CloudV2AgentSchema,
  model: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_.:/[\]-]+$/),
  effort: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/).nullable().default(null),
  fast: z.boolean().default(false),
});
export const BotChoiceSchema = z.strictObject({
  agent: z.enum(["claude", "cursor"]),
  model: CloudBotCreateSchema.shape.model,
  effort: CloudBotCreateSchema.shape.effort.removeDefault(),
  fast: z.boolean(),
});
export type BotChoice = z.infer<typeof BotChoiceSchema>;

export function botChoice({ agent, model, effort, fast }: CloudBot): BotChoice {
  return BotChoiceSchema.parse({ agent, model, effort, fast });
}

export const CloudBotUpdateSchema = z.strictObject({
  expectedRevision: z.number().int().positive().max(2_147_483_647),
  name: name.optional(), avatar: CloudBotAvatarSchema.optional(), instructions: instructions.optional(),
}).refine(patch => patch.name !== undefined || patch.avatar !== undefined || patch.instructions !== undefined);
export type CloudBotCreate = z.infer<typeof CloudBotCreateSchema>;
export type CloudBotUpdate = z.infer<typeof CloudBotUpdateSchema>;
type Repository = Pick<CloudProjectRepository, "repository" | "repositoryId" | "defaultBranch" | "fetchSubmodules">;
export type BotLifecycle = "active" | "paused" | "archived";
export type BotActivity = "idle" | "waking" | "working" | "sleeping" | "failed";
export type CloudBot = Omit<CloudBotCreate, "projectId"> & {
  projectId: string | null;
  lifecycle: BotLifecycle; activity: BotActivity; hasRun: boolean; failureReason: "wake_failed" | "start_failed" | null;
  id: string; organizationId: string; ownerUserId: string; repositories: Repository[];
  revision: number; createdAt: string; updatedAt: string;
};
type CloudBotSummary = Pick<CloudBot, "id" | "name" | "avatar" | "revision" | "updatedAt" | "lifecycle" | "activity" | "hasRun" | "failureReason">;

const notFound = () => new HttpError(404, "not_found", "Bot not found");
const invalid = () => new HttpError(422, "invalid_request", "Invalid Bot settings");
const projectChanged = () => new HttpError(409, "project_changed", "The project changed. Review its repositories before creating the Bot.");
export const cloudBotRequestKey = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const uuid = z.uuid();

type Row = {
  lifecycle: BotLifecycle; activity: BotActivity; hasRun: boolean; failureReason: "wake_failed" | "start_failed" | null;
  id: string; org_id: string; owner_user_id: string; project_id: string | null; repositories: Repository[];
  name: string; instructions: string | null; avatar: CloudBotAvatar; agent: CloudBot["agent"];
  model: string; effort: string | null; fast: boolean; revision: number; created_at: Date; updated_at: Date;
};
// An expired completion cancels only the queued continuation. A real Stop
// records its cause even when the outstanding turn later reports completion.
export const botStoppedSql = "p.cancel_requested AND (p.state<>'completed' OR p.cancel_cause IS NOT NULL)";

// Only a delivery that never began and was not stopped by its owner can be retried.
const neverBeganSql = `p.begun_at IS NULL AND p.cancel_cause IS NULL AND t.reply IS NULL
  AND (p.start_failed OR (w.state='failed' AND p.state IN ('queued','inboxed') AND NOT p.cancel_requested))`;
export const botWakeFailedSql = `p.receipt->>'workspaceState' IN ('stopped','stopping','starting') AND ${neverBeganSql}`;
export const botStartFailedSql = `t.ordinal=1 AND p.receipt->>'workspaceState'='creating' AND ${neverBeganSql}
  AND w.state='failed' AND w.running_at IS NULL AND w.checkpoint_object IS NULL
  AND w.error_code IS DISTINCT FROM 'sandbox_missing'`;

// Stop fences replies at once. A running worker can still be interrupting
// the provider until it acknowledges the new epoch or reports an outcome.
export const botStopPendingSql = `p.cancel_requested AND p.cancel_cause='user'
  AND p.state IN ('dispatching','accepted') AND w.state='running' AND p.worker_boot_id=w.worker_boot_id
  AND EXISTS (SELECT 1 FROM cloud_v2_prompt_chats c WHERE c.workspace_id=p.workspace_id
    AND c.chat_id=p.chat_id AND c.epoch>p.epoch AND c.stop_acked_epoch<=p.epoch)`;

// After recovery the latest turn may still belong to a previous workspace.
export const botActivitySql = `coalesce((
  SELECT CASE
    WHEN w.id IS NULL AND (b.parent_workspace_id IS NOT NULL OR t.id IS NOT NULL) THEN 'failed'
    WHEN w.state IN ('failed','deleting','deleted') OR w.archived_at IS NOT NULL THEN 'failed'
    WHEN w.state IN ('creating','starting') THEN 'waking'
    WHEN ${botStopPendingSql} THEN 'working'
    WHEN ${botStoppedSql} THEN CASE WHEN w.state IN ('stopping','stopped') THEN 'sleeping' ELSE 'idle' END
    WHEN p.state IN ('queued','inboxed','dispatching','accepted') THEN CASE WHEN w.state='running' THEN 'working' ELSE 'waking' END
    WHEN t.workspace_id=w.id AND NOT t.answered AND (p.state IS NULL OR p.state IN ('failed','interrupted','completed')) THEN 'failed'
    WHEN w.state IN ('stopping','stopped') THEN 'sleeping'
    ELSE 'idle' END
  FROM (SELECT 1) seed
  LEFT JOIN LATERAL (SELECT id,workspace_id,reply IS NOT NULL AS answered FROM cloud_v2_bot_turns WHERE bot_id=b.id ORDER BY ordinal DESC LIMIT 1) t ON true
  LEFT JOIN cloud_v2_workspaces w ON w.id=coalesce(b.parent_workspace_id,t.workspace_id)
    AND w.creator_user_id=b.owner_user_id AND w.org_id=b.org_id AND w.bot_parent->>'id'=b.id::text
  LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.user_message_id=t.id::text
),'idle') AS activity,
  EXISTS (SELECT 1 FROM cloud_v2_bot_turns t LEFT JOIN cloud_v2_prompt_outbox p
    ON p.workspace_id=t.workspace_id AND p.user_message_id=t.id::text
    WHERE t.bot_id=b.id AND (t.reply IS NOT NULL OR p.begun_at IS NOT NULL)) AS "hasRun",
  (SELECT CASE WHEN ${botWakeFailedSql} AND w.state='failed' THEN 'wake_failed'
      WHEN ${botStartFailedSql} THEN 'start_failed' END
    FROM cloud_v2_bot_turns t JOIN cloud_v2_workspaces w ON w.id=t.workspace_id AND w.bot_parent->>'id'=b.id::text
    LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.user_message_id=t.id::text
    WHERE t.bot_id=b.id AND w.id=coalesce(b.parent_workspace_id,t.workspace_id)
    ORDER BY t.ordinal DESC LIMIT 1) AS "failureReason"`;
const columns = `lifecycle,${botActivitySql},id,org_id,owner_user_id,project_id,repositories,name,instructions,avatar,agent,model,effort,fast,revision,created_at,updated_at`;
function bot(row: Row): CloudBot {
  return { lifecycle: row.lifecycle, activity: row.activity, hasRun: row.hasRun, failureReason: row.failureReason, id: row.id, organizationId: row.org_id, ownerUserId: row.owner_user_id, projectId: row.project_id,
    repositories: row.repositories, name: row.name, instructions: row.instructions, avatar: row.avatar, agent: row.agent,
    model: row.model, effort: row.effort, fast: row.fast, revision: row.revision,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() };
}

// Project ACLs and seat checks need a system transaction. Bind the actor too so Bot RLS
// still enforces private ownership, including across successive uses of the same connection.
export async function authorizeCloudBotOwner(tx: Tx, org: string, user: string, write: boolean, access: "active" | "history" | "stop" = "active", previewBotHomes = false) {
  if (!uuid.safeParse(org).success || !uuid.safeParse(user).success) throw notFound();
  const result = await tx.query<{ enabled: boolean }>(`SELECT cloud_organization_enabled(o) AS enabled, set_config('app.user_id',u.id::text,true),set_config('app.bot_org_id',o.id::text,true)
    FROM organization_members m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.org_id
    WHERE m.org_id=$1 AND m.user_id=$2 AND ${botStaff(previewBotHomes).text} AND u.auth_status='active' AND u.deleted_at IS NULL
      AND o.deleted_at IS NULL AND o.lifecycle_status='active' AND CASE WHEN o.is_personal THEN o.created_by=m.user_id AND current_setting('app.cloud_personal',true)='1'
               ELSE cloud_organization_enabled(o) END
      AND ${memberNotOnHoldSql("m.org_id", "m.user_id")}
    ${write ? "FOR SHARE OF m,o,u" : ""}`, [org, user]);
  const row = result.rows[0];
  if (!row) throw notFound();
  if (!row.enabled && access === "active")
    throw new HttpError(403, "pro_required", "Cloud workspaces need Pro. This workspace opens again when Pro is active.");
  return !row.enabled;
}

export async function approvedScope(tx: Tx, org: string, user: string, projectId: string, approved: CloudProject): Promise<Repository[]> {
  if (approved.id !== projectId || approved.organizationId !== org) throw notFound();
  const project = (await tx.query<{ updated_at: Date; level: string; owner_user_id: string | null }>(
    `SELECT updated_at,level,owner_user_id FROM cloud_projects
     WHERE org_id=$1 AND id=$2 AND (level='organization' OR owner_user_id=$3) FOR SHARE`, [org, projectId, user])).rows[0];
  if (!project) throw notFound();
  if (project.updated_at.toISOString() !== approved.updatedAt || project.level !== approved.level ||
      project.owner_user_id !== approved.ownerUserId) throw projectChanged();

  // Project edits replace the ordered rows under the project lock. Compare the full approval
  // after acquiring it, even if two edits shared a millisecond. Never persist setup or connections.
  const { rows } = await tx.query<CloudProjectRepository>(`SELECT repository,repository_id AS "repositoryId",
    connection AS "connectionId",default_branch AS "defaultBranch",fetch_submodules AS "fetchSubmodules",
    position,setup,setup_script AS "setupScript" FROM cloud_project_repositories
    WHERE project_id=$1 ORDER BY position FOR SHARE`, [projectId]);
  if (!rows.length || rows.length > PROJECT_REPOSITORY_LIMIT || !isDeepStrictEqual(rows, approved.repositories)) throw projectChanged();
  return rows.map(({ repository, repositoryId, defaultBranch, fetchSubmodules }) => ({ repository, repositoryId, defaultBranch, fetchSubmodules }));
}

export async function saveBotModel(tx: Tx, current: CloudBot, change: BotChoice) {
  await tx.query("SELECT set_config('app.bot_model_change',$1,true)", [current.id + ":" + current.revision]);
  const row = (await tx.query<Row>(`UPDATE cloud_v2_bots AS b SET agent=$5,model=$6,effort=$7,fast=$8,
    revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND owner_user_id=$2 AND id=$3 AND revision=$4 AND lifecycle='active' RETURNING ${columns}`,
  [current.organizationId, current.ownerUserId, current.id, current.revision,
    change.agent, change.model, change.effort, change.fast])).rows[0];
  if (!row) throw notFound();
  return bot(row);
}

export class CloudBots {
  constructor(private readonly pool: pg.Pool, private readonly previewBotHomes = false) {}

  async create(organizationId: string, userId: string, requestId: string, input: CloudBotCreate, project?: CloudProject): Promise<CloudBot> {
    const parsed = CloudBotCreateSchema.safeParse(input);
    if (!parsed.success || !cloudBotRequestKey.safeParse(requestId).success) throw invalid();
    const settings = parsed.data;
    return withSystemTx(this.pool, async tx => {
      await authorizeCloudBotOwner(tx, organizationId, userId, true, "active", this.previewBotHomes);
      if (settings.projectId !== project?.id) throw invalid();
      // A legacy project binding cannot separate private replies from ordinary
      // history after Pro ends. Personal Bots always record reads per turn.
      if (project && (await tx.query("SELECT 1 FROM organizations WHERE id=$1 AND is_personal", [organizationId])).rowCount)
        throw invalid();
      const repositories = project ? await approvedScope(tx, organizationId, userId, project.id, project) : [];
      const hash = createHash("sha256").update(JSON.stringify({ settings, repositories })).digest("hex");
      const scope = [organizationId, userId, requestId];
      const inserted = await tx.query<Row>(`INSERT INTO cloud_v2_bots AS b
        (org_id,owner_user_id,request_id,request_hash,id,project_id,repositories,name,instructions,avatar,agent,model,effort,fast)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (org_id,owner_user_id,request_id) DO NOTHING RETURNING ${columns}`,
      [...scope, hash, randomUUID(), settings.projectId ?? null, JSON.stringify(repositories), settings.name, settings.instructions,
        settings.avatar, settings.agent, settings.model, settings.effort, settings.fast]);
      if (inserted.rows[0]) return bot(inserted.rows[0]);

      // A concurrent insert may commit after the INSERT snapshot. Read its receipt in a new statement.
      const prior = (await tx.query<Row & { request_hash: string }>(`SELECT ${columns},request_hash FROM cloud_v2_bots b
        WHERE org_id=$1 AND owner_user_id=$2 AND request_id=$3`, scope)).rows[0];
      if (!prior) throw notFound();
      if (prior.request_hash !== hash) throw new HttpError(409, "idempotency_conflict", "This request already created a different Bot.");
      return bot(prior);
    });
  }

  async list(organizationId: string, userId: string): Promise<CloudBotSummary[]> {
    return withSystemTx(this.pool, async tx => {
      await authorizeCloudBotOwner(tx, organizationId, userId, false, "history", this.previewBotHomes);
      const result = await tx.query<Pick<Row, "id" | "name" | "avatar" | "revision" | "updated_at" | "lifecycle" | "activity" | "hasRun" | "failureReason">>(
        `SELECT id,name,avatar,revision,updated_at,lifecycle,${botActivitySql} FROM cloud_v2_bots b
        WHERE org_id=$1 AND owner_user_id=$2 ORDER BY created_at DESC,id`, [organizationId, userId]);
      return result.rows.map(({ updated_at, ...summary }) => ({ ...summary, updatedAt: updated_at.toISOString() }));
    });
  }

  async get(organizationId: string, userId: string, botId: string): Promise<CloudBot> {
    if (!uuid.safeParse(botId).success) throw notFound();
    return withSystemTx(this.pool, async tx => {
      await authorizeCloudBotOwner(tx, organizationId, userId, false, "history", this.previewBotHomes);
      const row = (await tx.query<Row>(`SELECT ${columns} FROM cloud_v2_bots b
        WHERE org_id=$1 AND owner_user_id=$2 AND id=$3`, [organizationId, userId, botId])).rows[0];
      if (!row) throw notFound();
      return bot(row);
    });
  }

  async update(organizationId: string, userId: string, botId: string, patch: CloudBotUpdate, authorize?: (tx: Tx) => Promise<void>): Promise<CloudBot> {
    if (!uuid.safeParse(botId).success) throw notFound();
    const parsed = CloudBotUpdateSchema.safeParse(patch);
    if (!parsed.success) throw invalid();
    const edit = parsed.data;
    return withSystemTx(this.pool, async tx => {
      await authorizeCloudBotOwner(tx, organizationId, userId, true, "active", this.previewBotHomes);
      await authorize?.(tx);
      const scope = [organizationId, userId, botId];
      const row = (await tx.query<Row>(`UPDATE cloud_v2_bots AS b SET name=coalesce($5,name),avatar=coalesce($6,avatar),
        instructions=CASE WHEN $7 THEN $8 ELSE instructions END,revision=revision+1,updated_at=clock_timestamp()
        WHERE org_id=$1 AND owner_user_id=$2 AND id=$3 AND lifecycle<>'archived' AND revision=$4 RETURNING ${columns}`,
      [...scope, edit.expectedRevision, edit.name, edit.avatar, edit.instructions !== undefined, edit.instructions])).rows[0];
      if (row) return bot(row);
      if (!(await tx.query("SELECT 1 FROM cloud_v2_bots WHERE org_id=$1 AND owner_user_id=$2 AND id=$3", scope)).rowCount) throw notFound();
      throw new HttpError(409, "bot_revision_conflict", "This Bot changed. Reload it before saving.");
    });
  }
}
