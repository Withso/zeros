import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type pg from "pg";
import { withSystemTx, type Tx } from "../db.js";
import { HttpError } from "../authz.js";
import { rateLimit } from "../ratelimit.js";
import { RepositoryBehaviorSchema, type RepositoryBehavior } from "./contract.js";
import { requireCloudRepositoryMember, type CloudEnvironmentAdmission } from "./environment-store.js";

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
  app.use(path, bodyLimit({ maxSize: 8192 }), rateLimit("repository-behavior", 90, 60_000));
  app.on(["GET", "PATCH"], path, async c => {
    c.header("Cache-Control", "no-store");
    const target = z.object({ organization: z.string().uuid(), repository: z.string().max(201).regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/) })
      .safeParse({ organization: c.req.param("org"), repository: c.req.query("repository") });
    if (!target.success) throw new HttpError(422, "invalid_repository", "Choose a GitHub repository.");
    const { organization, repository } = target.data;
    const user = c.get("user").id;
    const scope = { organizationId: organization, userId: user };
    await withSystemTx(pool, tx => requireCloudRepositoryMember(tx, scope));
    const proof = await authorize(organization, user, repository);
    if (c.req.method === "GET") {
      const settings = await withSystemTx(pool, tx => readRepositoryBehavior(tx, organization, user, proof.repositoryId));
      await proof.assertReadable();
      await withSystemTx(pool, tx => requireCloudRepositoryMember(tx, scope));
      return c.json({ repositoryId: proof.repositoryId, settings: settings ?? {} });
    }
    const patch = z.object({ repositoryId: z.literal(proof.repositoryId), changes: RepositoryBehaviorSchema.extend({
      review: RepositoryBehaviorSchema.shape.review.nullable(),
    }).strict() }).strict().safeParse(await c.req.json().catch(() => null));
    if (!patch.success) throw new HttpError(422, "invalid_settings", "Choose a valid repository setting.");
    const settings = await withSystemTx(pool, async tx => {
      await requireCloudRepositoryMember(tx, scope, true);
      await proof.assertCurrent(tx);
      const row = await tx.query<{ settings: RepositoryBehavior }>(
        `INSERT INTO cloud_repository_behavior (org_id,owner_user_id,repository_id,settings)
          VALUES ($1,$2,$3,jsonb_strip_nulls($4::jsonb))
          ON CONFLICT (org_id,owner_user_id,repository_id) DO UPDATE
          SET settings=jsonb_strip_nulls((cloud_repository_behavior.settings - 'run') || $4::jsonb) RETURNING settings`,
        [organization, user, proof.repositoryId, JSON.stringify(patch.data.changes)]);
      const refreshed = await tx.query(`UPDATE cloud_v2_workspaces w SET login_revision=login_revision+1
        WHERE w.org_id=$1 AND w.creator_user_id=$2 AND w.state IN ('creating','starting','running') AND
          (EXISTS (SELECT 1 FROM cloud_v2_github_sources s WHERE s.workspace_id=w.id AND s.repository_id=$3)
           OR EXISTS (SELECT 1 FROM cloud_v2_workspace_repositories r WHERE r.workspace_id=w.id AND r.repository_id=$3))`,
        [organization, user, proof.repositoryId]);
      if (refreshed.rowCount) await tx.query("SELECT pg_notify('zeros_cloud_v2_logins',$1)",
        [JSON.stringify({ organizationId: organization, ownerUserId: user })]);
      return RepositoryBehaviorSchema.parse(row.rows[0]!.settings);
    });
    return c.json({ repositoryId: proof.repositoryId, settings });
  });
  return app;
}
