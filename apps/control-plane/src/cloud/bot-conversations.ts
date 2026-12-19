import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { approvedScope, authorizeCloudBotOwner, type CloudBot } from "./bots.js";
import { requireBotModel } from "./bot-options.js";
import type { BotRouteDeps } from "./bot-routes.js";
import type { CloudProject } from "./projects.js";
import type { CloudV2RouteDeps } from "./routes.js";
import type { BotParent, CloudV2Store, CloudV2WorkerSession, CloudV2Workspace } from "./store.js";
import { createCloudWorkspaceOperations } from "./workspace-create.js";

const content = (limit: number) => z.string().min(1).max(limit)
  .refine(value => !!value.trim() && !/[\0\p{Cs}]/u.test(value));
export const BotMessageSchema = z.strictObject({ text: content(32_768) });
export const BotReplySchema = z.strictObject({
  chatId: z.uuid(), userMessageId: z.uuid(), deliveryId: z.uuid(), text: content(32_768),
  file: z.strictObject({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,114}\.md$/),
    markdown: content(65_536),
  }).optional(),
});
type Reply = z.infer<typeof BotReplySchema>;
type Selection = { bot: CloudBot; project: CloudProject };
type Initial = Parameters<CloudV2Store["createWorkspace"]>[0];
type Receipt = { id: string; ordinal: number; sent_at: Date };
type Turn = Receipt & { message: string; reply: string | null; file_name: string | null; replied_at: Date | null;
  state: string | null; machine: string | null };
const missing = () => new HttpError(404, "not_found", "Bot conversation not found");
const changed = () => new HttpError(409, "project_changed", "The selected project changed. Review its repositories.");
const unavailable = () => new HttpError(409, "bot_delivery_unavailable", "Bot message delivery is unavailable.");
const stale = () => new HttpError(409, "bot_turn_inactive", "This Bot turn is no longer active.");
const receipt = (row: Receipt) => ({ id: row.id, ordinal: row.ordinal, sentAt: row.sent_at.toISOString() });

function status(row: Turn) {
  if (row.reply !== null) return "answered";
  if (row.state === "failed" || row.state === "completed" || !row.state) return "failed";
  if (row.state === "interrupted" || row.state === "cancelled") return row.state;
  return row.machine === "running" ? "working" : "waking";
}

export class CloudBotConversations {
  constructor(private readonly pool: pg.Pool, private readonly store: CloudV2Store,
    private readonly routes: CloudV2RouteDeps, private readonly profiles: BotRouteDeps) {}

  private async select(org: string, user: string, id: string): Promise<Selection> {
    const bot = await this.profiles.store.get(org, user, id);
    const project = await this.profiles.getProject(org, user, bot.projectId);
    const targets = project.repositories.map(({ repository, repositoryId, defaultBranch, fetchSubmodules }) =>
      ({ repository, repositoryId, defaultBranch, fetchSubmodules }));
    if (!isDeepStrictEqual(targets, bot.repositories)) throw changed();
    await this.profiles.authorize(org, user, targets.map(({ repository, repositoryId }) => ({ repository, repositoryId })));
    return { bot, project };
  }

  async assignment(workspace: CloudV2Workspace) {
    const parent = workspace.botParent;
    if (!parent || !workspace.creatorUserId || !this.routes.promptOutbox) throw unavailable();
    const selection = await this.select(workspace.organizationId, workspace.creatorUserId, parent.id);
    const { bot } = selection;
    requireBotModel(await this.profiles.options(bot.organizationId, bot.ownerUserId), bot);
    if (bot.agent !== parent.agent || bot.fast !== parent.fast || bot.projectId !== workspace.projectId) throw stale();
    await withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      const match = await tx.query(`SELECT 1 FROM cloud_v2_bot_turns WHERE bot_id=$1 AND workspace_id=$2 AND chat_id=$3 AND ordinal=1`,
        [bot.id, workspace.id, parent.chatId]);
      if (!match.rowCount) throw stale();
    });
    return bot;
  }

  // Keep remote checks outside the lock. The same locked Bot serializes the first
  // workspace, subsequent sends and edits, including calls from another replica.
  private async authorize(tx: Tx, selection: Selection, write: boolean) {
    const { bot, project } = selection;
    await authorizeCloudBotOwner(tx, bot.organizationId, bot.ownerUserId, write);
    const current = (await tx.query<{ revision: number }>(
      `SELECT revision FROM cloud_v2_bots WHERE id=$1 AND org_id=$2 AND owner_user_id=$3 ${write ? "FOR UPDATE" : "FOR SHARE"}`,
      [bot.id, bot.organizationId, bot.ownerUserId])).rows[0];
    if (!current) throw missing();
    if (write && bot.revision !== current.revision)
      throw new HttpError(409, "bot_revision_conflict", "This Bot changed. Reload it before sending.");
    await approvedScope(tx, bot.organizationId, bot.ownerUserId, bot.projectId, project);
  }

  async send(org: string, user: AuthedUser, id: string, request: string, text: string) {
    if (!this.routes.promptOutbox) throw unavailable();
    const selection = await this.select(org, user.id, id);
    const { bot } = selection;
    const prior = async (tx: Tx) => {
      const row = (await tx.query<Receipt & { message: string }>(
        "SELECT id,ordinal,sent_at,message FROM cloud_v2_bot_turns WHERE bot_id=$1 AND request_id=$2", [id, request])).rows[0];
      if (row && row.message !== text)
        throw new HttpError(409, "idempotency_conflict", "This key was used for a different message.");
      return row && receipt(row);
    };
    const previous = await withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      const replay = await prior(tx);
      return { replay, bound: !!(await tx.query("SELECT 1 FROM cloud_v2_bot_turns WHERE bot_id=$1 LIMIT 1", [id])).rowCount };
    });
    if (previous.replay) return previous.replay;
    const agent = requireBotModel(await this.profiles.options(org, user.id), bot);
    const commit = (initial?: Initial) => withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, true);
      const replay = await prior(tx);
      if (replay) return replay;
      const latest = (await tx.query<{ ordinal: number; chat_id: string; workspace_id: string; state: string | null }>(
        `SELECT t.ordinal,t.chat_id,t.workspace_id,p.state FROM cloud_v2_bot_turns t
         LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=t.workspace_id AND p.user_message_id=t.id::text
         WHERE t.bot_id=$1 ORDER BY t.ordinal DESC LIMIT 1`, [id])).rows[0];
      if (latest && (!latest.state || !["completed", "interrupted", "failed", "cancelled"].includes(latest.state)))
        throw new HttpError(409, "bot_busy", "The Bot is already working.");
      const chatId = latest?.chat_id ?? randomUUID();
      const parent: BotParent = { id, chatId, agent, fast: bot.fast };
      let workspaceId = latest?.workspace_id;
      if (!workspaceId) {
        if (!initial || initial.projectId !== bot.projectId || initial.creatorUserId !== user.id || initial.organizationId !== org ||
            initial.executionRuntime || initial.repositories?.length !== bot.repositories.length ||
            initial.repositories.some((entry, i) => entry.repositoryId !== bot.repositories[i]?.repositoryId)) throw changed();
        workspaceId = (await this.store.createWorkspace({ ...initial, botParent: parent }, tx)).id;
      }
      const userMessageId = randomUUID();
      const message = JSON.stringify({ instructions: bot.instructions, message: text });
      await this.store.prompts.enqueue(workspaceId, user.id, {
        chatId, userMessageId, startedAt: Date.now(), agentId: agent, model: bot.model,
        ...(bot.effort ? { effort: bot.effort } : {}), permissionMode: "plan",
        prompt: [{ type: "text", text: message }],
      }, user, { tx, botParent: true, sessionName: bot.name });
      const saved = await tx.query<Receipt>(`INSERT INTO cloud_v2_bot_turns
        (bot_id,ordinal,request_id,id,workspace_id,chat_id,profile_revision,message)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,ordinal,sent_at`,
      [id, (latest?.ordinal ?? 0) + 1, request, userMessageId, workspaceId, chatId, bot.revision, text]);
      return receipt(saved.rows[0]!);
    });
    if (previous.bound) return commit();
    // Resolve the real project and base first. Only the transaction above may
    // insert a workspace, so a lost response cannot strand an extra machine.
    const result = await createCloudWorkspaceOperations(this.routes).create(user.id,
      { organizationId: org, projectId: bot.projectId, name: "Bot" }, { parent: commit });
    return result.response;
  }

  async history(org: string, user: string, id: string, after: number) {
    const selection = await this.select(org, user, id);
    return withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      const { rows } = await tx.query<Turn>(`SELECT t.id,t.ordinal,t.sent_at,t.message,t.reply,t.file_name,t.replied_at,p.state,w.state AS machine
        FROM cloud_v2_bot_turns t LEFT JOIN cloud_v2_workspaces w ON w.id=t.workspace_id
        LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=t.workspace_id AND p.user_message_id=t.id::text
        WHERE t.bot_id=$1 AND t.ordinal>$2 ORDER BY t.ordinal LIMIT 51`, [id, after]);
      const page = rows.slice(0, 50);
      const messages = page.flatMap(row => [
        { id: row.id, role: "user", text: row.message, createdAt: row.sent_at.toISOString(), status: status(row) },
        ...(row.reply === null ? [] : [{ id: row.id + ":reply", role: "bot", text: row.reply, createdAt: row.replied_at!.toISOString(),
          ...(row.file_name ? { file: { id: row.id, name: row.file_name } } : {}) }]),
      ]);
      return { messages, nextAfter: rows.length > page.length ? page.at(-1)!.ordinal : null };
    });
  }

  async file(org: string, user: string, id: string, turn: string) {
    const selection = await this.select(org, user, id);
    return withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      const row = (await tx.query<{ name: string; markdown: string }>(`SELECT file_name AS name, file_markdown AS markdown
        FROM cloud_v2_bot_turns WHERE bot_id=$1 AND id=$2 AND file_name IS NOT NULL`, [id, turn])).rows[0];
      if (!row) throw missing();
      return row;
    });
  }

  async reply(identity: CloudV2WorkerSession, token: string, bootId: string, input: Reply) {
    const parent = identity.botParent;
    if (!parent || !identity.creatorUserId || parent.chatId !== input.chatId || !this.routes.promptOutbox) throw stale();
    const selection = await this.select(identity.organizationId, identity.creatorUserId, parent.id);
    await withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      const workspace = await this.store.workerSessionIn(tx, token, bootId);
      if (!workspace || workspace.id !== identity.id || workspace.accessEpoch !== identity.accessEpoch) throw stale();
      const result = await tx.query<{ delivery_id: string | null; reply: string | null; file_name: string | null; file_markdown: string | null; state: string }>(
        `SELECT t.delivery_id,t.reply,t.file_name,t.file_markdown,p.state
         FROM cloud_v2_bot_turns t JOIN cloud_v2_workspaces w ON w.id=t.workspace_id
         JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.user_message_id=t.id::text AND p.chat_id=t.chat_id::text
         JOIN cloud_v2_prompt_chats c ON c.workspace_id=p.workspace_id AND c.chat_id=p.chat_id AND c.epoch=p.epoch
         WHERE t.bot_id=$1 AND t.id=$2 AND t.chat_id=$3 AND t.workspace_id=$4 AND p.delivery_id=$5
         AND w.worker_boot_id=$6 AND p.worker_boot_id=w.worker_boot_id AND w.access_epoch=$7 AND p.access_epoch=w.access_epoch
         AND w.state='running' AND w.archived_at IS NULL AND NOT p.cancel_requested
         AND w.creator_user_id=$8 AND w.bot_parent->>'id'=$1::text
         FOR UPDATE OF w,p,t`, [parent.id, input.userMessageId, input.chatId, workspace.id, input.deliveryId,
        bootId, workspace.accessEpoch, identity.creatorUserId]);
      const row = result.rows[0];
      const name = input.file?.name ?? null, markdown = input.file?.markdown ?? null;
      if (!row) throw stale();
      if (row.reply !== null) {
        if (row.delivery_id === input.deliveryId && row.reply === input.text && row.file_name === name && row.file_markdown === markdown) return;
        throw stale();
      }
      if (row.state !== "dispatching" && row.state !== "accepted") throw stale();
      await tx.query(`UPDATE cloud_v2_bot_turns SET delivery_id=$2,reply=$3,file_name=$4,file_markdown=$5,replied_at=clock_timestamp()
        WHERE id=$1`, [input.userMessageId, input.deliveryId, input.text, name, markdown]);
    });
  }
}
