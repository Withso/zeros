import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type pg from "pg";
import { withSystemTx, type Tx } from "../db.js";
import { HttpError } from "../authz.js";
import { rateLimit } from "../ratelimit.js";
import { RepositoryBehaviorSchema, withoutReviewEffort, withoutRunActions, type RepositoryBehavior } from "./contract.js";
import { requireCloudRepositoryMember, type CloudEnvironmentAdmission } from "./environment-store.js";
import { repositoryIconRoutes } from "./repository-icons.js";

/** Text the desktop appends to its Create PR, review, fix-errors and resolve-conflicts briefs. */
export const RepositoryPromptsSchema = z.object({
  create_pr: z.string().trim().min(1).max(2000).optional(),
  code_review: z.string().trim().min(1).max(2000).optional(),
  fix_errors: z.string().trim().min(1).max(2000).optional(),
  resolve_merge_conflicts: z.string().trim().min(1).max(2000).optional(),
}).strict();
const PromptChangesSchema = z.object(Object.fromEntries(Object.entries(RepositoryPromptsSchema.shape)
  .map(([key, value]) => [key, value.unwrap().nullable().optional()])) as {
  [K in keyof typeof RepositoryPromptsSchema.shape]: z.ZodOptional<z.ZodNullable<z.ZodString>> }).strict();

async function readRepositoryPrompts(tx: Tx, organization: string, user: string, repositoryId: string) {
  const row = (await tx.query<{ prompts: unknown }>(
    "SELECT prompts FROM cloud_repository_behavior WHERE org_id=$1 AND owner_user_id=$2 AND repository_id=$3",
    [organization, user, repositoryId])).rows[0];
  return RepositoryPromptsSchema.parse(row?.prompts ?? {});
}
// Present only when set, so the document stays unchanged for anyone who never saves a prompt.
const withPrompts = (prompts: z.infer<typeof RepositoryPromptsSchema>) => Object.keys(prompts).length ? { prompts } : {};

export async function readRepositoryBehavior(tx: Tx, organization: string, user: string | null, repositoryId: string) {
  if (!user) return undefined;
  const row = (await tx.query<{ settings: unknown }>(
    "SELECT settings - 'run' AS settings FROM cloud_repository_behavior WHERE org_id=$1 AND owner_user_id=$2 AND repository_id=$3",
    [organization, user, repositoryId])).rows[0];
  return row ? RepositoryBehaviorSchema.parse(row.settings) : undefined;
}

export function repositoryBehaviorRoutes(pool: pg.Pool, authorize: CloudEnvironmentAdmission) {
  const app = new Hono();
  const path = "/v1/cloud-v2/organizations/:org/repository-behavior";
  app.use(path, bodyLimit({ maxSize: 262_144 }), rateLimit("repository-behavior", 90, 60_000));
  app.on(["GET", "PATCH"], path, async c => {
    c.header("Cache-Control", "no-store");
    const target = z.object({ organization: z.string().uuid(), repository: z.string().max(201).regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/) })
      .safeParse({ organization: c.req.param("org"), repository: c.req.query("repository") });
    if (!target.success) throw new HttpError(422, "invalid_repository", "Choose a GitHub repository.");
    const { organization, repository } = target.data;
    // Older desktops parse this document strictly; only one that names them (fields=review-effort,run-actions) sees newer fields.
    const fields = new Set((c.req.query("fields") ?? "").split(","));
    const shown = (settings: RepositoryBehavior) => {
      const effort = fields.has("review-effort") ? settings : withoutReviewEffort(settings);
      return fields.has("run-actions") ? effort : withoutRunActions(effort);
    };
    const user = c.get("user").id;
    const scope = { organizationId: organization, userId: user };
    await withSystemTx(pool, tx => requireCloudRepositoryMember(tx, scope));
    const proof = await authorize(organization, user, repository);
    if (c.req.method === "GET") {
      const [settings, prompts] = await withSystemTx(pool, async tx => [await readRepositoryBehavior(tx, organization, user, proof.repositoryId),
        await readRepositoryPrompts(tx, organization, user, proof.repositoryId)] as const);
      await proof.assertReadable();
      await withSystemTx(pool, tx => requireCloudRepositoryMember(tx, scope));
      return c.json({ repositoryId: proof.repositoryId, settings: shown(settings ?? {}), ...withPrompts(prompts) });
    }
    const patch = z.object({ repositoryId: z.literal(proof.repositoryId), changes: RepositoryBehaviorSchema.extend({
      review: RepositoryBehaviorSchema.shape.review.nullable(),
      review_effort: RepositoryBehaviorSchema.shape.review_effort.nullable(),
      review_fast: RepositoryBehaviorSchema.shape.review_fast.nullable(),
      run_actions: RepositoryBehaviorSchema.shape.run_actions.nullable(),
    }).strict().optional(), prompts: PromptChangesSchema.optional() }).strict()
      .refine(body => body.changes !== undefined || body.prompts !== undefined).safeParse(await c.req.json().catch(() => null));
    if (!patch.success) throw new HttpError(422, "invalid_settings", "Choose a valid repository setting.");
    const changes = patch.data.changes ?? {};
    const { settings, prompts } = await withSystemTx(pool, async tx => {
      await requireCloudRepositoryMember(tx, scope, true);
      await proof.assertCurrent(tx);
      const row = await tx.query<{ settings: RepositoryBehavior; prompts: unknown }>(
        `INSERT INTO cloud_repository_behavior (org_id,owner_user_id,repository_id,settings,prompts)
          VALUES ($1,$2,$3,jsonb_strip_nulls($4::jsonb),jsonb_strip_nulls($5::jsonb))
          ON CONFLICT (org_id,owner_user_id,repository_id) DO UPDATE
          SET settings=jsonb_strip_nulls((cloud_repository_behavior.settings - 'run') || $4::jsonb),
            prompts=jsonb_strip_nulls(cloud_repository_behavior.prompts || $5::jsonb) RETURNING settings,prompts`,
        [organization, user, proof.repositoryId, JSON.stringify(changes), JSON.stringify(patch.data.prompts ?? {})]);
      const result = { settings: RepositoryBehaviorSchema.parse(row.rows[0]!.settings), prompts: RepositoryPromptsSchema.parse(row.rows[0]!.prompts) };
      // Prompts stay in the desktop; only behavior reaches workers.
      if (!Object.keys(changes).length) return result;
      const refreshed = await tx.query(`UPDATE cloud_v2_workspaces w SET login_revision=login_revision+1
        WHERE w.org_id=$1 AND w.creator_user_id=$2 AND w.state IN ('creating','starting','running') AND
          (EXISTS (SELECT 1 FROM cloud_v2_github_sources s WHERE s.workspace_id=w.id AND s.repository_id=$3)
           OR EXISTS (SELECT 1 FROM cloud_v2_workspace_repositories r WHERE r.workspace_id=w.id AND r.repository_id=$3))`,
        [organization, user, proof.repositoryId]);
      if (refreshed.rowCount) await tx.query("SELECT pg_notify('zeros_cloud_v2_logins',$1)",
        [JSON.stringify({ organizationId: organization, ownerUserId: user })]);
      return result;
    });
    return c.json({ repositoryId: proof.repositoryId, settings: shown(settings), ...withPrompts(prompts) });
  });
  app.route("/", repositoryIconRoutes(pool, authorize));
  return app;
}
