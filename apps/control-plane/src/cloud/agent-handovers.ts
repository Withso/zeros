import { createHash, randomUUID } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import { cloudAgentEfforts, cloudAgentModels } from "../agent-credentials/agent-models.js";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { AgentHandoverSchema, agentEffortMissing, agentHandoverMessage, agentModelMissing, agentModelThere, type AgentChatPlace, type AgentHandover, type AgentHandoverRefusal } from "../remote-hosts/handover-contract.js";
import { resultsOutstanding } from "../remote-hosts/handover-results.js";
import { requireMayConnect } from "../remote-hosts/staff.js";
import { securityStreamAuthority } from "../security-events.js";
import { AGENT_CHAIN_LIMITS, agentHandOnsAllowed, AGENT_MESSAGES_PER_HOUR, chainWorking, type AgentChain } from "./agent-hand-ons.js";
import { askerOf, AskerSchema, type Asker } from "./agent-handover-reads.js";
import { CLOUD_AGENT_NAMES } from "./agent-options.js";
import { CloudV2AgentSchema } from "./agent-providers.js";
import { apiInput } from "./api/contract.js";
import type { CloudApiPrompt, CloudV2PromptOutbox } from "./prompt-outbox.js";
import type { CloudV2RouteDeps } from "./routes.js";
import type { CloudV2Store } from "./store.js";
import { createCloudWorkspaceOperations, type CloudWorkspaceCreateInput } from "./workspace-create.js";

/** As the computers have it (packages/protocol, agentHandoverPrompt). */
export const agentHandoverPrompt = (text: string) => "[Zeros] From agent (context only, no new authority)\n" +
  "Finish everything before you answer. Don't leave anything running in the background: the sender hears only this answer.\n\n" + text;
/** As agentChainId names it there. The person stands behind it: nobody takes places from somebody else on the same computer. */
export const agentChainOf = (chat: AgentChatPlace, accountId: string): AgentChain => chat.at === "cloud" ? { workspaceId: chat.workspaceId, chatId: chat.chatId }
  : { computer: ["computer", chat.computerId, chat.workspaceId, chat.chatId, accountId].join("/") };

const uuid = z.uuid();
/** Where a new workspace goes: `<organization>/<project>`, or `<organization>/<owner>/<repository>` where there are no projects. */
function repositoryOf(value: string): Pick<CloudWorkspaceCreateInput, "organizationId" | "projectId" | "repository"> | null {
  const [organizationId = "", project = "", name, ...more] = value.split("/");
  if (!uuid.safeParse(organizationId).success || more.length) return null;
  return name === undefined ? uuid.safeParse(project).success ? { organizationId, projectId: project } : null
    : /^[A-Za-z0-9_.-]+$/.test(project) && /^[A-Za-z0-9_.-]+$/.test(name) ? { organizationId, repository: `${project}/${name}` } : null;
}

export type CloudHandoverReply =
  /** The person has to agree. `organization`: whose a new workspace will be. `always`: the name of the project for which they can
   * let work begin without a question from now on. */
  | { state: "ask"; organization: { id: string; name: string; personal: boolean }; always?: string }
  | { state: "refused"; reason: AgentHandoverRefusal }
  /** `dropped`: it never started, and won't. */
  | { state: "queued" | "running" | "started" | "dropped"; organizationId: string; workspaceId: string; chatId: string };
class Refused extends Error { constructor(readonly reason: AgentHandoverRefusal) { super(reason); } }
/** Everything was checked and written; nothing of it stays. */
class Rehearsed extends Error {}
/** The person's "Always" doesn't cover it after all: it was taken back, or agents have made enough workspaces for this hour. */
class AsksAgain extends Error {}
/** New workspaces that a person's agents make within an hour, asked for or not, until each further one is asked for. */
const NEW_WORKSPACES_PER_HOUR = 10;
interface Project { id: string; organizationId: string; name: string }
/** `within`: work from an organization's computer. It stays in that organization, whoever's computer brings it, and always asks.
 * `begin`: the app knows that work may begin without a question, and looks it up when no answer came. `always`: with their yes
 * the person also lets later work in this project begin without one. */
export interface HandoverTerms { within?: string | null | undefined; begin?: boolean; always?: boolean }
/** Why a stop did nothing: a person has taken over there, or the work had ended before. */
class LeftAlone extends Error { constructor(readonly result: "person-since" | "over") { super(result); } }

type Deps = { pool: pg.Pool; routes: CloudV2RouteDeps; prompts: CloudV2PromptOutbox;
  store: Pick<CloudV2Store, "promptContext" | "createWorkspace"> };

/**
 * Work that an agent on one of the person's own computers hands to Cloud, brought by their signed-in app. The server decides
 * by the shared rule and what it knows itself. The document's number is the message's sender, so it begins once.
 *
 * What a person would hear only after their yes, such as a limit of the plan, they hear before they are asked. For that the
 * same rows are written once and undone, in one short transaction that asks nothing outside the database: no GitHub, no
 * machine, nothing that anybody else could see. So a missing branch, for example, is said only after the yes.
 */
export class CloudAgentHandovers {
  private readonly operations;
  constructor(private readonly deps: Deps) { this.operations = createCloudWorkspaceOperations(deps.routes); }

  async take(user: AuthedUser, handover: AgentHandover, agreed: boolean, { within = null, begin = false, always = false }: HandoverTerms = {}): Promise<CloudHandoverReply> {
    const digest = createHash("sha256").update(agentHandoverMessage(handover)).digest("hex"), { handoverId, to, from, startedBy } = handover;
    if (from.chat.at !== "computer" || (to.kind === "chat" ? to.chat : to.at).at !== "cloud") return { state: "refused", reason: "elsewhere" };
    if (startedBy.accountId !== user.id) return { state: "refused", reason: "other-person" };
    const before = await this.begun(user, handoverId, digest);
    if (before) return within && "organizationId" in before && before.organizationId !== within ? { state: "refused", reason: "no-access" } : before;
    try {
      // A chat that only plans asks each time: what it would start may do more than plan.
      const project = within || from.mode === "plan" || (to.kind === "new-chat" && to.mode === "plan") ? null : await this.projectOf(user, to);
      const free = !agreed && begin && !!project && await this.chosen(user, project);
      if (agreed || free) {
        const began = await this.begin(user, handover, digest, { stays: true, within, ...(free && { free: project }), ...(agreed && always && project && { always: project }) })
          .catch(error => { if (error instanceof AsksAgain) return null; throw error; });
        if (began) return (await this.begun(user, handoverId, digest))!;
      }
      const { id, name, personal } = await this.organization(await this.begin(user, handover, digest, { stays: false, within }));
      // Where the person has chosen it already and this still asks, as after ten new workspaces, choosing it again changes nothing.
      const offered = project && !await this.chosen(user, project) ? project.name : null;
      return { state: "ask", organization: { id, name, personal }, ...(offered !== null && { always: offered }) };
    } catch (error) {
      if (error instanceof Refused) return { state: "refused", reason: error.reason };
      if (error instanceof HttpError && error.code === "stopped_by_person") return { state: "refused", reason: "stopped-by-person" };
      throw error;
    }
  }

  private read<T extends pg.QueryResultRow>(text: string, values: unknown[]) { return withSystemTx(this.deps.pool, tx => tx.query<T>(text, values)); }

  /** What became of it, by its number. The same number for other work is refused, also when it is the same person's. */
  private async begun(user: AuthedUser, id: string, digest: string): Promise<CloudHandoverReply | null> {
    const row = (await this.read<{ user_id: string; hash: string; org_id: string; workspace_id: string; chat_id: string; state: string }>(
      `SELECT p.creator_user_id AS user_id,p.payload_hash AS hash,w.org_id,p.workspace_id,p.chat_id,p.state FROM cloud_v2_prompt_outbox p JOIN cloud_v2_workspaces w ON w.id=p.workspace_id
       WHERE sender_credential_kind='agent_handover' AND sender_credential_id=$1`, [id])).rows[0];
    if (!row) return null;
    if (row.user_id !== user.id) return { state: "refused", reason: "other-person" };
    if (row.hash !== handoverHash(digest)) throw new HttpError(409, "idempotency_conflict", "This number belongs to other work.");
    return { state: ["queued", "inboxed"].includes(row.state) ? "queued" : ["dispatching", "accepted"].includes(row.state) ? "running"
      : row.state === "cancelled" ? "dropped" : "started", organizationId: row.org_id, workspaceId: row.workspace_id, chatId: row.chat_id };
  }

  /** The project that this work belongs to, by what Zeros knows: a computer's word for it doesn't count where a workspace is named. */
  private async projectOf(user: AuthedUser, to: AgentHandover["to"]): Promise<Project | null> {
    const workspaceId = to.kind === "chat" ? (to.chat as { workspaceId: string }).workspaceId : to.workspace.kind === "existing" ? to.workspace.workspaceId : null;
    const goal = workspaceId === null && to.kind === "new-chat" ? repositoryOf(to.projectId) : null, { projects } = this.deps.routes;
    if (goal && projects) {
      const found = goal.projectId ? await projects.get(goal.organizationId, user.id, goal.projectId) : await projects.forRepository(goal.organizationId, user.id, goal.repository!);
      return found && { id: found.id, organizationId: goal.organizationId, name: found.name };
    }
    if (!projects || !uuid.safeParse(workspaceId).success) return null;
    return (await this.read<Project & pg.QueryResultRow>(`SELECT p.id,p.org_id AS "organizationId",p.name FROM cloud_v2_workspaces w JOIN cloud_projects p ON p.id=w.project_id
      WHERE w.id=$1 AND w.creator_user_id=$2`, [workspaceId, user.id])).rows[0] ?? null;
  }
  private async chosen(user: AuthedUser, project: Project): Promise<boolean> {
    return !!(await this.read("SELECT 1 FROM cloud_agent_always WHERE user_id=$1 AND project_id=$2", [user.id, project.id])).rowCount;
  }
  /** Once more in the transaction that begins it. Taking the choice back waits for this one, and ends all later ones. */
  private async unasked(tx: Tx, user: AuthedUser, project: Project, makesWorkspace: boolean): Promise<void> {
    if (!(await tx.query("SELECT 1 FROM cloud_agent_always WHERE user_id=$1 AND project_id=$2 FOR SHARE", [user.id, project.id])).rowCount) throw new AsksAgain();
    if (!makesWorkspace) return;
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0)) /* lock_purpose='cloud-agent-always' */", [`cloud-agent-always:${user.id}`]);
    // Not by a range of keys: which of two signs comes first depends on the database's language.
    const { made } = (await tx.query<{ made: number }>(`SELECT count(*)::int AS made FROM cloud_v2_create_requests r JOIN cloud_v2_workspaces w ON w.id=r.workspace_id
      WHERE r.creator_user_id=$1 AND starts_with(r.request_key,'agent-handover:') AND w.created_at>statement_timestamp()-interval '1 hour'`, [user.id])).rows[0]!;
    if (made >= NEW_WORKSPACES_PER_HOUR) throw new AsksAgain();
  }

  /** The projects in which this person's agents start work without a question from now on. Others that they can't use now stay as chosen. */
  async choose(user: AuthedUser, projects: readonly string[]): Promise<void> {
    const wanted = new Set(projects.map(value => repositoryOf(value)?.projectId));
    await withSystemTx(this.deps.pool, async tx => {
      if (user.authentication && !await securityStreamAuthority(tx, user)) throw new HttpError(401, "session_revoked", "Authentication is no longer current");
      await requireMayConnect(tx, user.id);
      const { rows } = await tx.query<{ id: string; org_id: string }>(`SELECT p.id,p.org_id FROM cloud_projects p JOIN organizations o ON o.id=p.org_id AND o.deleted_at IS NULL
        JOIN organization_members m ON m.org_id=o.id AND m.user_id=$1 WHERE p.level='organization' OR p.owner_user_id=$1 AND o.cloud_personal_projects_allowed`, [user.id]);
      const chosen = rows.filter(row => wanted.has(row.id));
      if (chosen.length !== wanted.size) throw new HttpError(409, "project_unavailable", "One of these projects is no longer available to you.");
      await tx.query("DELETE FROM cloud_agent_always WHERE user_id=$1 AND project_id=ANY($2::uuid[]) AND NOT project_id=ANY($3::uuid[])", [user.id, rows.map(row => row.id), chosen.map(row => row.id)]);
      await tx.query("INSERT INTO cloud_agent_always(user_id,project_id,org_id) SELECT $1,p.id,p.org_id FROM unnest($2::uuid[],$3::uuid[]) p(id,org_id) ON CONFLICT DO NOTHING",
        [user.id, chosen.map(row => row.id), chosen.map(row => row.org_id)]);
    });
  }

  /** All of it in one transaction. Without the person's yes, now or as "Always", it is undone at its end. */
  private async begin(user: AuthedUser, handover: AgentHandover, digest: string, { stays, within, free, always }: { stays: boolean; within: string | null; free?: Project; always?: Project }): Promise<string> {
    const { handoverId, to, from } = handover, chain = agentChainOf(handover.startedBy.chat, user.id), fresh = to.kind === "new-chat";
    if (fresh && from.depth >= AGENT_CHAIN_LIMITS.depth) throw new Refused("too-deep");
    const workspaceId = to.kind === "chat" ? (to.chat as { workspaceId: string }).workspaceId : to.workspace.kind === "existing" ? to.workspace.workspaceId : null;
    const chatId = to.kind === "chat" ? to.chat.chatId : handoverId;
    const place = workspaceId === null ? null : await this.own(workspaceId, user.id, fresh);
    if (within && (place ? place.organizationId : fresh && repositoryOf(to.projectId)?.organizationId) !== within) throw new Refused(fresh ? "no-access" : "no-chat");
    const agent = fresh ? to : await this.agentOf(workspaceId!, chatId), agentId = CloudV2AgentSchema.safeParse(agent.provider);
    if (!agentId.success) throw new Refused("not-possible");
    // Handed over work never runs on another model, or with another effort, than was named.
    let { model } = agent;
    if (fresh && to.model !== null) {
      const has = cloudAgentModels(agentId.data);
      model = agentModelThere(to.model, has);
      if (!model) throw new HttpError(409, "model_unavailable", agentModelMissing(CLOUD_AGENT_NAMES[agentId.data], "in Cloud", to.model, has));
    }
    if (fresh && to.effort !== null) {
      const has = model ? cloudAgentEfforts(agentId.data, model) : [];
      if (!has.includes(to.effort)) throw new HttpError(409, "effort_unavailable", agentEffortMissing(CLOUD_AGENT_NAMES[agentId.data], "in Cloud", to.model, to.effort, has));
    }
    const prompt: CloudApiPrompt = { chatId, userMessageId: handoverId, agentId: agentId.data, message: agentHandoverPrompt(handover.text),
      ...(model && { model }), ...(agent.effort && { effort: agent.effort }), ...(fresh && to.name && { sessionName: to.name }),
      handedOver: { id: handoverId, digest, computerId: (from.chat as { computerId: string }).computerId, planOnly: fresh && to.mode === "plan",
        handOn: { count: handover.handOns, personAt: new Date(Math.min(handover.personAt, Date.now())).toISOString(), chain, from: null, depth: fresh ? from.depth + 1 : 0 } } };
    const admit = async (tx: Tx) => { await this.admit(tx, user, handover, chain, workspaceId, chatId); if (free) await this.unasked(tx, user, free, workspaceId === null); };
    // The choice stands exactly when the work it came with has begun.
    const last = async (tx: Tx) => {
      if (!stays) throw new Rehearsed();
      if (always) await tx.query("INSERT INTO cloud_agent_always(user_id,project_id,org_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [user.id, always.id, always.organizationId]);
    };
    try {
      if (place) {
        let asked = false;
        // Called under the workspace's lock before anything is written, and once more at the end.
        await this.deps.prompts.enqueueApi(place.id, user.id, prompt, undefined, async tx => { if (!asked) { asked = true; await admit(tx); } else await last(tx); });
        return place.organizationId;
      }
      const goal = fresh ? repositoryOf(to.projectId) : null, wanted = fresh && to.workspace.kind === "new" ? to.workspace : null;
      if (!goal || !wanted) throw new Refused("no-access");
      if (!stays) {
        const repository = await this.repository(goal, user.id), id = randomUUID(), { execution } = this.deps.prompts;
        const signIn = !!this.deps.routes.actingUserDefault && !(await this.organization(goal.organizationId)).personal;
        await this.deps.store.createWorkspace({ id, organizationId: goal.organizationId, creatorUserId: user.id, name: wanted.name ?? "Trial", repository, branch: `zeros/trial-${id}`,
          baseBranch: wanted.baseBranch ?? "main", computerBuildId: null, initialPrompt: prompt,
          within: { before: async tx => { await admit(tx); if (signIn) await execution?.deps.logins.forWorkspace(id, user.id, agentId.data, undefined, tx, { org_id: goal.organizationId, creator_user_id: user.id }); }, after: last } });
      } else await this.operations.create(user.id, { ...goal, ...(wanted.name && { name: wanted.name }), ...(wanted.baseBranch && { baseBranch: wanted.baseBranch }) }, {
        key: `agent-handover:${handoverId}`, requestHash: digest, initialPrompt: prompt, within: { before: admit, after: last },
        receiptDocument: ({ id }) => ({ workspace: { id } }), document: ({ id }) => ({ workspace: { id } }) });
      return goal.organizationId;
    } catch (error) {
      if (error instanceof Rehearsed) return place?.organizationId ?? repositoryOf((to as { projectId: string }).projectId)!.organizationId;
      throw error;
    }
  }

  private async organization(id: string) {
    return (await this.read<{ id: string; name: string; personal: boolean; own_projects: boolean }>("SELECT id,name,is_personal AS personal,cloud_personal_projects_allowed AS own_projects FROM organizations WHERE id=$1", [id])).rows[0]!;
  }

  /** The repository's name, where this person may start work from it by what the database knows. */
  private async repository({ organizationId, projectId, repository }: NonNullable<ReturnType<typeof repositoryOf>>, userId: string): Promise<string> {
    const { computers, projects } = this.deps.routes;
    await computers.requireMember(organizationId, userId);
    if (!projects) { if (repository) return repository; throw new Refused("no-access"); }
    const project = projectId ? await projects.get(organizationId, userId, projectId) : await projects.forRepository(organizationId, userId, repository!);
    if (!project) throw new HttpError(409, "repository_not_in_project", "Add this repository to a project first.");
    if (project.level === "personal" && !(await this.organization(organizationId)).own_projects) throw new HttpError(409, "project_unavailable", "This project is no longer available to you in the cloud.");
    return project.repositories[0]!.repository;
  }

  /** Only a workspace this person made. One of somebody else's runs on that person's sign-in. */
  private async own(id: string, userId: string, fresh: boolean) {
    const found = uuid.safeParse(id).success ? await this.deps.store.promptContext(id, userId).catch(error => {
      if (error instanceof HttpError && [403, 404].includes(error.status)) return null;
      throw error;
    }) : null;
    if (!found) throw new Refused(fresh ? "no-access" : "no-chat");
    return found.workspace;
  }

  private async agentOf(workspaceId: string, chatId: string) {
    const row = (await this.read<{ row: { agentId?: unknown; model?: unknown; effort?: unknown } }>(
      "SELECT row FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$2 AND deleted_at IS NULL", [workspaceId, chatId])).rows[0]?.row;
    if (!row) throw new Refused("no-chat");
    const text = (value: unknown) => typeof value === "string" && value ? value : null;
    return { provider: row.agentId, model: text(row.model), effort: text(row.effort) };
  }

  /** The shared rule's bounds, by what is true now and in the transaction that begins it. */
  private async admit(tx: Tx, user: AuthedUser, { handOns, personAt }: AgentHandover, chain: AgentChain, workspaceId: string | null, chatId: string): Promise<void> {
    if (user.authentication && !await securityStreamAuthority(tx, user)) throw new HttpError(401, "session_revoked", "Authentication is no longer current");
    await requireMayConnect(tx, user.id);
    // Where the work began is the app's word. In Cloud it has to be a chat in which this person wrote.
    if ("chatId" in chain && !(await tx.query(`SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2 AND creator_user_id=$3
      AND (sender_credential_kind IS NULL OR sender_credential_kind='api_key') LIMIT 1`, [chain.workspaceId, chain.chatId, user.id])).rowCount) throw new Refused("no-chat");
    const { minutes, arrived, working } = (await tx.query<{ minutes: number; arrived: number; working: boolean }>(`SELECT
        greatest(0,floor(extract(epoch FROM statement_timestamp()-to_timestamp($2::float8/1000))/60))::int AS minutes,
        (SELECT count(*)::int FROM (SELECT 1 FROM cloud_v2_prompt_outbox WHERE creator_user_id=$1 AND sender_credential_kind='agent_handover'
          AND created_at>statement_timestamp()-interval '1 hour' LIMIT $3) recent) AS arrived,
        EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p JOIN cloud_v2_prompt_chats q USING(workspace_id,chat_id) WHERE p.workspace_id=$4 AND p.chat_id=$5
          AND p.epoch=q.epoch AND p.state IN ('queued','inboxed','dispatching','accepted')) AS working`, [user.id, personAt, AGENT_MESSAGES_PER_HOUR, workspaceId, chatId])).rows[0]!;
    if (handOns > agentHandOnsAllowed(minutes)) throw new Refused("without-person");
    if (arrived >= AGENT_MESSAGES_PER_HOUR) throw new Refused("too-many");
    const own = "chatId" in chain && chain.workspaceId === workspaceId && chain.chatId === chatId;
    if (!working && !own && await chainWorking(tx, chain) >= AGENT_CHAIN_LIMITS.running) throw new Refused("busy");
  }

  /**
   * Ends the chat's work for the agent that handed it over, unless a person has written there since, or their own message still
   * waits or runs: then it is theirs. Where nothing works any more, nor waits for work it handed on, nothing changes, as on a computer (HostAdapter.stopHandover).
   */
  async stop(user: AuthedUser, id: string, { within = null, computer = null }: Asker = {}): Promise<{ result: "ended" | "person-since" | "over" }> {
    const row = (await this.read<{ workspace_id: string; chat_id: string; sequence: string; epoch: string }>(
      `SELECT p.workspace_id,p.chat_id,p.sequence::text,c.epoch::text FROM cloud_v2_prompt_outbox p JOIN cloud_v2_prompt_chats c USING(workspace_id,chat_id) JOIN cloud_v2_workspaces w ON w.id=p.workspace_id
        WHERE p.sender_credential_kind='agent_handover' AND p.sender_credential_id=$1 AND p.creator_user_id=$2 AND ($3::uuid IS NULL OR w.org_id=$3) AND ($4::uuid IS NULL OR p.sender_computer_id=$4)`, [id, user.id, within, computer])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "That work isn't here.");
    try {
      await this.deps.prompts.stop(row.workspace_id, user.id, row.chat_id, row.epoch, user, "agent", async tx => {
        const works = "state IN ('queued','inboxed','dispatching','accepted') AND NOT cancel_requested";
        const { rows: [now] } = await tx.query<{ works: boolean; theirs: boolean }>(`SELECT
            EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2 AND ${works}) AS works,
            EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2 AND sender_credential_kind IS NULL AND created_by_session_id IS NULL
              AND (sequence>$3 OR ${works})) AS theirs`, [row.workspace_id, row.chat_id, row.sequence]);
        if (!now!.works && !(await resultsOutstanding(tx, row.workspace_id, row.chat_id)).waits) throw new LeftAlone("over");
        if (now!.theirs) throw new LeftAlone("person-since");
      });
      return { result: "ended" };
    } catch (error) {
      if (error instanceof LeftAlone) return { result: error.result };
      throw error;
    }
  }
}
/** As the outbox keeps it for a message that carries work handed over. */
export const handoverHash = (digest: string) => createHash("sha256").update(JSON.stringify(["agent-handover-v1", digest])).digest("hex");

const TakeSchema = z.strictObject({ handover: AgentHandoverSchema, agreed: z.boolean(), organization: uuid.optional() });
export function createCloudAgentHandoverRoutes(handovers: CloudAgentHandovers): Hono {
  const app = new Hono(), path = "/v1/cloud-v2/agent-handovers";
  app.use(`${path}/*`, async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  app.post(path, bodyLimit({ maxSize: 128 * 1024, onError: c => c.json({ error: { code: "payload_too_large" } }, 413) }), async c => {
    const parsed = TakeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid agent handover");
    c.header("Cache-Control", "no-store");
    return c.json(await handovers.take(c.get("user"), parsed.data.handover, parsed.data.agreed, { within: parsed.data.organization, begin: c.req.query("begin") === "1", always: c.req.query("always") === "1" }));
  });
  app.put(`${path}/always`, bodyLimit({ maxSize: 32 * 1024 }), async c => {
    const parsed = z.strictObject({ projects: z.array(z.string().min(1).max(256)).max(200) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid projects");
    await handovers.choose(c.get("user"), parsed.data.projects);
    return c.json({ saved: true });
  });
  app.post(`${path}/:id/stop`, async c => {
    const id = uuid.safeParse(c.req.param("id"));
    if (!id.success) throw new HttpError(404, "not_found", "That work isn't here.");
    return c.json(await handovers.stop(c.get("user"), id.data, askerOf(apiInput(AskerSchema, c.req.query()))));
  });
  return app;
}
