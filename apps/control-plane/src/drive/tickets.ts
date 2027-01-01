import { signer, type DriveSettings } from "./settings.js";
import { createHash } from "node:crypto";
import type pg from "pg";
import type { Tx } from "../db.js";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { PROJECT_ORGANIZATION, PROJECT_USER, visibleProject } from "../cloud/projects.js";
import { cloudV2ActorAccess, CLOUD_V2_LIVE_ACCESS, CLOUD_V2_SHARED_EXECUTION } from "../cloud/workspace-access.js";
import { memberNotOnHoldSql } from "../organization-seats.js";
import type { CloudV2WorkerSession } from "../cloud/store.js";
import { withRetryableSystemTx } from "../db-retry.js";
import { ORGANIZATION_PLANS, type PlanId } from "../plans.js";

export const DriveRequest = z.strictObject({
  projects: z
    .array(
      z.strictObject({
        project: z.uuid().lowercase(),
        kind: z.enum(["project", "private", "both"]),
      }),
    )
    .min(1)
    .max(100)
    .refine((items) => new Set(items.map((item) => item.project)).size === items.length),
});
export const MacRequest = z.strictObject({
  repositories: z
    .array(
      z.strictObject({
        repository: z.string().regex(/^[1-9][0-9]{0,19}$/),
        organization: z.uuid().lowercase().optional(),
        project: z.uuid().lowercase().optional(),
      }),
    )
    .min(1)
    .max(100),
});
type Match = {
  index: number;
  organization: string;
  organizationName: string;
  project: string;
  projectName: string;
  shared: boolean;
};
type Request = z.infer<typeof DriveRequest>;
class MappingChanged extends Error {}
const denied = () => new HttpError(403, "drive_unavailable", "Drive unavailable");

// A visibility decision comes from the resource's own check. The two destructive
// actions have identical rights and will need a separate signed-in route.
export type Resource = { kind: "shared"; role: string } | { kind: "personal" | "private" | "bot"; owner: string };
export function rights(resource: Resource, user: string, visible: boolean, machine: boolean) {
  const owns = resource.kind === "shared" ? ["owner", "admin"].includes(resource.role) : resource.owner === user;
  const write = visible && (resource.kind === "shared" || resource.kind === "bot" || owns);
  return {
    read: write,
    write,
    emptyBin: write && owns && !machine,
    deleteDrive: write && owns && !machine,
  };
}

type Row = {
  id: string;
  org_id: string;
  project_id: string;
  kind: "project" | "private";
  level: "organization" | "personal";
  owner_user_id: string | null;
  person_id: string | null;
  user_id: string | null;
  role: string;
  plan: PlanId;
  revision: string;
  expires_at: Date;
};

// Keep one statement per machine. Each locking SELECT marks just one table.
// ARRAY and count consume the entire preceding set before taking the next
// lock, even across organizations. A materialized CTE alone can stream rows.
// Queue issuers per person and organization. Compatible SHARE locks can
// starve a waiting removal. NO KEY UPDATE still allows foreign key checks.
// Recheck the machine last, including any change to the workspace's sharing.
const issue = `
WITH wanted AS (
 SELECT project,kind FROM unnest($1::uuid[], $2::text[]) AS request(project,kind)
), shared AS (
 SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=$6 AND ${CLOUD_V2_SHARED_EXECUTION}
), person AS (
 SELECT u.id FROM users u WHERE u.id=$3 AND ${PROJECT_USER} AND NOT EXISTS (SELECT 1 FROM shared)
 FOR NO KEY UPDATE OF u
), teams AS (
 SELECT o.id,o.created_by,actor.user_id FROM organizations o
 CROSS JOIN (SELECT id AS user_id FROM person UNION ALL SELECT NULL::uuid FROM shared) actor
 WHERE o.id IN (SELECT org_id FROM cloud_projects WHERE id=ANY($1)) AND ${PROJECT_ORGANIZATION}
   AND (actor.user_id IS NULL OR EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id=o.id AND m.user_id=actor.user_id))
 ORDER BY o.id FOR NO KEY UPDATE OF o
), members AS (
 SELECT m.org_id,m.user_id,m.role FROM organization_members m
 WHERE m.user_id=$3 AND m.org_id=ANY(ARRAY(SELECT id FROM teams WHERE user_id IS NOT NULL))
   AND ${memberNotOnHoldSql("m.org_id", "m.user_id")}
 ORDER BY m.org_id FOR SHARE OF m
), principals AS (
 SELECT org_id,user_id,role FROM members
 UNION ALL SELECT id,NULL::uuid,'member'::organization_role FROM teams WHERE user_id IS NULL
), projects AS (
 SELECT id,org_id,level,owner_user_id FROM cloud_projects
 WHERE id=ANY($1) AND org_id=ANY(ARRAY(SELECT org_id FROM principals))
 ORDER BY id FOR SHARE
), boot AS (
 SELECT w.id,w.org_id,w.project_id,w.private_owner_user_id,${CLOUD_V2_SHARED_EXECUTION} AS shared
 FROM cloud_v2_workspaces w WHERE w.id=$6 AND w.state='running' AND w.bot_parent IS NULL
   AND w.project_id=ANY(ARRAY(SELECT id FROM projects)) AND ${CLOUD_V2_LIVE_ACCESS}
   AND (${CLOUD_V2_SHARED_EXECUTION} OR (w.creator_user_id=$3 AND ${cloudV2ActorAccess("$3")}))
 FOR SHARE OF w
), desktop AS (
 SELECT id FROM auth_sessions WHERE provider='workos' AND provider_session_id=$5 AND user_id=$3
   AND (SELECT count(*) FROM projects)>0 AND status='active' AND client_kind='desktop'
   AND (provider_session_expires_at IS NULL OR provider_session_expires_at>clock_timestamp())
 FOR SHARE
), allowed AS (
 SELECT cloud_projects.id AS project_id,cloud_projects.level,cloud_projects.owner_user_id,m.org_id,
        m.role,req.kind,m.user_id,CASE WHEN req.kind='private' THEN m.user_id END AS person_id,
        coalesce(organization_plan_at(m.org_id,now())::text,
          CASE WHEN account_pro_active(o.created_by) THEN 'pro' ELSE 'free' END) AS plan
 FROM projects cloud_projects JOIN principals m ON m.org_id=cloud_projects.org_id
 JOIN teams o ON o.id=m.org_id JOIN wanted req ON req.project=cloud_projects.id
 WHERE ${visibleProject("m.user_id")} AND (m.user_id IS NOT NULL OR req.kind='project')
   AND (EXISTS (SELECT 1 FROM desktop) OR EXISTS (SELECT 1 FROM boot
     WHERE shared=(m.user_id IS NULL) AND project_id=cloud_projects.id AND org_id=m.org_id
       -- A creator-only boot on a shareable disk may become shared without
       -- replacing that disk. Only a private workspace can retain a private copy.
       AND (req.kind='project' OR (private_owner_user_id=m.user_id
         AND cloud_projects.level='personal' AND cloud_projects.owner_user_id=m.user_id))))
), visible AS MATERIALIZED (
 SELECT * FROM allowed WHERE plan<>'free'
), existing AS (
 SELECT d.* FROM visible v JOIN drives d USING(project_id,kind)
 WHERE d.person_id IS NOT DISTINCT FROM v.person_id
), inserted AS (
 INSERT INTO drives(org_id,project_id,kind,person_id)
 SELECT org_id,project_id,kind,person_id FROM visible
 EXCEPT SELECT org_id,project_id,kind,person_id FROM existing ORDER BY project_id,kind
 ON CONFLICT DO NOTHING RETURNING *
), registered AS (
 SELECT * FROM existing UNION ALL SELECT * FROM inserted
), stamp AS MATERIALIZED (
 SELECT nextval('drive_revision') AS revision, clock_timestamp()+interval '1 hour' AS expires_at FROM registered LIMIT 1
), issued AS (
 INSERT INTO drive_grants(drive_id,org_id,user_id,project_id,machine,revision,expires_at,session_id,workspace_id)
 SELECT r.id,r.org_id,v.user_id,r.project_id,$4,revision,expires_at,(SELECT id FROM desktop),(SELECT id FROM boot)
 FROM registered r JOIN visible v USING(project_id,kind) CROSS JOIN stamp ORDER BY r.id
 ON CONFLICT (drive_id,machine) WHERE due_at IS NULL DO UPDATE
 SET revision=greatest(drive_grants.revision,excluded.revision),expires_at=greatest(drive_grants.expires_at,excluded.expires_at)
 RETURNING drive_id
)
SELECT r.id,v.*,s.revision,s.expires_at FROM visible v
 LEFT JOIN registered r USING(project_id,kind)
 LEFT JOIN issued i ON i.drive_id=r.id LEFT JOIN stamp s ON true`;

export class DriveTickets {
  private readonly seal;
  constructor(
    private readonly pool: pg.Pool,
    private readonly settings: DriveSettings,
  ) {
    this.seal = signer(settings);
  }

  async repositories(user: Pick<AuthedUser, "id" | "authentication">, input: z.infer<typeof MacRequest>) {
    // Roll back any grants and repeat the complete lookup once. A second
    // race is transient, never evidence that the session lost access.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.lookup(user, input);
      } catch (error) {
        if (!attempt && error instanceof MappingChanged) continue;
        // Driver diagnostics can contain bound parameters.
        if (error instanceof HttpError && error.status === 403) throw denied();
        throw new HttpError(503, "drive_unavailable", "Drive lookup unavailable");
      }
    }
  }

  private async lookup(user: Pick<AuthedUser, "id" | "authentication">, { repositories }: z.infer<typeof MacRequest>) {
    const { sessionId, clientKind, machinePass } = user.authentication;
    if (!sessionId || machinePass || clientKind !== "desktop") throw denied();
    return withRetryableSystemTx(this.pool, async (tx) => {
      // The submitted numbers include private repositories. Bind them only
      // to this SELECT. Everything downstream uses ordinals and project IDs.
      const read = async () =>
        (
          await tx.query<Match>(
            `
        SELECT (w.n-1)::int AS index, o.id AS organization,o.name AS "organizationName",
          cloud_projects.id AS project,cloud_projects.name AS "projectName",cloud_projects.level='organization' AS shared
        FROM unnest($1::text[],$2::uuid[],$3::uuid[]) WITH ORDINALITY w(repo,org,choice,n)
        JOIN cloud_project_repositories r ON r.repository_id=w.repo
        JOIN cloud_projects ON cloud_projects.id=r.project_id
        JOIN organizations o ON o.id=cloud_projects.org_id
        JOIN organization_members m ON m.org_id=o.id AND m.user_id=$4
        JOIN users u ON u.id=m.user_id
        JOIN auth_sessions s ON s.user_id=u.id AND s.provider='workos' AND s.provider_session_id=$5
        WHERE (w.org IS NULL OR w.org=o.id) AND (w.choice IS NULL OR w.choice=cloud_projects.id)
          AND s.status='active' AND s.client_kind='desktop'
          AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>clock_timestamp())
          AND ${PROJECT_USER} AND ${PROJECT_ORGANIZATION} AND ${visibleProject("m.user_id")}
          AND ${memberNotOnHoldSql("m.org_id", "m.user_id")}
        ORDER BY w.n,cloud_projects.id`,
            [
              repositories.map((r) => r.repository),
              repositories.map((r) => r.organization ?? null),
              repositories.map((r) => r.project ?? null),
              user.id,
              sessionId,
            ],
          )
        ).rows;
      const rows = await read();
      const counts = new Map<number, number>();
      for (const { index } of rows) counts.set(index, (counts.get(index) ?? 0) + 1);
      const ambiguous = Array.from(counts)
        .filter(([, n]) => n > 1)
        .map(([i]) => i);
      const matches = rows.filter((r) => counts.get(r.index) === 1);
      if (!matches.length) {
        const noProjects =
          !ambiguous.length &&
          !(
            await tx.query(
              `
          SELECT 1 FROM cloud_projects
          JOIN organizations o ON o.id=cloud_projects.org_id
          JOIN organization_members m ON m.org_id=o.id AND m.user_id=$1
          JOIN users u ON u.id=m.user_id
          WHERE ${PROJECT_USER} AND ${PROJECT_ORGANIZATION} AND ${visibleProject("m.user_id")}
          AND ${memberNotOnHoldSql("m.org_id", "m.user_id")} LIMIT 1`,
              [user.id],
            )
          ).rowCount;
        return { matches, ambiguous, grant: null, noProjects };
      }
      const projects = Array.from(new Set(matches.map((r) => r.project)), (project) => ({
        project,
        kind: "both" as const,
      }));
      const grant = await this.desktop(user, { projects }, tx);
      // Issuance takes the project locks. Reject a changed membership or
      // repository mapping rather than applying a stale selection.
      if (JSON.stringify(await read()) !== JSON.stringify(rows)) throw new MappingChanged();
      return {
        matches: matches.filter((r) => !grant.refused.includes(r.project)),
        ambiguous,
        grant,
        noProjects: false,
      };
    });
  }

  desktop(user: Pick<AuthedUser, "id" | "authentication">, request: Request, tx?: Tx) {
    const { sessionId, clientKind, machinePass } = user.authentication;
    if (!sessionId || machinePass || clientKind !== "desktop") throw denied();
    const machine =
      "desktop-" +
      createHash("sha256")
        .update(user.id + "\0" + sessionId)
        .digest("base64url");
    return this.open(user.id, machine, request, sessionId, null, undefined, tx);
  }
  cloud(
    workspace: Pick<CloudV2WorkerSession, "id" | "creatorUserId" | "botParent" | "projectId" | "organizationId">,
    request: Request,
  ) {
    if (workspace.botParent || !workspace.projectId || request.projects.some((p) => p.project !== workspace.projectId))
      throw denied();
    return this.open(
      workspace.creatorUserId,
      "cloud-" + workspace.id,
      request,
      null,
      workspace.id,
      workspace.organizationId,
    );
  }
  private async open(
    user: string | null,
    machine: string,
    { projects }: Request,
    session: string | null,
    workspace: string | null,
    org?: string,
    transaction?: Tx,
  ) {
    const wanted = projects.flatMap((p) =>
      p.kind === "both"
        ? [
            { ...p, kind: "project" },
            { ...p, kind: "private" },
          ]
        : [p],
    );
    const run = async (tx: Tx) => {
      const params = [wanted.map((w) => w.project), wanted.map((w) => w.kind), user, machine, session, workspace];
      let { rows } = await tx.query<Row>(issue, params);
      // A concurrent first open can insert after this statement took its
      // snapshot. Only that case needs another READ COMMITTED snapshot.
      if (rows.some((r) => !r.id)) ({ rows } = await tx.query<Row>(issue, params));
      if (!rows.length || rows.some((r) => !r.id)) throw denied();
      const refused = projects
        .filter(
          (p) =>
            wanted.filter((w) => w.project === p.project).length !==
            rows.filter((r) => r.project_id === p.project).length,
        )
        .map((p) => p.project);
      const access: Record<string, [string, number | null, boolean]> = {};
      const drives = rows.map((row) => {
        const resource: Resource =
          row.kind === "private"
            ? { kind: "private", owner: row.person_id! }
            : row.level === "personal"
              ? { kind: "personal", owner: row.owner_user_id! }
              : { kind: "shared", role: row.role };
        const limit = ORGANIZATION_PLANS[row.plan].storageBytes;
        if ((org && row.org_id !== org) || limit === 0 || !rights(resource, user ?? "", true, true).write)
          throw denied();
        access[row.id] = [row.org_id, limit, resource.kind === "shared"];
        return { id: row.id, project: row.project_id, kind: row.kind };
      });
      const expires = rows[0]!.expires_at.getTime();
      const ticket = this.seal("drive-v1.", {
        access,
        machine,
        expires,
        revision: Number(rows[0]!.revision),
        account: rows[0]!.user_id,
        person: false,
        write: true,
      });
      return { ticket, expires, drives, refused, origin: this.settings.origin };
    };
    return transaction ? run(transaction) : withRetryableSystemTx(this.pool, run);
  }
}
