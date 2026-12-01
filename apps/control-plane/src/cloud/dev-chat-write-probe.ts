import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type pg from "pg";
import { z } from "zod";
import { audit } from "../audit.js";
import { withSystemTx, type Tx } from "../db.js";
import { PREVIEW_LEASE_HEADER, type PreviewDevelopmentIdentity } from "../development-environment.js";
import { CLOUD_V2_CREATOR_ACCESS_SQL } from "./workspace-access.js";

const scope = { organizationId: z.uuid(), workspaceId: z.uuid(), chatId: z.string().min(1).max(256).refine(id => !id.includes("\0")) };
const request = z.discriminatedUnion("action", [
  z.strictObject({ ...scope, action: z.literal("start") }),
  z.strictObject({ ...scope, action: z.literal("read"), observationId: z.uuid() }),
]);
type Scope = { organizationId: string; workspaceId: string; chatId: string };
const fixtureEmail = /^zd-test-[1-9][0-9]{0,29}@zeros\.build$/;
const fixtureWorkspace = `w.id=$1 AND w.org_id=$2 AND w.creator_user_id=$4
  AND w.execution_mode='active' AND w.private_owner_user_id IS NULL AND w.state='running'
  AND EXISTS (SELECT 1 FROM organizations o JOIN organization_members m ON m.org_id=o.id
    WHERE o.id=w.org_id AND o.created_by=$4 AND m.user_id=$4 AND m.role='owner'
      AND NOT o.is_personal AND o.deleted_at IS NULL AND o.name ~ $8)
  AND ${CLOUD_V2_CREATOR_ACCESS_SQL.text}`;

export class DevChatWriteProbe {
  private readonly previewKey: string;
  private readonly organizationPattern: string;

  constructor(private readonly pool: pg.Pool, identity: PreviewDevelopmentIdentity) {
    this.previewKey = `${identity.id}.${identity.lease}`;
    this.organizationPattern = `^ZD acceptance ${identity.lease} [0-9a-f]{8}$`;
  }

  private bindings(scope: Scope, actorId: string, sessionId: string, observationId: string) {
    return [scope.workspaceId, scope.organizationId, scope.chatId, actorId, this.previewKey,
      createHash("sha256").update(sessionId).digest(), observationId, this.organizationPattern];
  }

  async start(scope: Scope, actorId: string, sessionId: string): Promise<{ observationId: string; writes: number } | null> {
    const observationId = randomUUID();
    return withSystemTx(this.pool, async tx => {
      const { rows: [result] } = await tx.query<{ writes: number }>(`
      INSERT INTO dev_chat_write_observations AS p
        (workspace_id,org_id,chat_id,actor_id,preview_key,session_hash,observation_id,worker_boot_id,access_epoch,expires_at)
      SELECT w.id,w.org_id,$3,$4,$5,$6,$7,w.worker_boot_id,w.access_epoch,clock_timestamp()+interval '2 minutes'
      FROM cloud_v2_workspaces w WHERE ${fixtureWorkspace} AND w.worker_boot_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM cloud_v2_chats h WHERE h.workspace_id=w.id AND h.chat_id=$3 AND h.deleted_at IS NULL)
        -- Serialize the baseline with the workspace lock taken by accepted history frames.
      FOR UPDATE OF w
      ON CONFLICT (workspace_id) DO UPDATE SET
        (org_id,chat_id,actor_id,preview_key,session_hash,observation_id,worker_boot_id,access_epoch,expires_at,writes)=
        (excluded.org_id,excluded.chat_id,excluded.actor_id,excluded.preview_key,excluded.session_hash,excluded.observation_id,
         excluded.worker_boot_id,excluded.access_epoch,excluded.expires_at,0)
        WHERE p.expires_at<=clock_timestamp()
      RETURNING writes`, this.bindings(scope, actorId, sessionId, observationId));
      if (!result) return null;
      await audit(tx, scope.organizationId, actorId, "dev_acceptance.chat_writes_start", { workspaceId: scope.workspaceId, observationId });
      return { observationId, writes: result.writes };
    });
  }

  async read(scope: Scope, actorId: string, sessionId: string, observationId: string): Promise<{ writes: number } | null> {
    return withSystemTx(this.pool, async tx => {
      const { rows: [result] } = await tx.query<{ writes: number }>(`
      SELECT p.writes FROM dev_chat_write_observations p JOIN cloud_v2_workspaces w ON w.id=p.workspace_id
      WHERE ${fixtureWorkspace}
        AND p.org_id=w.org_id AND p.chat_id=$3 AND p.actor_id=$4 AND p.preview_key=$5 AND p.session_hash=$6 AND p.observation_id=$7
        AND p.worker_boot_id=w.worker_boot_id AND p.access_epoch=w.access_epoch AND p.expires_at>clock_timestamp()
        AND EXISTS (SELECT 1 FROM cloud_v2_chats h WHERE h.workspace_id=w.id AND h.chat_id=$3 AND h.deleted_at IS NULL)
      `, this.bindings(scope, actorId, sessionId, observationId));
      if (!result) return null;
      await audit(tx, scope.organizationId, actorId, "dev_acceptance.chat_writes_read", { workspaceId: scope.workspaceId, observationId });
      return result;
    });
  }

  /** Once per accepted frame containing the chat, committed with the history and sequence. */
  async record(tx: Tx, workspaceId: string, bootId: string, epoch: string, chatIds: readonly string[]): Promise<void> {
    await tx.query(`UPDATE dev_chat_write_observations SET writes=writes+1
      WHERE workspace_id=$1 AND worker_boot_id=$2 AND access_epoch=$3 AND preview_key=$4
        AND chat_id=ANY($5::text[]) AND expires_at>clock_timestamp()`, [workspaceId, bootId, epoch, this.previewKey, chatIds]);
  }
}

export function createDevChatWriteProbeRoutes(lease: string, probe: Pick<DevChatWriteProbe, "start" | "read">): Hono {
  const app = new Hono();
  app.post("/v1/cloud-v2/dev-acceptance/chat-writes", bodyLimit({ maxSize: 2048 }), async c => {
    c.header("Cache-Control", "no-store");
    const user = c.get("user");
    const sessionId = user?.authentication.sessionId;
    if (c.req.header(PREVIEW_LEASE_HEADER) !== lease || !sessionId || user.authentication.clientKind !== "desktop" ||
        user.identity.provider !== "workos" || !fixtureEmail.test(user.identity.verifiedEmail ?? "")) return c.notFound();
    const parsed = request.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: "invalid_chat_write_probe" } }, 400);
    const { organizationId, workspaceId, chatId } = parsed.data;
    const scope = { organizationId, workspaceId, chatId };
    const result = parsed.data.action === "start" ? await probe.start(scope, user.id, sessionId)
      : await probe.read(scope, user.id, sessionId, parsed.data.observationId);
    return result ? c.json(result) : c.notFound();
  });
  return app;
}
