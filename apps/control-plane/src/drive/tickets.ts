import { signer, type DriveSettings } from "./settings.js";
import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { PROJECT_MEMBERS, visibleProject } from "../cloud/projects.js";
import { cloudV2ActorAccess, CLOUD_V2_LIVE_ACCESS, CLOUD_V2_SHARED_EXECUTION } from "../cloud/workspace-access.js";
import { memberNotOnHoldSql } from "../organization-seats.js";
import type { CloudV2WorkerSession } from "../cloud/store.js";
import { withSystemTx } from "../db.js";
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
type Request = z.infer<typeof DriveRequest>;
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
  role: string;
  plan: PlanId;
  revision: string;
  expires_at: Date;
};

// One statement per machine. Hold membership and project locks until all grants
// exist, so a concurrent delete either wins first or queues every grant.
const issue = `
WITH wanted AS (
 SELECT project,kind FROM unnest($1::uuid[], $2::text[]) AS request(project,kind)
), desktop AS MATERIALIZED (
 SELECT id FROM auth_sessions WHERE provider='workos' AND provider_session_id=$5 AND user_id=$3
   AND status='active' AND client_kind='desktop' AND (provider_session_expires_at IS NULL OR provider_session_expires_at>now())
 FOR SHARE
), boot AS MATERIALIZED (
 SELECT w.id,w.org_id,w.project_id,${CLOUD_V2_SHARED_EXECUTION} AS shared
 FROM cloud_v2_workspaces w WHERE w.id=$6 AND w.state='running' AND w.bot_parent IS NULL
   AND ${CLOUD_V2_LIVE_ACCESS}
   AND (${CLOUD_V2_SHARED_EXECUTION} OR (w.creator_user_id=$3 AND ${cloudV2ActorAccess("$3")}))
 FOR SHARE OF w
), personal AS (
 SELECT cloud_projects.id AS project_id,cloud_projects.level,cloud_projects.owner_user_id,o.id AS org_id,
        m.role,req.kind,m.user_id,CASE WHEN req.kind='private' THEN m.user_id END AS person_id,o.created_by
 ${PROJECT_MEMBERS}
 JOIN cloud_projects ON cloud_projects.org_id=o.id
 JOIN wanted req ON req.project=cloud_projects.id
 WHERE m.user_id=$3 AND ${visibleProject("m.user_id")} AND ${memberNotOnHoldSql("m.org_id", "m.user_id")}
   AND (EXISTS (SELECT 1 FROM desktop) OR EXISTS (SELECT 1 FROM boot WHERE NOT shared AND project_id=cloud_projects.id AND org_id=o.id))
 ORDER BY cloud_projects.id,req.kind FOR SHARE OF m,u,o,cloud_projects
), shared AS (
 SELECT cloud_projects.id,cloud_projects.level,cloud_projects.owner_user_id,o.id,
        'member'::organization_role,req.kind,NULL::uuid,NULL::uuid,o.created_by
 FROM boot JOIN organizations o ON o.id=boot.org_id
 JOIN cloud_projects ON cloud_projects.id=boot.project_id AND cloud_projects.org_id=o.id
 JOIN wanted req ON req.project=cloud_projects.id
 WHERE boot.shared AND req.kind='project' AND ${visibleProject("NULL")}
   AND o.deleted_at IS NULL AND o.lifecycle_status='active' AND cloud_organization_enabled(o)
 FOR SHARE OF o,cloud_projects
), visible AS MATERIALIZED (
 SELECT * FROM (SELECT p.*,coalesce(organization_plan_at(org_id,now())::text,
        CASE WHEN account_pro_active(created_by) THEN 'pro' ELSE 'free' END) AS plan
        FROM (SELECT * FROM personal UNION ALL SELECT * FROM shared) p) allowed WHERE plan<>'free'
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

  desktop(user: Pick<AuthedUser, "id" | "authentication">, request: Request) {
    const { sessionId, clientKind, machinePass } = user.authentication;
    if (!sessionId || machinePass || clientKind !== "desktop") throw denied();
    const machine =
      "desktop-" +
      createHash("sha256")
        .update(user.id + "\0" + sessionId)
        .digest("base64url");
    return this.open(user.id, machine, request, sessionId, null);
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
  ) {
    const wanted = projects.flatMap((p) =>
      p.kind === "both"
        ? [
            { ...p, kind: "project" },
            { ...p, kind: "private" },
          ]
        : [p],
    );
    return withSystemTx(this.pool, async (tx) => {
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
        person: false,
        write: true,
      });
      return { ticket, expires, drives, refused, origin: this.settings.origin };
    });
  }
}
