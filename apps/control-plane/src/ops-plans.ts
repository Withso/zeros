import { createHash } from "node:crypto";
import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { withSystemTx, type Tx } from "./db.js";
import { requireFreshOpsUser, type OpsDeploymentChannel } from "./ops.js";
import { PRO_ORGANIZATION_MEMBER_LIMIT } from "./organization-seats.js";
import { ORGANIZATION_RIGHTS_SQL, compareRights, type PlanRightsLine } from "./plan-rights.js";
import { ORGANIZATION_PLANS, PLAN_IDS, type PlanId } from "./plans.js";

const id = z.string().uuid();
const search = z.union([z.object({ id }).strict(), z.object({ email: z.string().trim().email().max(320) }).strict()]);
const proposal = z.object({ plan: z.enum(PLAN_IDS).nullable(), validUntil: z.string().datetime({ offset: true }).nullable() }).strict();
const write = proposal.extend({
  reason: z.string().trim().min(1).max(512),
  expectedRevision: z.number().int().nonnegative().safe(),
  lossesDigest: z.string().max(128).nullish(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpError(422, "invalid_input", "Invalid request");
  return result.data;
}
const denied = () => new HttpError(403, "forbidden", "Platform owner required");
const missing = () => new HttpError(404, "not_found", "Not found");
const changed = () => new HttpError(409, "plan_revision_changed", "The plan changed. Find the organization again.");

const ACTOR = `SELECT id FROM users WHERE id=$1 AND staff_role='platform_owner'
  AND auth_status='active' AND deleted_at IS NULL AND auth_revision=$2 FOR SHARE`;

async function checkActor(tx: Tx, user: AuthedUser) {
  const result = await tx.query(`SELECT set_config('app.user_id',actor.id::text,true) FROM (${ACTOR}) actor`,
    [user.id, user.accountRevision]);
  if (!result.rowCount) throw denied();
}

const SUMMARY = `SELECT o.id, o.name, o.is_personal AS personal, p.plan, p.valid_from AS "validFrom", p.valid_until AS "validUntil",
    organization_plan_revision(o.id)::int AS revision,
    (SELECT count(*)::int FROM organization_members m WHERE m.org_id=o.id) AS members,
    CASE WHEN p.plan='internal' THEN organization_internal_issue(o.id) END AS issue
  FROM organizations o LEFT JOIN organization_plans p ON p.org_id=o.id
  WHERE o.deleted_at IS NULL AND o.lifecycle_status='active'`;

type Snapshot = {
  id: string;
  revision: number;
  current: PlanId | null;
  lines: PlanRightsLine[];
  invitations: string[];
  workspaces: { id: string; creator: string }[];
};

// A preview locks only its caller. PUT takes this same snapshot after obtaining the organization lock.
async function snapshot(tx: Tx, user: AuthedUser, org: string) {
  const { rows: [row] } = await tx.query<Snapshot>(`WITH actor AS MATERIALIZED (${ACTOR})
    SELECT o.id, organization_plan_revision(o.id)::int AS revision, organization_plan_rules(o.id)->>'id' AS current,
      coalesce((SELECT jsonb_agg(r ORDER BY r."userId") FROM (${ORGANIZATION_RIGHTS_SQL}) r),'[]') AS lines,
      ARRAY(SELECT id FROM invitations WHERE org_id=o.id AND accepted_at IS NULL AND revoked_at IS NULL
        AND expires_at>now() ORDER BY created_at,id) AS invitations,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',w.id,'creator',w.creator_user_id) ORDER BY w.id)
        FROM cloud_v2_workspaces w WHERE w.org_id=o.id AND w.execution_mode='active'
          AND w.state NOT IN ('deleting','deleted') AND w.creator_user_id IS NOT NULL),'[]') AS workspaces
    FROM actor LEFT JOIN organizations o ON o.id=$3 AND o.deleted_at IS NULL AND o.lifecycle_status='active'`,
    [user.id, user.accountRevision, org]);
  if (!row) throw denied();
  if (!row.id) throw missing();
  return row;
}

function losses(data: Snapshot, before: PlanId | null, after: PlanId | null) {
  const { lines, invitations, workspaces } = data;
  const held = (line: PlanRightsLine, plan: PlanId | null) => plan === null
    ? line.seat === "hold" : line.position > (ORGANIZATION_PLANS[plan].members ?? Infinity);
  const enteringHold = new Set(lines.filter(line => !held(line, before) && held(line, after)).map(line => line.userId));
  const available = (plan: PlanId | null) => Math.max(0,
    (plan === null ? PRO_ORGANIZATION_MEMBER_LIMIT : ORGANIZATION_PLANS[plan].members ?? Infinity) - lines.length);
  const rights = compareRights(lines, () => after, before).losses;
  // Existing invitations reserve places in creation order. Bind approval to the exact affected ids.
  const excess = invitations.slice(available(after), available(before)).sort();
  const affected = workspaces.filter(w => enteringHold.has(w.creator));
  const counts = { rights: rights.length, members: new Set(rights.map(r => r.userId)).size,
    held: enteringHold.size, workspaces: affected.length, invitations: excess.length };
  return { counts, changes: { rights, held: [...enteringHold], workspaces: affected, invitations: excess } };
}

function preview(data: Snapshot, input: z.infer<typeof proposal>) {
  const { plan, validUntil } = input;
  if (validUntil && (!plan || !(Date.parse(validUntil) > Date.now())))
    throw new HttpError(422, "invalid_input", "Choose a future end date for a plan.");
  const { counts, changes } = losses(data, data.current, plan);
  const lossesDigest = Object.values(counts).some(n => n > 0)
    ? createHash("sha256").update(JSON.stringify([data.id, data.revision, data.current, plan, validUntil, changes])).digest("hex")
    : null;
  return { revision: data.revision, losses: counts, lossesDigest,
    expiryLosses: validUntil ? losses(data, plan, null).counts : null };
}

export function createOpsPlanRoutes(pool: pg.Pool, channel: OpsDeploymentChannel) {
  const app = new Hono();
  const base = "/v1/ops/organizations";
  app.use(`${base}/*`, async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (channel !== "alpha" && channel !== "development") throw missing();
    const user = c.get("user");
    requireFreshOpsUser(user);
    if (user.staffRole !== "platform_owner") throw denied();
    await next();
  });

  app.post(`${base}/find`, async c => {
    const body = parse(search, await c.req.json().catch(() => null));
    const organizations = await withSystemTx(pool, async tx => {
      await checkActor(tx, c.get("user"));
      return (await tx.query(`${SUMMARY} AND (o.id=$1 OR EXISTS (
          SELECT 1 FROM organization_members m JOIN users u ON u.id=m.user_id
          WHERE m.org_id=o.id AND m.role='owner' AND u.deleted_at IS NULL AND u.auth_status NOT IN ('deleted','deletion_pending')
            AND lower(u.email)=lower($2)))
        ORDER BY o.name,o.id`, ["id" in body ? body.id : null, "email" in body ? body.email : null])).rows;
    });
    return c.json({ organizations });
  });

  app.get(`${base}/internal`, async c => {
    const organizations = await withSystemTx(pool, async tx => {
      await checkActor(tx, c.get("user"));
      return (await tx.query(`${SUMMARY} AND p.plan='internal' ORDER BY o.name,o.id`)).rows;
    });
    return c.json({ organizations });
  });

  app.post(`${base}/:id/plan/preview`, async c => {
    const org = parse(id, c.req.param("id"));
    const body = parse(proposal, await c.req.json().catch(() => null));
    return c.json(await withSystemTx(pool, async tx => preview(await snapshot(tx, c.get("user"), org), body)));
  });

  app.put(`${base}/:id/plan`, async c => {
    const org = parse(id, c.req.param("id"));
    const body = parse(write, await c.req.json().catch(() => null));
    const user = c.get("user");
    const result = await withSystemTx(pool, async tx => {
      await checkActor(tx, user);
      if (!(await tx.query("SELECT id FROM organizations WHERE id=$1 AND deleted_at IS NULL AND lifecycle_status='active' FOR UPDATE", [org])).rowCount)
        throw missing();
      const data = await snapshot(tx, user, org);
      if (data.revision !== body.expectedRevision) throw changed();
      const review = preview(data, body);
      if (review.lossesDigest && review.lossesDigest !== body.lossesDigest)
        throw new HttpError(409, "plan_change_loses_rights", "Review the current losses before continuing.", review);
      try {
        await tx.query("SET LOCAL app.organization_plan_ops='on'");
        const result = await tx.query("SELECT set_organization_plan($1,$2,$3,$4,$5)::int AS revision",
          [org, body.plan, body.validUntil, body.expectedRevision, body.reason]);
        return result.rows[0];
      } catch (error) {
        switch ((error as pg.DatabaseError).code) {
          case "42501": throw denied();
          case "P0002": throw missing();
          case "P5001": throw changed();
          case "P5002": throw new HttpError(409, "internal_unavailable", "Internal requires at least one active owner and all active owners must be staff.");
          case "22023": throw new HttpError(422, "invalid_input", "Invalid plan change");
          default: throw error;
        }
      }
    });
    return c.json(result);
  });
  return app;
}
