import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { isGithubAccessRevoked } from "../github-availability.js";
import { HttpError } from "../authz.js";
import { turnGroups } from "./bot-turn-groups.js";
import { withSystemTx, type Tx } from "../db.js";
import { append, checkQueueSize, checkUser, conflict, pending, queuedOwner, receipt, replay, requestHash, retire, type Pending, type BotEdit, type Receipt } from "./bot-queue.js";
import { binding, busy, inactive, missingParent, parentMachine, parentState, revisionConflict, type Binding, type Parent, type BotState } from "./bot-parent-state.js";
import { botActivitySql, botStartFailedSql, botStopPendingSql, botStoppedSql, botWakeFailedSql, approvedScope, authorizeCloudBotOwner, saveBotModel, botChoice, BotChoiceSchema, type BotChoice, type CloudBot } from "./bots.js";
import { earlierAgent, handoffChanged, pin, previousTurns } from "./bot-handoff.js";
import type { CloudV2PromptPullReply } from "./prompt-contract.js";
import { requireBotModel } from "./bot-options.js";
import { BotResultsSchema, resolveResult, resultProjects, resultSummary, savedResult, verifyResults, type DeliveredResult } from "./bot-results.js";
import { mapBounded } from "./source-authority.js";
import type { BotSource, SourceRead } from "./bot-source.js";
import type { BotRouteDeps } from "./bot-routes.js";
import type { CloudProject } from "./projects.js";
import type { CloudV2RouteDeps } from "./routes.js";
import type { BotParent, CloudV2Store, CloudV2WorkerSession, CloudV2Workspace } from "./store.js";
import { createCloudWorkspaceOperations } from "./workspace-create.js";

const content = (limit: number) => z.string().min(1).max(limit)
  .refine(value => !!value.trim() && !/[\0\p{Cs}]/u.test(value));
export const BotMessageSchema = z.strictObject({ text: content(32_768), choice: BotChoiceSchema.optional() });
export const BotReplySchema = z.strictObject({
  results: BotResultsSchema.optional(),
  chatId: z.uuid(), userMessageId: z.uuid(), deliveryId: z.uuid(), text: content(32_768),
  file: z.strictObject({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,114}\.md$/),
    markdown: content(65_536),
  }).optional(),
});
type Reply = z.infer<typeof BotReplySchema>;
type ContextSource = Omit<SourceRead, "revision">;
type Selection = { bot: CloudBot; project?: CloudProject };
type Initial = Parameters<CloudV2Store["createWorkspace"]>[0];
export type BotCompletion = { org: string; user: string; id: string; workspace: string; boot: string; messageId: string };
type Turn = Receipt & { first_id: string; results: DeliveredResult[] | null; message: string; reply: string | null; file_name: string | null; replied_at: Date | null;
  bot_failure_reason: string | null; state: string | null; machine: string | null; choice: BotChoice | null; wake_failed: boolean; start_failed: boolean; stop_pending: boolean };
const missing = () => new HttpError(404, "not_found", "Bot conversation not found");
const changed = () => new HttpError(409, "project_changed", "The selected project changed. Review its repositories.");
const unavailable = () => new HttpError(409, "bot_delivery_unavailable", "Bot message delivery is unavailable.");
const stale = () => new HttpError(409, "bot_turn_inactive", "This Bot turn is no longer active.");


function status(row: Turn) {
  if (row.reply !== null) return "answered";
  if (row.wake_failed || row.start_failed) return "failed";
  if (row.stop_pending) return "working";
  if (row.state === "failed" || row.state === "completed" || !row.state) return "failed";
  if (row.state === "interrupted" || row.state === "cancelled") return row.state;
  if (!row.machine || ["failed", "deleting", "deleted"].includes(row.machine)) return "failed";
  return row.machine === "running" ? "working" : "waking";
}

// Select the latest turn before filtering. A failure from an earlier chat
// must never become eligible when the current chat has no messages.
async function retryableAnswer(tx: Tx, bot: CloudBot, state: BotState, parent?: Parent) {
  if (state.lifecycle !== "active" || !parent || parent.archived || parent.recovery ||
      !["running", "stopped", "stopping"].includes(parent.state)) return;
  const row = (await tx.query<{ id: string; ordinal: number; message: string; choice: BotChoice | null }>(`
    SELECT t.id,t.ordinal,t.message,t.choice FROM (${turnGroups("latest")}) g
    JOIN cloud_v2_bot_turns t ON t.bot_id=$1 AND t.id=g.id
    JOIN cloud_v2_prompt_outbox p ON p.workspace_id=t.workspace_id AND p.chat_id=t.chat_id::text AND p.user_message_id=t.id::text
    WHERE t.workspace_id=$2 AND t.chat_id=$3 AND t.reply IS NULL AND NOT (${botStoppedSql})
      AND p.state IN ('failed','interrupted','completed') AND NOT p.start_failed`,
  [bot.id, parent.workspace, parent.chat])).rows[0];
  return row && (!row.choice || isDeepStrictEqual(row.choice, botChoice(bot))) ? row : undefined;
}

export class CloudBotConversations {
  constructor(private readonly pool: pg.Pool, private readonly store: CloudV2Store,
    private readonly routes: CloudV2RouteDeps, private readonly profiles: BotRouteDeps) {}

  async select(org: string, user: string, id: string): Promise<Selection> {
    const bot = await this.profiles.store.get(org, user, id);
    if (bot.projectId === null) {
      if (bot.repositories.length) throw changed();
      return { bot };
    }
    const project = await this.profiles.getProject(org, user, bot.projectId);
    const targets = project.repositories.map(({ repository, repositoryId, defaultBranch, fetchSubmodules }) =>
      ({ repository, repositoryId, defaultBranch, fetchSubmodules }));
    if (!isDeepStrictEqual(targets, bot.repositories)) throw changed();
    await this.profiles.authorize(org, user, targets.map(({ repository, repositoryId }) => ({ repository, repositoryId })));
    return { bot, project };
  }

  async editProfile(org: string, user: AuthedUser, id: string, patch: Parameters<BotRouteDeps["store"]["update"]>[3]) {
    const selection = await this.select(org, user.id, id);
    return this.profiles.store.update(org, user.id, id, patch, async tx => {
      await checkUser(tx, user);
      if (selection.project) await approvedScope(tx, org, user.id, selection.project.id, selection.project);
    });
  }

  private checkAgent(bot: CloudBot, choice: BotChoice) {
    if (choice.agent !== bot.agent && !this.profiles.agentChange)
      throw new HttpError(422, "bot_model_unavailable", "Choose a model for the current agent.");
  }

  private async checkChoice(bot: CloudBot, choice: BotChoice) {
    this.checkAgent(bot, choice);
    requireBotModel(await this.profiles.options(bot.organizationId, bot.ownerUserId, choice), choice);
    if (bot.projectId === null) {
      // Check before retiring a waiting message. Assignment checks again before a worker can receive it.
      const sources = await withSystemTx(this.pool, async tx => {
        const state = await this.authorize(tx, { bot }, false);
        const target = await binding(tx, bot.id, state);
        return target ? this.contextSources(tx, bot, this.profiles.agentChange ? undefined : target.workspace) : [];
      });
      await this.checkContext(bot, sources);
    }
  }

  private async applyChoice(tx: Tx, bot: CloudBot, user: AuthedUser, parent: Parent | undefined,
    choice: BotChoice, source?: { head: string } | { retry: string }) {
    if (isDeepStrictEqual(choice, botChoice(bot))) return { bot, parent };
    const reboot = bot.fast !== choice.fast || bot.agent !== choice.agent;
    if (parent?.state === "creating" && reboot)
      throw new HttpError(409, "bot_waking", "Wait until the Bot is awake.");
    if (parent && (await tx.query(`SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1
        AND state IN ('queued','inboxed','dispatching','accepted') AND user_message_id IS DISTINCT FROM $2
        AND (NOT cancel_requested OR cancel_cause IS DISTINCT FROM 'user') LIMIT 1`,
      [parent.workspace, source && "retry" in source ? source.retry : null])).rowCount)
      throw new HttpError(409, "bot_busy", "Wait until the previous request has stopped.");
    await tx.query("SELECT set_config('app.bot_queue_head',$1,true),set_config('app.bot_retry_turn',$2,true)",
      [source && "head" in source ? source.head : "", source && "retry" in source ? source.retry : ""]);
    const updated = await saveBotModel(tx, bot, choice);
    if (parent && reboot) {
      // Stop before insertion. The new delivery is then durable wake-after-stop work.
      if (parent.state === "running" || parent.state === "starting") await this.store.manage(parent.workspace, "stop", tx => checkUser(tx, user), undefined, tx);
      // The private chat owns a native session. The workspace and the visible thread survive a switch.
      const switching = bot.agent !== choice.agent;
      const chat = switching ? randomUUID() : parent.chat;
      await tx.query(`UPDATE cloud_v2_workspaces SET bot_parent=bot_parent || $2::jsonb WHERE id=$1`,
        [parent.workspace, { agent: choice.agent, fast: choice.fast, chatId: chat }]);
      if (switching) {
        await tx.query("UPDATE cloud_v2_bots SET parent_workspace_id=$2,parent_chat_id=$3 WHERE id=$1", [bot.id, parent.workspace, chat]);
        return { bot: updated, parent: { ...parent, chat }, from: bot.agent };
      }
    }
    return { bot: updated, parent };
  }

  private async dispatchQueued(tx: Tx, bot: CloudBot, user: AuthedUser, parent: Parent, item: Pending, automatic: boolean,
    replacement?: BotChoice) {
    if (replacement) {
      if (item.blockedReason !== "model_unavailable") throw conflict();
      await tx.query("UPDATE cloud_v2_bot_queue SET choice=$2 WHERE id=$1 AND bot_id=$3", [item.id, replacement, bot.id]);
    }
    const selected = await this.applyChoice(tx, bot, user, parent, replacement ?? item.choice ?? botChoice(bot), { head: item.id });
    await retire(tx, bot.id, item);
    await this.dispatch(tx, selected.bot, user, selected.parent!, item, automatic, selected.from);
  }

  async assignment(workspace: CloudV2Workspace, prompts?: CloudV2PromptPullReply["prompts"]) {
    const parent = workspace.botParent;
    if (!parent || !workspace.creatorUserId || !this.routes.promptOutbox) throw unavailable();
    // The previous boot can still poll for configuration while its replacement is bound.
    if (this.profiles.agentChange && workspace.state === "stopping") throw stale();
    const selection = await this.select(workspace.organizationId, workspace.creatorUserId, parent.id);
    const { bot } = selection;
    requireBotModel(await this.profiles.options(bot.organizationId, bot.ownerUserId, bot), bot);
    if (bot.agent !== parent.agent || bot.fast !== parent.fast || bot.projectId !== (workspace.projectId ?? null) ||
        (bot.projectId === null) !== !!parent.projectless) throw stale();
    const sources = await withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, false);
      const target = await binding(tx, bot.id, state);
      if (state.lifecycle === "archived" || target?.workspace !== workspace.id || target.chat !== parent.chatId) throw stale();
      return this.contextSources(tx, bot, this.profiles.agentChange ? undefined : workspace.id);
    });
    await this.checkContext(bot, sources);
    if (prompts && this.profiles.agentChange) await withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, false);
      const target = await binding(tx, bot.id, state);
      if (target?.workspace !== workspace.id || target.chat !== parent.chatId || state.lifecycle === "archived") throw stale();
      for (const { payload } of prompts) {
        if (payload.chatId !== parent.chatId || payload.agentId !== bot.agent) throw stale();
        const turn = (await tx.query<{ handoff: string | null; ordinal: number; message: string }>(
          "SELECT handoff,ordinal,message FROM cloud_v2_bot_turns WHERE bot_id=$1 AND id=$2 AND workspace_id=$3 AND chat_id=$4",
          [bot.id, payload.userMessageId, workspace.id, parent.chatId])).rows[0];
        if (!turn) throw stale();
        if (!turn.handoff) continue;
        const block = payload.prompt[0];
        if (block?.type !== "text") throw stale();
        const from = turn.handoff.split(":")[0]!;
        const prefix = await previousTurns(tx, bot.id, turn.ordinal, from, turn);
        if (pin(from, prefix, turn.message) !== turn.handoff) throw handoffChanged();
        const request = JSON.parse(block.text);
        block.text = JSON.stringify({ instructions: request.instructions, message: prefix + turn.message });
      }
    });
    return bot;
  }

  // Keep remote checks outside the lock. The same locked Bot serializes the first
  // workspace, subsequent sends and edits, including calls from another replica.
  private async authorize(tx: Tx, selection: Selection, write: boolean, access: "active" | "history" | "stop" = "active") {
    const { bot, project } = selection;
    const proRequired = await authorizeCloudBotOwner(tx, bot.organizationId, bot.ownerUserId, write, access, this.profiles.previewBotHomes);
    const current = (await tx.query<BotState & BotChoice & { personal: boolean }>(
      `SELECT (SELECT is_personal FROM organizations WHERE id=$2) AS personal,revision,agent,model,effort,fast,lifecycle,restore_paused,parent_workspace_id,parent_chat_id,advance_after FROM cloud_v2_bots WHERE id=$1 AND org_id=$2 AND owner_user_id=$3 ${write ? "FOR UPDATE" : "FOR SHARE"}`,
      [bot.id, bot.organizationId, bot.ownerUserId])).rows[0];
    if (!current) throw missing();
    if (project) await approvedScope(tx, bot.organizationId, bot.ownerUserId, project.id, project);
    return { ...current, proRequired };
  }

  private async provision(tx: Tx, bot: CloudBot, initial: Initial): Promise<Binding> {
    if ((initial.projectId ?? null) !== bot.projectId || initial.creatorUserId !== bot.ownerUserId || initial.organizationId !== bot.organizationId ||
        initial.executionRuntime || initial.repositories?.length !== bot.repositories.length || bot.agent === "codex" ||
        initial.repositories.some((entry, i) => entry.repositoryId !== bot.repositories[i]?.repositoryId)) throw changed();
    const parent: BotParent = { id: bot.id, chatId: randomUUID(), agent: bot.agent, fast: bot.fast };
    const created = await this.store.createWorkspace({ ...initial, botParent: parent }, tx);
    await tx.query("UPDATE cloud_v2_bots SET parent_workspace_id=$2,parent_chat_id=$3 WHERE id=$1", [bot.id, created.id, parent.chatId]);
    return { workspace: created.id, chat: parent.chatId };
  }

  private async enqueueTurn(tx: Tx, bot: CloudBot, user: AuthedUser, parent: Binding, item: { id: string; text: string }, automatic = false) {
    if (!this.routes.promptOutbox || bot.agent === "codex") throw unavailable();
    await this.store.prompts.enqueue(parent.workspace, user.id, {
      chatId: parent.chat, userMessageId: item.id, startedAt: Date.now(), agentId: bot.agent, model: bot.model,
      ...(bot.effort ? { effort: bot.effort } : {}), permissionMode: "plan",
      prompt: [{ type: "text", text: JSON.stringify({ instructions: bot.instructions, message: item.text }) }],
    }, user, { tx, botParent: true, botContinuation: automatic, sessionName: bot.name });
  }

  private async dispatch(tx: Tx, bot: CloudBot, user: AuthedUser, parent: Binding, item: { id: string; request_id: string; text: string; hash?: string; retryOrdinal?: number }, automatic = false, from?: string) {
    if (this.profiles.agentChange) from ??= await earlierAgent(tx, bot.id, parent.chat, 2_147_483_647);
    const prefix = from && await previousTurns(tx, bot.id, item.retryOrdinal ?? 2_147_483_647, from);
    await this.enqueueTurn(tx, bot, user, parent, item, automatic);
    const result = await tx.query<Receipt>(`INSERT INTO cloud_v2_bot_turns
      (bot_id,ordinal,request_id,id,workspace_id,chat_id,profile_revision,message,choice,request_hash,handoff)
      VALUES($1,coalesce((SELECT max(ordinal) FROM cloud_v2_bot_turns WHERE bot_id=$1),0)+1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      RETURNING id,ordinal,sent_at`, [bot.id, item.request_id, item.id, parent.workspace, parent.chat, bot.revision, item.text, botChoice(bot), item.hash ?? null,
        from && prefix ? pin(from, prefix, item.text) : null]);
    // Lifecycle commands carry the profile revision. Fence a Stop that was
    // issued on a different client while the preceding turn was still active.
    await tx.query(`UPDATE cloud_v2_bots SET revision=revision+1,updated_at=clock_timestamp(),advance_after=CASE WHEN EXISTS
      (SELECT 1 FROM cloud_v2_bot_queue WHERE bot_id=$1 AND message IS NOT NULL) THEN $2::uuid END
      WHERE id=$1`, [bot.id, item.id]);
    return { receipt: receipt(result.rows[0]!) };
  }

  async send(org: string, user: AuthedUser, id: string, request: string, text: string, choice?: BotChoice) {
    if (!this.routes.promptOutbox) throw unavailable();
    const selection = await this.select(org, user.id, id);
    const { bot } = selection;
    const previous = await withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, false);
      await checkUser(tx, user);
      return { replay: await replay(tx, id, request, text, choice), bound: await binding(tx, id, state) };
    });
    if (previous.replay) return previous.replay;
    if (bot.lifecycle !== "active") throw inactive();
    await this.checkChoice(bot, choice ?? botChoice(bot));
    const commit = (initial?: Initial) => withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, true);
      await checkUser(tx, user);
      const prior = await replay(tx, id, request, text, choice);
      if (prior) return prior;
      if (state.lifecycle !== "active") throw inactive();
      const current = { ...bot, ...state };
      const { parent, turn } = await parentState(tx, current, state);
      if (parent && (parent.archived || ["deleted", "deleting", "failed"].includes(parent.state))) throw missingParent();
      const queue = await pending(tx, id);
      if (queue.length || busy(turn)) {
        const result = await append(tx, current, user, request, text, choice);
        checkQueueSize([...queue, result.queued]);
        if (!queue.length && turn && busy(turn)) await tx.query("UPDATE cloud_v2_bots SET advance_after=$2 WHERE id=$1", [id, turn.id]);
        return result;
      }
      if (state.revision !== bot.revision) throw revisionConflict();
      if (!parent && !initial) throw stale();
      const selected = await this.applyChoice(tx, bot, user, parent, choice ?? botChoice(bot));
      const target = selected.parent ?? await this.provision(tx, selected.bot, initial!);
      return this.dispatch(tx, selected.bot, user, target, { id: randomUUID(), request_id: request, text, hash: requestHash(text, choice) }, false, selected.from);
    });
    if (previous.bound) return commit();
    const result = await createCloudWorkspaceOperations(this.routes).create(user.id,
      { organizationId: org, ...(bot.projectId ? { projectId: bot.projectId } : {}), name: "Bot" }, { parent: commit });
    return result.response;
  }

  async retryAnswer(org: string, user: AuthedUser, id: string, messageId: string) {
    const selection = await this.select(org, user.id, id);
    const { bot } = selection;
    // A slash cannot occur in a client send key. All windows retrying this
    // attempt share one durable receipt, even after a later turn has started.
    const key = "retry/" + messageId;
    const check = async (tx: Tx, write: boolean) => {
      const state = await this.authorize(tx, selection, write);
      await checkUser(tx, user);
      const prior = (await tx.query<Receipt>(
        "SELECT id,ordinal,sent_at FROM cloud_v2_bot_turns WHERE bot_id=$1 AND request_id=$2", [id, key])).rows[0];
      if (prior) return { receipt: receipt(prior) } as const;
      const parent = await parentMachine(tx, bot, state, write ? "lock" : "read");
      const turn = await retryableAnswer(tx, bot, state, parent);
      if (!parent || turn?.id !== messageId || state.revision !== bot.revision)
        throw new HttpError(409, "bot_retry_stale", "This message can no longer be retried. Refresh the conversation.");
      return { parent, turn } as const;
    };
    const first = await withSystemTx(this.pool, tx => check(tx, false));
    if (first.receipt) return first;
    await this.checkChoice(bot, botChoice(bot));
    return withSystemTx(this.pool, async tx => {
      const current = await check(tx, true);
      if (current.receipt) return current;
      // A worker remembers a begun message by ID. Give this attempt a new
      // identity and arm the existing queue only for its own completed answer.
      return this.dispatch(tx, bot, user, current.parent, { id: randomUUID(), request_id: key, text: current.turn.message, retryOrdinal: current.turn.ordinal });
    });
  }

  async queue(org: string, user: AuthedUser, id: string, itemId: string, action: "edit" | "remove" | "send", edit: BotEdit) {
    const selection = await this.select(org, user.id, id);
    const { bot } = selection;
    const head = action === "send" ? await withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      // A forbidden replacement says nothing about the saved model. Never put the queue on hold for it.
      if (edit.choice) this.checkAgent(bot, edit.choice);
      return (await pending(tx, id))[0];
    }) : undefined;
    let unavailable: HttpError | undefined;
    if (head && head.id === itemId) {
      try { await this.checkChoice(bot, edit.choice ?? head.choice ?? botChoice(bot)); }
      catch (error) {
        if (!(error instanceof HttpError) || error.code !== "bot_model_unavailable") throw error;
        unavailable = error;
      }
    }
    const failure = await withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, true);
      await checkUser(tx, user);
      if (state.lifecycle === "archived") throw inactive();
      const queue = await pending(tx, id), item = queue.find(row => row.id === itemId);
      if (!item) {
        if (action === "send" && (await tx.query(`SELECT 1 FROM cloud_v2_bot_queue q JOIN cloud_v2_bot_turns t
          ON t.bot_id=q.bot_id AND t.id=q.id WHERE q.bot_id=$1 AND q.id=$2 AND q.revision=$3`,
        [id, itemId, edit.expectedRevision])).rowCount) return;
        throw conflict();
      }
      if (item.revision !== edit.expectedRevision) throw conflict();
      const { parent, turn } = await parentState(tx, bot, state);
      if (action === "send") {
        if (state.lifecycle !== "active") throw inactive();
        if (!parent || parent.archived || ["deleted", "deleting", "failed"].includes(parent.state)) throw missingParent();
        if (state.revision !== bot.revision) throw revisionConflict();
        if (busy(turn) || item !== queue[0] || queue.some(row => row.editing)) throw conflict();
        if (head?.id !== item.id || !isDeepStrictEqual(head.choice, item.choice) ||
            (edit.choice && item.blockedReason !== "model_unavailable")) throw conflict();
        if (unavailable) {
          await this.holdModel(tx, id, item.id);
          return unavailable;
        }
        await this.dispatchQueued(tx, bot, user, parent, item, false, edit.choice);
        return;
      }
      // Completion can commit before the advancement callback takes the Bot lock.
      // In that window a save, cancel or removal must still hold the queue.
      if (!busy(turn) || (action === "remove" && queue.length === 1))
        await tx.query("UPDATE cloud_v2_bots SET advance_after=NULL WHERE id=$1", [id]);
      if (action === "remove") return retire(tx, id, item);
      if (edit.text !== undefined) {
        item.text = edit.text;
        checkQueueSize(queue);
      }
      await tx.query(`UPDATE cloud_v2_bot_queue SET message=coalesce($3,message),editing=coalesce($4,editing),
        revision=revision+1 WHERE bot_id=$1 AND id=$2`, [id, itemId, edit.text, edit.editing]);
    });
    if (failure) throw failure;
  }

  private async holdModel(tx: Tx, id: string, itemId: string) {
    await tx.query("UPDATE cloud_v2_bot_queue SET blocked_reason='model_unavailable' WHERE bot_id=$1 AND id=$2 AND message IS NOT NULL", [id, itemId]);
    await tx.query("UPDATE cloud_v2_bots SET advance_after=NULL WHERE id=$1", [id]);
  }

  async advance(completion: BotCompletion) {
    const { org, user, id, messageId } = completion;
    try {
      const armed = await withSystemTx(this.pool, async tx => {
        await authorizeCloudBotOwner(tx, org, user, false, "active", this.profiles.previewBotHomes);
        if ((await tx.query("SELECT 1 FROM cloud_v2_bots WHERE id=$1 AND lifecycle='active' AND advance_after=$2", [id, messageId])).rowCount)
          return (await pending(tx, id))[0];
      });
      if (!armed) return;
      const selection = await this.select(org, user, id);
      const { bot } = selection;
      let missingModel = false;
      try { await this.checkChoice(bot, armed.choice ?? botChoice(bot)); }
      catch (error) {
        if (!(error instanceof HttpError) || error.code !== "bot_model_unavailable") throw error;
        missingModel = true;
      }
      await withSystemTx(this.pool, async tx => {
        const state = await this.authorize(tx, selection, true);
        if (state.lifecycle !== "active" || state.advance_after !== messageId) return;
        if (state.revision !== bot.revision) throw revisionConflict();
        const { parent, turn } = await parentState(tx, bot, state);
        const queue = await pending(tx, id), first = queue[0];
        if (!parent || parent.workspace !== completion.workspace || parent.state !== "running" || parent.archived ||
            parent.boot !== completion.boot || turn?.boot !== parent.boot || turn.id !== messageId || turn.state !== "completed" ||
            !turn.answered || turn.cancelled || !first || queue.some(row => row.editing)) {
          await tx.query("UPDATE cloud_v2_bots SET advance_after=NULL WHERE id=$1", [id]);
          return;
        }
        const actor = await queuedOwner(tx, bot, first, this.profiles.previewBotHomes);
        if (first.id !== armed.id || !isDeepStrictEqual(first.choice, armed.choice)) throw conflict();
        if (missingModel) return this.holdModel(tx, id, first.id);
        await this.dispatchQueued(tx, bot, actor, parent, first, true);
      });
    } catch (error) {
      // A revoked login, changed grant or failed preflight leaves the queue
      // for an explicit Send. Never use another client's session as a substitute.
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      await withSystemTx(this.pool, async tx => {
        const expired = await authorizeCloudBotOwner(tx, org, user, false, "stop", this.profiles.previewBotHomes).catch(reason => {
          // A removed owner can no longer acknowledge or advance the queue.
          if (reason instanceof HttpError && reason.status === 404) return null;
          throw reason;
        });
        if (expired === null) return;
        if (expired) {
          await tx.query(`UPDATE cloud_v2_prompt_outbox SET cancel_requested=true
            WHERE workspace_id=$1 AND user_message_id=$2 AND creator_user_id=$3 AND state='completed'
              AND NOT cancel_requested`, [completion.workspace, messageId, user]);
          return;
        }
        await tx.query("UPDATE cloud_v2_bots SET advance_after=NULL WHERE id=$1 AND advance_after=$2", [id, messageId]);
      });
    }
  }

  private async retryDelivery(tx: Tx, bot: CloudBot, user: AuthedUser, parent: Parent, messageId: string, choice: BotChoice, initial?: Initial) {
    // Keep the turn and its original send receipt. Replace only a delivery that
    // never began, under the same Bot and machine locks as the restart.
    const selected = await this.applyChoice(tx, bot, user, parent, choice, { retry: messageId });
    const turn = (await tx.query<{ message: string; ordinal: number; handoff: string | null }>(`DELETE FROM cloud_v2_prompt_outbox p
      USING cloud_v2_bot_turns t, cloud_v2_workspaces w
      WHERE t.bot_id=$1 AND t.id=$2 AND t.workspace_id=$3 AND t.chat_id=$4
        AND t.ordinal=(SELECT max(ordinal) FROM cloud_v2_bot_turns WHERE bot_id=$1)
        AND w.id=t.workspace_id AND w.state='failed'
        AND p.workspace_id=w.id AND p.chat_id=t.chat_id::text AND p.user_message_id=t.id::text
        AND p.creator_user_id=$5 AND (${initial ? botStartFailedSql : botWakeFailedSql})
      RETURNING t.message,t.ordinal,t.handoff`, [bot.id, messageId, parent.workspace, parent.chat, user.id])).rows[0];
    if (!turn) throw stale();
    const from = turn.handoff?.split(":")[0] ?? selected.from ??
      (this.profiles.agentChange ? await earlierAgent(tx, bot.id, parent.chat, turn.ordinal) : undefined);
    const prefix = from && await previousTurns(tx, bot.id, turn.ordinal, from, turn);
    const handoff = from && prefix ? pin(from, prefix, turn.message) : null;
    if (turn.handoff && handoff !== turn.handoff) throw handoffChanged();
    let target: Binding = selected.parent!;
    if (initial) {
      await this.store.manage(parent.workspace, "delete", tx => checkUser(tx, user), undefined, tx);
      target = await this.provision(tx, selected.bot, initial);
    } else {
      await this.store.recoverBotParentIn(tx, parent.workspace, user.id, bot.id, target.chat);
    }
    await tx.query(`UPDATE cloud_v2_bot_turns SET workspace_id=$2,chat_id=$3,profile_revision=$4,choice=$6,handoff=$7
      WHERE id=$1 AND bot_id=$5`, [messageId, target.workspace, target.chat, selected.bot.revision, bot.id, choice, handoff]);
    await this.enqueueTurn(tx, selected.bot, user, target, { id: messageId, text: turn.message });
  }

  async lifecycle(org: string, user: AuthedUser, id: string,
    action: "stop" | "pause" | "resume" | "archive" | "restore" | "recover" | "delete", expected: number, retryMessageId?: string, choice?: BotChoice) {
    // The owner must be able to cancel existing work even after losing repository access.
    const selection: Selection = action === "stop"
      ? { bot: await this.profiles.store.get(org, user.id, id) }
      : await this.select(org, user.id, id);
    const { bot } = selection;
    if (bot.revision !== expected) throw revisionConflict();
    // Older windows send the visible question ID for a wake retry. Resolve
    // only the current group and recheck its actual delivery under lock below.
    const wake = retryMessageId ? await withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      return (await tx.query<{ id: string; choice: BotChoice | null }>(`SELECT t.id,t.choice
        FROM (${turnGroups("latest")}) g JOIN cloud_v2_bot_turns t ON t.bot_id=$1 AND t.id=g.id
        WHERE (g.first_id=$2 OR t.id=$2) AND t.reply IS NULL`, [id, retryMessageId])).rows[0];
    }) : undefined;
    const retryChoice = choice ?? wake?.choice ?? botChoice(bot);
    if (action === "recover") {
      if (!this.routes.promptOutbox) throw unavailable();
      await this.checkChoice(bot, retryChoice);
    }
    const commit = (initial?: Initial) => withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, true, action === "stop" ? "stop" : "active");
      await checkUser(tx, user);
      if (state.revision !== expected) throw revisionConflict();
      const { parent, turn } = await parentState(tx, bot, state);
      const life = state.lifecycle;
      if (action === "restore" && life !== "archived" || action === "resume" && life !== "paused" ||
          action === "pause" && life !== "active" || life === "archived" && action !== "restore" && action !== "delete" ||
          action === "stop" && !busy(turn) && !state.advance_after)
        throw new HttpError(409, "bot_lifecycle_conflict", "This action no longer applies. Refresh the Bot.");
      if (action === "recover") {
        if (!parent?.recovery || retryMessageId && (parent.archived || !wake || wake.id !== turn?.id ||
            parent.recovery === "replace" && bot.failureReason !== "start_failed"))
          throw new HttpError(409, "bot_recovery_unavailable", "This machine cannot be recovered in its current state.");
        if (parent.recovery === "replace" && !initial) return { replace: true };
      }
      const retrying = action === "recover" && wake && parent;
      if (retrying) {
        await this.retryDelivery(tx, bot, user, parent, wake.id, retryChoice, parent.recovery === "replace" ? initial : undefined);
      } else if (parent && parent.state !== "deleted" && parent.state !== "deleting") {
        if (turn?.epoch && busy(turn) && ["stop", "archive", "delete", "recover"].includes(action))
          await this.store.prompts.stopChat(tx, parent.workspace, parent.chat, turn.epoch, "user");
        if (state.proRequired) {
          // An expired worker cannot pull the chat cancellation. Stop its private machine too.
          await this.store.manage(parent.workspace, "stop", tx => checkUser(tx, user), undefined, tx);
          return { ok: true };
        }
        if (action === "delete" || action === "recover" && parent.recovery === "replace") {
          await this.store.manage(parent.workspace, "delete", tx => checkUser(tx, user), undefined, tx);
        } else if (action === "archive") {
          // The Bot owns archive state. Ordinary workspace unarchive starts a VM.
          const stopped = await this.store.manage(parent.workspace, "stop", tx => checkUser(tx, user), undefined, tx);
          // Stop cannot claim an allocation in flight before the first boot.
          // Retire only this unstarted host via the existing cleanup path,
          // which also catches a late sandbox in recordInitialSandbox.
          if (stopped.workspace.state === "creating")
            await this.store.manage(parent.workspace, "delete", tx => checkUser(tx, user), undefined, tx);
        } else if (action === "recover") {
          await this.store.recoverBotParentIn(tx, parent.workspace, user.id, id, parent.chat);
        }
      }
      if (state.proRequired) return { ok: true };
      if (action === "delete") {
        await tx.query("SELECT set_config('app.bot_delete_id',$1,true)", [id]);
        if (!(await tx.query("DELETE FROM cloud_v2_bots WHERE id=$1 AND org_id=$2 AND owner_user_id=$3", [id, org, user.id])).rowCount)
          throw missing();
        return { ok: true };
      }
      if (action === "recover" && !retryMessageId && parent?.recovery === "replace" && initial) await this.provision(tx, bot, initial);
      if (action === "archive") await tx.query(`UPDATE cloud_v2_bot_queue SET editing=false,revision=revision+1
        WHERE bot_id=$1 AND editing AND message IS NOT NULL`, [id]);
      const next = action === "archive" ? "archived" : action === "pause" || action === "restore" && state.restore_paused ? "paused"
        : action === "stop" ? life : "active";
      // A retried message arms the waiting queue for its own completed answer.
      // Every other action leaves the queue to the owner.
      await tx.query(`UPDATE cloud_v2_bots SET lifecycle=$2,restore_paused=$3,advance_after=CASE WHEN EXISTS
        (SELECT 1 FROM cloud_v2_bot_queue WHERE bot_id=$1 AND message IS NOT NULL) THEN $4::uuid END,
        revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [id, next, action === "archive" && life === "paused", retrying ? wake.id : null]);
      return { ok: true };
    });
    if ((await commit()).replace) {
      // No provider or GitHub I/O under a database lock. Check the revision
      // and lost-machine evidence again before swapping the binding.
      await createCloudWorkspaceOperations(this.routes).create(user.id,
        { organizationId: org, ...(bot.projectId ? { projectId: bot.projectId } : {}), name: "Bot" }, { parent: commit });
    }
  }

  async history(org: string, user: string, id: string, after: number) {
    const selection = await this.select(org, user, id);
    const { page, sources, personal } = await withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, false, "history");
      const { rows } = await tx.query<Turn>(`SELECT g.first_id,t.id,g.last_ordinal AS ordinal,g.sent_at,t.message,t.choice,p.bot_failure_reason,t.reply,t.results,t.file_name,t.replied_at,CASE WHEN ${botStoppedSql} THEN 'cancelled' ELSE p.state END AS state,w.state AS machine,
          (${botWakeFailedSql}) AS wake_failed, (${botStartFailedSql}) AS start_failed, (${botStopPendingSql}) AS stop_pending
        FROM (${turnGroups("page")}) g JOIN cloud_v2_bot_turns t ON t.bot_id=$1 AND t.id=g.id
        LEFT JOIN cloud_v2_workspaces w ON w.id=t.workspace_id
        LEFT JOIN cloud_v2_prompt_outbox p ON p.workspace_id=t.workspace_id AND p.user_message_id=t.id::text
        ORDER BY g.last_ordinal`, [id, after]);
      const pair = (row: Turn) => [
        { id: row.first_id, role: "user", text: row.message, createdAt: row.sent_at.toISOString(), status: status(row),
          ...(row.choice ? { choice: row.choice } : {}),
          ...(row.state === "failed" && row.reply === null && row.bot_failure_reason === "auth-required"
            ? { failureReason: "auth-required" } : {}),
          ...(row.stop_pending ? { stopPending: true } : {}),
          ...(row.start_failed ? { failureReason: "start_failed" } : {}),
          ...(row.wake_failed ? { failureReason: "wake_failed" } : {}) },
        ...(row.reply === null ? [] : [{ id: row.id + ":reply", role: "bot", text: row.reply, createdAt: row.replied_at!.toISOString(),
          ...(row.results?.length ? { results: row.results.map(resultSummary) } : {}),
          ...(row.file_name ? { file: { id: row.id, name: row.file_name } } : {}) }]),
      ];
      // Leave room for the editable queue under the desktop's 4 MiB JSON cap.
      // A page boundary never separates a question from its delivered answer.
      const messages: ReturnType<typeof pair> = [];
      let budget = 2 * 1024 * 1024 - 1024, nextAfter: number | null = null;
      for (const [index, row] of rows.entries()) {
        const entry = pair(row);
        budget -= Buffer.byteLength(JSON.stringify(entry));
        if (index === 50 || budget < 0) {
          nextAfter = rows[index - 1]!.ordinal;
          break;
        }
        messages.push(...entry);
      }
      const queue = (await pending(tx, id)).map(({ request_id: _key, ...item }) => item);
      const [summary] = (await tx.query(`SELECT lifecycle,${botActivitySql} FROM cloud_v2_bots b WHERE id=$1`, [id])).rows;
      if (!summary) throw missing();
      // A failed turn can leave a healthy machine. Only inspect the binding
      // for failed activity, independently of the requested history page.
      const parent = summary.activity === "failed" ? await parentMachine(tx, selection.bot, state, "read") : undefined;
      const recovery = parent?.recovery ?? null;
      const last = rows.at(-1);
      const retryMessageId = !state.proRequired && nextAfter === null && last && last.reply === null &&
        last.id === (await retryableAnswer(tx, selection.bot, state, parent))?.id ? last.id : null;
      const through = nextAfter ?? rows.at(-1)?.ordinal;
      const sources = state.personal ? await this.contextSources(tx, selection.bot)
        : through ? await this.contextSources(tx, selection.bot, undefined, through) : [];
      // A delivered session title can name a project even if the Bot read no files.
      if (state.personal && rows.some(row => row.results?.some(result => result.reference.kind === "session"))) {
        const { rows: sessions } = await tx.query<ContextSource>(`SELECT DISTINCT result->>'projectId' AS "projectId",
            result->>'repository' AS repository,s.repository_id::text AS "repositoryId"
          FROM cloud_v2_bot_turns t CROSS JOIN LATERAL jsonb_array_elements(t.results) result
          LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=(result->>'workspaceId')::uuid
            AND s.source_repository=lower(result->>'repository')
          WHERE t.bot_id=$1 AND t.ordinal>$2 AND t.ordinal<=$3 AND result->'reference'->>'kind'='session'`,
        [id, after, through]);
        sources.push(...sessions);
      }
      return { page: { messages, nextAfter, queue, ...summary, recovery, retryMessageId, ...(state.proRequired ? { proRequired: true } : {}) }, sources, personal: state.personal };
    });
    await this.checkHistory(selection, personal, sources);
    return page;
  }

  async result(org: string, user: string, id: string, resultId: string) {
    const selection = await this.select(org, user, id);
    const { bot } = selection;
    const projectId = bot.projectId === null ? await withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      return (await savedResult(tx, bot, resultId)).projectId;
    }) : undefined;
    const project = projectId ? await this.project(bot, projectId) : undefined;
    return withSystemTx(this.pool, async tx => {
      await this.authorize(tx, selection, false);
      return resolveResult(tx, bot, resultId, project);
    });
  }

  async file(org: string, user: string, id: string, turn: string) {
    const selection = await this.select(org, user, id);
    const { file, sources, personal } = await withSystemTx(this.pool, async tx => {
      const state = await this.authorize(tx, selection, false, "history");
      const row = (await tx.query<{ workspace_id: string; ordinal: number; name: string; markdown: string }>(
        `SELECT workspace_id,ordinal,file_name AS name,file_markdown AS markdown
        FROM cloud_v2_bot_turns WHERE bot_id=$1 AND id=$2 AND file_name IS NOT NULL`, [id, turn])).rows[0];
      if (!row) throw missing();
      const sources = await this.contextSources(tx, selection.bot, state.personal || this.profiles.agentChange ? undefined : row.workspace_id, row.ordinal);
      return { file: { name: row.name, markdown: row.markdown }, sources, personal: state.personal };
    });
    await this.checkHistory(selection, personal, sources);
    return file;
  }

  private async checkHistory(selection: Selection, personal: boolean, sources: ContextSource[]) {
    const { bot } = selection;
    if (!personal) return this.checkContext(bot, sources);
    if (!sources.length) return;
    const denied = () => new HttpError(403, "bot_source_denied", "You no longer have access to a repository this Bot has read from.");
    const retry = () => new HttpError(503, "bot_source_unverified", "Couldn’t verify repository access. Try again.");
    const projectIds = [...new Set(sources.map(s => s.projectId))];
    // Normal project APIs require active Cloud. Read only repository identities
    // for this owner's approved history and compare again after remote verification.
    const current = () => withSystemTx(this.pool, async tx => {
      const { proRequired } = await this.authorize(tx, selection, false, "history");
      const rows = (await tx.query<ContextSource>(`SELECT p.id AS "projectId",r.repository,r.repository_id AS "repositoryId"
        FROM cloud_projects p JOIN cloud_project_repositories r ON r.project_id=p.id
        WHERE p.org_id=$1 AND (p.level='organization' OR p.owner_user_id=$2) AND p.id=ANY($3::uuid[])
        ORDER BY p.id,r.position`, [bot.organizationId, bot.ownerUserId, projectIds])).rows;
      if (sources.some(s => !rows.some(r => r.projectId === s.projectId && r.repositoryId === s.repositoryId && r.repository === s.repository)))
        throw denied();
      return { proRequired, repositories: rows };
    });
    const before = await current();
    try {
      if (before.proRequired) {
        const github = this.routes.githubConnections;
        if (!github) throw retry();
        await github.verifyBotHistory(bot, before.repositories);
      } else {
        // Keep the ordinary access cache and its per-project target limit.
        await mapBounded(projectIds, 3, projectId => this.profiles.authorize(bot.organizationId, bot.ownerUserId,
          before.repositories.filter(r => r.projectId === projectId).map(({ repository, repositoryId }) => ({ repository, repositoryId }))));
      }
    } catch (error) {
      if (error instanceof HttpError && error.code === "github_repository_changed" || isGithubAccessRevoked(error)) throw denied();
      throw retry();
    }
    if (!isDeepStrictEqual(await current(), before)) throw retry();
  }

  // A resumed provider can quote any preceding read, even in a plain-text reply
  // with no references. A replacement workspace starts a fresh provider session.
  private async contextSources(tx: Tx, bot: CloudBot, workspace?: string, through?: number): Promise<ContextSource[]> {
    if (bot.projectId !== null) return [];
    const { rows } = await tx.query<ContextSource>(
      `SELECT DISTINCT r."projectId",r.repository,r."repositoryId"
       FROM cloud_v2_bot_turns t CROSS JOIN LATERAL jsonb_to_recordset(t.source_reads)
         AS r("projectId" text, repository text, "repositoryId" text)
       WHERE t.bot_id=$1 AND ($2::uuid IS NULL OR t.workspace_id=$2) AND ($3::int IS NULL OR t.ordinal<=$3)`,
      [bot.id, workspace ?? null, through ?? null]);
    return rows;
  }

  private async checkContext(bot: CloudBot, sources: ContextSource[], extra: Iterable<string> = []) {
    const ids = new Set([...sources.map(source => source.projectId), ...extra]);
    const projects = await mapBounded([...ids].sort(), 3, id => this.project(bot, id));
    for (const source of sources) {
      const project = projects.find(p => p.id === source.projectId);
      if (!project?.repositories.some(r => r.repositoryId === source.repositoryId && r.repository === source.repository)) throw changed();
    }
    return projects;
  }

  private async project(bot: CloudBot, id: string) {
    const project = await this.profiles.getProject(bot.organizationId, bot.ownerUserId, id);
    await this.allow(bot, project);
    return project;
  }

  private async allow(bot: CloudBot, project: CloudProject) {
    if (bot.projectId !== null || project.organizationId !== bot.organizationId || !project.repositories.length ||
        (project.level === "personal" && project.ownerUserId !== bot.ownerUserId)) throw missing();
    await this.profiles.authorize(bot.organizationId, bot.ownerUserId,
      project.repositories.map(({ repository, repositoryId }) => ({ repository, repositoryId })));
  }

  async source(identity: CloudV2WorkerSession, token: string, bootId: string, input: BotSource) {
    if (!identity.botParent?.projectless || !identity.creatorUserId) throw stale();
    const selection = await this.select(identity.organizationId, identity.creatorUserId, identity.botParent.id);
    const { bot } = selection, { query } = input;
    if (bot.projectId !== null) throw stale();
    const current = (project?: CloudProject, read?: SourceRead) => withSystemTx(this.pool, async tx => {
      const row = await this.delivery(tx, selection, identity, token, bootId, input, !!read);
      if (row.reply !== null || !["dispatching", "accepted"].includes(row.state)) throw stale();
      const reads = row.source_reads ?? [];
      if (read && project) {
        await approvedScope(tx, bot.organizationId, bot.ownerUserId, read.projectId, project);
        const prior = reads.find(r => r.projectId === read.projectId && r.repository === read.repository);
        if (prior) {
          if (!isDeepStrictEqual(prior, read)) throw changed();
        } else {
          if (reads.length >= 32) throw unavailable();
          await tx.query("UPDATE cloud_v2_bot_turns SET source_reads=$2 WHERE id=$1", [input.userMessageId, JSON.stringify([...reads, read])]);
        }
      }
      return reads;
    });
    const reads = await current();
    if (query.kind === "projects") {
      const projects = await this.profiles.listProjects(bot.organizationId, bot.ownerUserId);
      const allowed = await mapBounded(projects, 3, async project => {
        try {
          await this.allow(bot, project);
          return { id: project.id, name: project.name, repositories: project.repositories.map(r => r.repository) };
        } catch (error) {
          if (error instanceof HttpError && [403, 404, 409].includes(error.status)) return null;
          throw error;
        }
      });
      await current();
      const visible = allowed.filter(p => p !== null), start = query.offset ?? 0;
      return { projects: visible.slice(start, start + 20), total: visible.length };
    }
    const project = await this.project(bot, query.projectId);
    const target = project.repositories.find(r => r.repository === query.repository);
    if (!target) throw missing();
    const { repository, repositoryId, defaultBranch } = target;
    const prior = reads.find(r => r.projectId === project.id && r.repository === repository);
    if (prior && prior.repositoryId !== repositoryId) throw changed();
    const result = await this.profiles.readSource(bot, { repository, repositoryId, defaultBranch }, query, prior?.revision,
      async () => { await current(); });
    await this.allow(bot, project);
    await current(project, { projectId: project.id, repository, repositoryId, revision: result.revision });
    return result;
  }

  private async delivery(tx: Tx, selection: Selection, identity: CloudV2WorkerSession, token: string, bootId: string,
    input: Pick<Reply, "chatId" | "userMessageId" | "deliveryId">, lock = true) {
    const parent = identity.botParent;
    if (!parent || !identity.creatorUserId || parent.chatId !== input.chatId || !this.routes.promptOutbox) throw stale();
    const state = await this.authorize(tx, selection, false);
    const target = await binding(tx, parent.id, state);
    if (state.lifecycle === "archived" || target?.workspace !== identity.id || target.chat !== input.chatId) throw stale();
    const workspace = await this.store.workerSessionIn(tx, token, bootId);
    if (!workspace || workspace.id !== identity.id || workspace.accessEpoch !== identity.accessEpoch) throw stale();
    const result = await tx.query<{ source_reads: SourceRead[] | null; message: string; results: DeliveredResult[] | null; delivery_id: string | null; reply: string | null; file_name: string | null; file_markdown: string | null; state: string }>(
      `SELECT t.source_reads,t.message,t.results,t.delivery_id,t.reply,t.file_name,t.file_markdown,p.state
       FROM cloud_v2_bot_turns t JOIN cloud_v2_workspaces w ON w.id=t.workspace_id
       JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.user_message_id=t.id::text AND p.chat_id=t.chat_id::text
       JOIN cloud_v2_prompt_chats c ON c.workspace_id=p.workspace_id AND c.chat_id=p.chat_id AND c.epoch=p.epoch
       WHERE t.bot_id=$1 AND t.id=$2 AND t.chat_id=$3 AND t.workspace_id=$4 AND p.delivery_id=$5
       AND w.worker_boot_id=$6 AND p.worker_boot_id=w.worker_boot_id AND w.access_epoch=$7 AND p.access_epoch=w.access_epoch
       AND w.state='running' AND w.archived_at IS NULL AND NOT p.cancel_requested
       AND w.creator_user_id=$8 AND w.bot_parent->>'id'=$1::text
       ${lock ? "FOR UPDATE OF w,p,t" : ""}`, [parent.id, input.userMessageId, input.chatId, workspace.id, input.deliveryId,
      bootId, workspace.accessEpoch, identity.creatorUserId]);
    const row = result.rows[0];
    if (!row) throw stale();
    return row;
  }

  async reply(identity: CloudV2WorkerSession, token: string, bootId: string, input: Reply) {
    const parent = identity.botParent;
    if (!parent || !identity.creatorUserId || parent.chatId !== input.chatId || !this.routes.promptOutbox) throw stale();
    const selection = await this.select(identity.organizationId, identity.creatorUserId, parent.id);
    const { bot } = selection;
    const evidence = bot.projectId === null ? await withSystemTx(this.pool, async tx => {
      const row = await this.delivery(tx, selection, identity, token, bootId, input, false);
      if (row.reply !== null) return;
      const sessions = await resultProjects(tx, bot, row.message, input.results ?? []);
      const sources = await this.contextSources(tx, bot, this.profiles.agentChange ? undefined : identity.id);
      return { reads: row.source_reads ?? [], sessions, sources };
    }) : undefined;
    // Remote authorization happens outside the delivery lock. A simultaneous
    // source read cannot add a project to the answer without a fresh check.
    const projects = evidence ? await this.checkContext(bot, evidence.sources, evidence.sessions.values()) : [];
    await withSystemTx(this.pool, async tx => {
      const row = await this.delivery(tx, selection, identity, token, bootId, input);
      const name = input.file?.name ?? null, markdown = input.file?.markdown ?? null;
      if (row.reply !== null) {
        if (row.delivery_id === input.deliveryId && row.reply === input.text && row.file_name === name && row.file_markdown === markdown &&
            isDeepStrictEqual(row.results?.map(r => r.reference) ?? [], input.results ?? [])) return;
        throw stale();
      }
      if (row.state !== "dispatching" && row.state !== "accepted") throw stale();
      if (bot.projectId === null && (!evidence || !isDeepStrictEqual(evidence.reads, row.source_reads ?? []))) throw stale();
      const results = await verifyResults(tx, bot, identity.id, row.message, input.results ?? [],
        evidence ? { ...evidence, projects } : undefined);
      await tx.query(`UPDATE cloud_v2_bot_turns SET handoff=NULL,delivery_id=$2,reply=$3,file_name=$4,file_markdown=$5,results=$6,replied_at=clock_timestamp()
        WHERE id=$1`, [input.userMessageId, input.deliveryId, input.text, name, markdown, results.length ? JSON.stringify(results) : null]);
    });
  }
}
