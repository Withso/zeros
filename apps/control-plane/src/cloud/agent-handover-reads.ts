import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { memberOnHoldSql } from "../organization-seats.js";
import { resultsOutstanding } from "../remote-hosts/handover-results.js";
import { requireMayConnect } from "../remote-hosts/staff.js";
import { heldOpen } from "../request-timing.js";
import { securityStreamAuthority } from "../security-events.js";
import type { CloudV2Agent } from "./agent-providers.js";
import { activityKey } from "./api/activity.js";
import { apiInput, ApiMessageListSchema } from "./api/contract.js";
import type { CloudApiReads } from "./api/reads.js";
import { selectedAgentLoginAvailability } from "./execution/logins.js";
import { CloudV2PromptIdSchema } from "./prompt-contract.js";
import type { CloudV2PromptSignals } from "./prompt-signals.js";

const HOLD_MS = 25_000, PROJECTS = 200;
const StateSchema = z.enum(["idle", "working", "needs_answer", "error"]);
/** `results`: false while no result comes back by itself. An app that brings one to a chat of its own then doesn't. */
type Results = { results?: false };
/** `endedAt`: when its work was over, null while it isn't. `stopped`: a person stopped the work, so no result of it comes back
 * by itself. A field of its own, since apps from before read `state` strictly. */
type ChatState = Results & { state: z.infer<typeof StateSchema>; revision: string; endedAt: number | null; stopped?: true };
export type HandoverPlace = { id: string; name: string; personal: boolean; agents: CloudV2Agent[]; projects: { projectId: string; name: string; always: boolean }[] };
const notHere = () => new HttpError(404, "not_found", "That work isn't here.");

/** Whoever asks is asked for again each time, in the transaction that reads. Reading stays open while connections are paused. */
async function allowed(tx: Tx, user: AuthedUser): Promise<void> {
  if (user.authentication && !await securityStreamAuthority(tx, user)) throw new HttpError(401, "session_revoked", "Authentication is no longer current");
  await requireMayConnect(tx, user.id, true);
}
/** Whose computer asks, by the person's app. `within`: one that belongs to this organization, where others may read along.
 * `computer`: only work that came from this one. An app from before names none. */
export interface Asker { within?: string | null; computer?: string | null }
export const AskerSchema = z.strictObject({ organization: z.uuid().optional(), computer: z.uuid().optional() });
export const askerOf = ({ organization, computer }: { organization?: string | undefined; computer?: string | undefined }): Asker => ({ within: organization ?? null, computer: computer ?? null });
/** The chat's organization, where this person's agents handed work to it and the workspace is still theirs. */
async function handedOver(tx: Tx, user: AuthedUser, workspaceId: string, chatId: string, { within = null, computer = null }: Asker): Promise<string> {
  await allowed(tx, user);
  const { rows: [found] } = await tx.query<{ id: string }>(`SELECT w.org_id AS id FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.creator_user_id=$3 AND w.state NOT IN ('deleting','deleted') AND ($4::uuid IS NULL OR w.org_id=$4)
    AND EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=w.id AND p.chat_id=$2 AND p.sender_credential_kind='agent_handover' AND p.creator_user_id=$3
      AND ($5::uuid IS NULL OR p.sender_computer_id=$5))`,
  [workspaceId, chatId, user.id, within, computer]);
  if (!found) throw notHere();
  return found.id;
}

/** How the last work that agents there handed to this chat ended: by its own turn, or by one that a result started after it.
 * What becomes of a person's own turn there says nothing about it. */
async function endOfWork(tx: Tx, workspaceId: string, chatId: string, { computer = null }: Asker): Promise<{ open: boolean; failed: boolean; stopped: boolean }> {
  const { rows: [end] } = await tx.query<{ open: boolean; failed: boolean; stopped: boolean }>(`SELECT p.state IN ('queued','inboxed','dispatching','accepted') AND NOT p.cancel_requested AS open, p.state IN ('failed','interrupted') OR p.state='cancelled' AND coalesce(p.cancel_cause,'user')<>'user' AS failed,
      p.state<>'completed' AND p.cancel_requested AND coalesce(p.cancel_cause='user',false) OR c.stopped_by_person
        AND EXISTS (SELECT 1 FROM agent_handovers h WHERE h.workspace_id=$1 AND h.chat_id=$2 AND h.told_at IS NULL AND h.created_at>=work.created_at) AS stopped
    FROM (SELECT sequence,created_at FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2 AND sender_credential_kind='agent_handover' AND ($3::uuid IS NULL OR sender_computer_id=$3) ORDER BY sequence DESC LIMIT 1) work
    JOIN cloud_v2_prompt_chats c ON c.workspace_id=$1 AND c.chat_id=$2
    JOIN cloud_v2_prompt_outbox p ON p.workspace_id=$1 AND p.chat_id=$2 AND (p.sequence=work.sequence OR p.sequence>work.sequence AND p.sender_credential_kind='agent_result')
    ORDER BY p.sequence DESC LIMIT 1`, [workspaceId, chatId, computer]);
  return end ?? { open: false, failed: false, stopped: false };
}

/** What the person's app reads for an agent that hands work to Cloud: where it can go, and what became of it. */
export class CloudAgentHandoverReads {
  constructor(private readonly deps: { pool: pg.Pool; api: Pick<CloudApiReads, "activity" | "messages">; observer: CloudV2PromptSignals; projects: boolean;
    /** Results of work that a chat handed on come back to it by themselves. */
    comeBack?: boolean }) {}

  /** Its work is over once its turn has ended and no result of what it handed on can start another one. Until then it works.
   * `known`: the state the agent has. Then the answer comes with another one, or after 25 seconds. */
  async state(user: AuthedUser, workspaceId: string, chatId: string, known: ChatState["state"] | undefined, signal: AbortSignal, by: Asker = {}): Promise<ChatState> {
    const { api, observer } = this.deps, end = performance.now() + HOLD_MS;
    const scope = await this.scope(user, workspaceId, chatId, by);
    for (;;) {
      const left = known === undefined ? 0 : Math.max(0, end - performance.now());
      // Before the read, so that no change falls between. A notice says only that something changed.
      const waiting = left ? observer.wait(activityKey(workspaceId, chatId, known !== "working"), left, signal) : null;
      try {
        // First: a turn that such a result starts in between is then found by the next read.
        const { waits, endedAt, open, failed, stopped } = await withSystemTx(this.deps.pool, async tx => ({ ...await resultsOutstanding(tx, workspaceId, chatId), ...await endOfWork(tx, workspaceId, chatId, by) }), { consistentRead: true });
        const { status } = await api.activity(scope, workspaceId, chatId, { timeoutMs: 0, sequence: 0 }, async tx => { await handedOver(tx, user, workspaceId, chatId, by); });
        const over = status.state === "idle" || status.state === "error", stands = over ? failed && !stopped ? "error" : "idle" : StateSchema.catch("idle").parse(status.state);
        // `open`: that turn has ended since the first read. The next one knows how.
        const on = over && open || !!this.deps.comeBack && waits && stands !== "needs_answer", state = on ? "working" : stands;
        if (!waiting || state !== known || signal.aborted)
          return { state, revision: on ? `${status.revision}/results` : status.revision, endedAt: state === "working" || state === "needs_answer" ? null : endedAt, ...(stopped && { stopped: true }), ...this.results() };
        await heldOpen(waiting.wait);
      } finally { waiting?.dispose(); }
    }
  }

  results(): Results { return this.deps.comeBack ? {} : { results: false }; }

  /** The words of both sides. What a tool did there stays there. */
  async messages(user: AuthedUser, workspaceId: string, chatId: string, query: unknown, by: Asker = {}) {
    return this.deps.api.messages(await this.scope(user, workspaceId, chatId, by), workspaceId, chatId, apiInput(ApiMessageListSchema, query),
      { kind: "text", authorize: async tx => { await handedOver(tx, user, workspaceId, chatId, by); } });
  }
  private async scope(user: AuthedUser, workspaceId: string, chatId: string, by: Asker) {
    return { userId: user.id, organizationId: await withSystemTx(this.deps.pool, tx => handedOver(tx, user, workspaceId, chatId, by), { consistentRead: true }) };
  }

  /**
   * The organizations in which this person may start work in Cloud, by what the database knows. `organization`: a computer or a
   * workspace of that one asks. Others may read along there, so it hears of no other's projects.
   */
  async places(user: AuthedUser, organization: string | null): Promise<HandoverPlace[]> {
    return withSystemTx(this.deps.pool, async tx => {
      await allowed(tx, user);
      const { rows } = await tx.query<Omit<HandoverPlace, "agents">>(`SELECT o.id, o.name, o.is_personal AS personal,
          coalesce((SELECT jsonb_agg(jsonb_build_object('projectId',o.id||'/'||p.id,'name',p.name,'always',$2::uuid IS NULL AND EXISTS(SELECT 1 FROM cloud_agent_always a WHERE a.user_id=$1 AND a.project_id=p.id)) ORDER BY lower(p.name),p.id) FROM (
            SELECT id,name FROM cloud_projects WHERE org_id=o.id AND $3 AND (level='organization' OR owner_user_id=$1 AND o.cloud_personal_projects_allowed)
              AND EXISTS (SELECT 1 FROM cloud_project_repositories r WHERE r.project_id=cloud_projects.id) ORDER BY lower(name),id LIMIT ${PROJECTS}) p),'[]'::jsonb) AS projects
        FROM organization_members m JOIN organizations o ON o.id=m.org_id AND o.deleted_at IS NULL AND o.lifecycle_status='active' AND cloud_organization_enabled(o)
        JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
        WHERE m.user_id=$1 AND ($2::uuid IS NULL OR o.id=$2) AND organization_cloud_start_allowed(o,m.user_id,account_pro_active(m.user_id)) AND NOT ${memberOnHoldSql("m.org_id", "m.user_id")}
        ORDER BY lower(o.name),o.id`, [user.id, organization, this.deps.projects]);
      const places: HandoverPlace[] = [];
      for (const { id, name, personal, projects } of rows)
        places.push({ id, name, personal, agents: Object.keys(await selectedAgentLoginAvailability(tx, id, user.id)) as CloudV2Agent[], projects });
      return places;
    }, { consistentRead: true });
  }
}

const ChatSchema = z.object({ workspace: z.uuid(), chat: CloudV2PromptIdSchema });
export function createCloudAgentHandoverReadRoutes(reads: CloudAgentHandoverReads): Hono {
  const app = new Hono(), path = "/v1/cloud-v2/agent-handovers", chat = `${path}/chats/:workspace/:chat`;
  const which = (c: { req: { param(): Record<string, string> } }) => {
    const parsed = ChatSchema.safeParse(c.req.param());
    if (!parsed.success) throw notHere();
    return [parsed.data.workspace, parsed.data.chat] as const;
  };
  app.use(`${path}/*`, async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  app.get(`${path}/places`, async c => {
    const { organization } = apiInput(z.strictObject({ organization: z.uuid().optional() }), c.req.query());
    return c.json({ organizations: await reads.places(c.get("user"), organization ?? null), ...reads.results() });
  });
  app.get(chat, async c => {
    const { known, ...by } = apiInput(AskerSchema.extend({ known: StateSchema.optional() }), c.req.query());
    return c.json(await reads.state(c.get("user"), ...which(c), known, c.req.raw.signal, askerOf(by)));
  });
  app.get(`${chat}/messages`, async c => {
    const { organization, computer, ...query } = c.req.query();
    const by = apiInput(AskerSchema, { ...(organization !== undefined && { organization }), ...(computer !== undefined && { computer }) });
    return c.json(await reads.messages(c.get("user"), ...which(c), query, askerOf(by)));
  });
  return app;
}
