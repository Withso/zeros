import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type pg from "pg";
import { withSystemTx } from "../db.js";
import { HttpError, requireOrganizationMembership, requireOrganizationRole, roleAtLeast } from "../authz.js";
import { rateLimit } from "../ratelimit.js";
import { requireCloudRepositoryMember, type CloudEnvironmentAdmission } from "./environment-store.js";

/** Small enough to send to every member with the list: a glyph name, an emoji, or a downscaled PNG/JPEG. */
export const MAX_SHARED_ICON_UPLOAD_CHARS = 64_000;
export const RepositoryIconSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lucide"), value: z.string().regex(/^[a-z0-9-]{1,64}$/) }).strict(),
  z.object({ kind: z.literal("emoji"), value: z.string().min(1).max(32) }).strict(),
  z.object({ kind: z.literal("upload"),
    dataUrl: z.string().max(MAX_SHARED_ICON_UPLOAD_CHARS).regex(/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/) }).strict(),
]);
const RepositoryNameSchema = z.string().max(201).regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);

/** Repository icons an organization's owners and admins set for every member. */
export function repositoryIconRoutes(pool: pg.Pool, authorize: CloudEnvironmentAdmission) {
  const app = new Hono();
  const path = "/v1/cloud-v2/organizations/:org/repository-icons";
  app.use(path, bodyLimit({ maxSize: 72_000 }), rateLimit("repository-icons", 90, 60_000));
  app.get(path, async c => {
    c.header("Cache-Control", "no-store");
    const organization = z.string().uuid().safeParse(c.req.param("org"));
    if (!organization.success) throw new HttpError(404, "not_found", "Organization not found.");
    const user = c.get("user").id;
    const { icons, role } = await withSystemTx(pool, async tx => {
      await requireCloudRepositoryMember(tx, { organizationId: organization.data, userId: user });
      const role = await requireOrganizationMembership(tx, organization.data, user);
      const rows = await tx.query<{ repository_name: string; icon: unknown }>(
        "SELECT repository_name, icon FROM cloud_repository_icons WHERE org_id=$1 ORDER BY repository_name", [organization.data]);
      return { role, icons: rows.rows.flatMap(row => {
        const icon = RepositoryIconSchema.safeParse(row.icon);
        return icon.success ? [{ repository: row.repository_name, icon: icon.data }] : [];
      }) };
    });
    return c.json({ icons, canEdit: roleAtLeast(role, "admin") });
  });
  app.put(path, async c => {
    c.header("Cache-Control", "no-store");
    const target = z.object({ organization: z.string().uuid(), repository: RepositoryNameSchema })
      .safeParse({ organization: c.req.param("org"), repository: c.req.query("repository") });
    if (!target.success) throw new HttpError(422, "invalid_repository", "Choose a GitHub repository.");
    const body = z.object({ icon: RepositoryIconSchema.nullable() }).strict().safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new HttpError(422, "invalid_icon", "Choose an icon, an emoji or a small image.");
    const { organization, repository } = target.data;
    const user = c.get("user").id;
    const scope = { organizationId: organization, userId: user };
    await withSystemTx(pool, async tx => {
      await requireCloudRepositoryMember(tx, scope);
      await requireOrganizationRole(tx, organization, user, "admin");
    });
    const proof = await authorize(organization, user, repository);
    await withSystemTx(pool, async tx => {
      await requireCloudRepositoryMember(tx, scope, true);
      await requireOrganizationRole(tx, organization, user, "admin");
      await proof.assertCurrent(tx);
      if (body.data.icon === null) {
        await tx.query("DELETE FROM cloud_repository_icons WHERE org_id=$1 AND repository_id=$2", [organization, proof.repositoryId]);
        return;
      }
      await tx.query(
        `INSERT INTO cloud_repository_icons (org_id,repository_id,repository_name,icon,updated_by) VALUES ($1,$2,$3,$4::jsonb,$5)
         ON CONFLICT (org_id,repository_id) DO UPDATE SET repository_name=EXCLUDED.repository_name, icon=EXCLUDED.icon,
           updated_by=EXCLUDED.updated_by, updated_at=now()`,
        [organization, proof.repositoryId, repository, JSON.stringify(body.data.icon), user]);
    });
    return c.json({ repository, icon: body.data.icon });
  });
  return app;
}
