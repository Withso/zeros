import { createHash } from "node:crypto";
import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { withSystemTx } from "../db.js";
import { rateLimit } from "../ratelimit.js";
import { authorizeCloudBotOwner, botActivitySql, botStopPendingSql } from "./bots.js";
import { waitingForProviderSwitch } from "./bot-parent-state.js";
import { checkUser } from "./bot-queue.js";
import { CloudV2PromptSignals } from "./prompt-signals.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, parsePromptReceiptNotice } from "./prompt-receipts.js";
import type { CloudBotConversations } from "./bot-conversations.js";

const changeChannel = "zeros_cloud_v2_bot_activity";
const uuid = z.uuid().toLowerCase();
const cursor = z.string().regex(/^[0-9a-f]{64}$/);
const waitMs = 12_000;

export class CloudBotEvents {
  readonly channels = [changeChannel, CLOUD_V2_PROMPT_RECEIPTS_CHANNEL];
  private readonly signals = new CloudV2PromptSignals();
  constructor(private readonly pool: pg.Pool) {}

  get hasWaiters() { return this.signals.hasWaiters; }
  wakeAll() { this.signals.wakeAll(); }
  notify(channel: string, payload?: string) {
    if (!this.hasWaiters) return;
    if (channel === changeChannel && payload && uuid.safeParse(payload).success) this.signals.wake(payload);
    if (channel === CLOUD_V2_PROMPT_RECEIPTS_CHANNEL) {
      const notice = parsePromptReceiptNotice(payload, () => true);
      if (notice) this.signals.wake("workspace:" + notice.workspaceId);
    }
  }

  // Recheck access after waiting. Notifications alone cannot authorize a read.
  private async snapshot(org: string, user: AuthedUser, id: string) {
    return withSystemTx(this.pool, async tx => {
      await checkUser(tx, user);
      const proRequired = await authorizeCloudBotOwner(tx, org, user.id, false, "history");
      // A failed request and a lost machine both read as failed. Include the
      // recovery inputs so an open conversation can switch actions immediately.
      const row = (await tx.query<{ workspace: string | null; machine: string | null; switching: boolean | null }>(`SELECT b.revision,b.lifecycle,${botActivitySql},
          coalesce(b.parent_workspace_id,t.workspace_id) AS workspace,t.id,t.replied_at,p.state,p.cancel_requested,
          EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=w.id
            AND p.chat_id=w.bot_parent->>'chatId' AND ${botStopPendingSql}) AS stop_pending,
          w.state AS machine,w.bot_parent ? 'nextAgent' AS switching,w.error_code,w.running_at IS NOT NULL AS ran,w.stopped_at IS NOT NULL AS stopped,
          w.boat_sandbox_id IS NOT NULL AS provisioned,w.checkpoint_object IS NOT NULL AS backed_up,
          (SELECT jsonb_agg(jsonb_build_array(q.id,q.revision,q.editing) ORDER BY q.position)
           FROM cloud_v2_bot_queue q WHERE q.bot_id=b.id AND q.message IS NOT NULL) AS queue
        FROM cloud_v2_bots b
        LEFT JOIN LATERAL (SELECT id,workspace_id,replied_at FROM cloud_v2_bot_turns
          WHERE bot_id=b.id ORDER BY ordinal DESC LIMIT 1) t ON true
        LEFT JOIN cloud_v2_workspaces w ON w.id=coalesce(b.parent_workspace_id,t.workspace_id)
          AND w.bot_parent->>'id'=b.id::text AND w.creator_user_id=b.owner_user_id AND w.org_id=b.org_id
        LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=t.workspace_id AND p.user_message_id=t.id::text
        WHERE b.id=$1 AND b.org_id=$2 AND b.owner_user_id=$3`, [id, org, user.id])).rows[0];
      if (!row) throw new HttpError(404, "not_found", "Bot not found");
      const cursor = createHash("sha256").update(JSON.stringify([row, proRequired])).digest("hex");
      const switching = row.machine && waitingForProviderSwitch({ state: row.machine, switching: !!row.switching });
      return { workspace: row.workspace, event: { cursor, ...(switching ? { switching: true } : {}) } };
    });
  }

  async wait(org: string, user: AuthedUser, id: string, after: string | undefined, signal: AbortSignal) {
    const initial = await this.snapshot(org, user, id);
    if (!after || initial.event.cursor !== after) return initial.event;
    const bot = this.signals.wait(id, waitMs, signal);
    let workspace;
    try {
      workspace = initial.workspace ? this.signals.wait("workspace:" + initial.workspace, waitMs, signal) : undefined;
      const current = await this.snapshot(org, user, id);
      if (current.event.cursor !== after) return current.event;
      await Promise.race(workspace ? [bot.wait, workspace.wait] : [bot.wait]);
      return (await this.snapshot(org, user, id)).event;
    } finally {
      bot.dispose();
      workspace?.dispose();
    }
  }
}

export function createBotEventRoutes(events: CloudBotEvents, conversations: CloudBotConversations) {
  const app = new Hono();
  const root = "/v1/cloud-v2/organizations/:org/bots/:id";
  const read = rateLimit("bot-events", 120, 60_000);
  function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid Bot request");
    return parsed.data;
  }
  app.get(`${root}/events`, read, async c => {
    c.header("Cache-Control", "no-store");
    return c.json(await events.wait(parse(uuid, c.req.param("org")), c.get("user"), parse(uuid, c.req.param("id")),
      parse(cursor.optional(), c.req.query("cursor")), c.req.raw.signal));
  });
  app.get(`${root}/results/:result`, read, async c => {
    c.header("Cache-Control", "no-store");
    return c.json(await conversations.result(parse(uuid, c.req.param("org")), c.get("user").id,
      parse(uuid, c.req.param("id")), parse(uuid, c.req.param("result"))));
  });
  return app;
}
