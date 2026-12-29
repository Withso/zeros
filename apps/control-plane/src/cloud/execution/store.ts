import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "../../auth.js";
import { withSystemStatement, withSystemTx, type Tx } from "../../db.js";
import { sql, SqlFragment } from "../../sql-fragment.js";
import { HttpError } from "../../authz.js";
import { CLOUD_RECOVERY_TURN_HOLD, assertRecoveryTurnReady } from "../recovery-state.js";
import type { CloudAgentCredentialKeys, CloudAgentCredentialMaterial } from "../../agent-credentials/agent-credential-envelope.js";
import { CloudV2TurnLeaseSchema, CloudV2BootstrapLeaseSchema, CloudV2TerminalLeaseSchema, CloudV2ClientLeaseSchema, type CloudV2Agent, type CloudV2ContextReason, type CloudV2ControlFrame, type RuntimeMcpServer } from "../contract.js";
import type { CloudWorkspaceEnvironment } from "../environment-contract.js";
import type { CloudV2Prompt, CloudV2PromptState } from "../prompt-contract.js";
import { hashCloudV2Token } from "../tokens.js";
import { CLOUD_V2_LIVE_ACCESS } from "../workspace-access.js";
import { cloudV2WorkspaceFromRow } from "../store.js";
import { actorBusy, actorChanged, executionUnavailable, executionWorkerRequired, ExecutionInactive, memberAccessRevoked, AgentLoginRequired, ExecutionContextRevoked, ExecutionContextEnded } from "./errors.js";
import { assertExecutionIntent, CloudExecutionAuthority, type ExecutionAdmission, type ExecutionIntentAuthority } from "./authority.js";
import { CloudExecutionLogins, type ExecutionSelection } from "./logins.js";
import { CloudExecutionClients } from "./clients.js";
import { CLEAN_EXECUTION_BOOT, CloudExecutionBoots } from "./boots.js";
import { CloudExecutionMaintenance } from "./maintenance.js";
import { CloudExecutionSync } from "./sync.js";
import { executionContextAuthority, matchesExecutionSignature, type VersionedExecutionAuthority } from "./signatures.js";
import { openExecution, sealExecution } from "./envelope.js";
import { mcpEditableServers } from "../../mcp/editable.js";
import { withMcpAccountNames } from "../../mcp/accounts.js";
import type { ExecutionAuthorizationCache } from "./authorization-cache.js";
import { EXECUTION_MINIMUM_LIFETIME_MS, assertExecutionLifetime, withExecutionLifetimeRetry } from "./lifetime.js";
import { backgroundTurnCurrentSql, backgroundTurnHasForegroundSql, reusableBackgroundPromptSql, revokeStaleBackgroundTurns } from "./background-turn.js";

export { EXECUTION_LEASE_MS } from "./lifetime.js";
export const BOOTSTRAP_MINIMUM_LIFETIME_MS = EXECUTION_MINIMUM_LIFETIME_MS;
export type ExecutionWorker = { token: string; bootId: string };
export type ExecutionWorkspace = { id: string; org_id: string; creator_user_id: string | null; repository: string; state: string;
  recovery_held?: boolean;
  access_epoch: string; stop_generation: string; worker_boot_id: string; worker_token_hash: Buffer; execution_mode: string;
  acting_user_boot_ids: string[]; execution_initiator_user_id: string | null; execution_intent_id: string | null; api_access: boolean };
export type ExecutionContext = { id: string; workspace_id: string; org_id: string; user_id: string | null; kind: "turn" | "terminal" | "client" | "bootstrap";
  chat_id: string | null; user_message_id: string | null; dispatch_id: string | null; generation: string | null; chat_epoch: string | null;
  client_id: string | null; terminal_id: string | null; request_id: string | null; operation: string | null; parent_context_id: string | null;
  client_token_expires_at: Date | null; request_fingerprint: Buffer | null;
  sync_device_id: string | null; sync_registration_id: string | null; sync_instance_id: string | null; sync_connected_at: Date | null;
  provider_session_id: string | null; access_epoch: string; stop_generation: string; worker_boot_id: string; worker_token_hash: Buffer;
  authority: VersionedExecutionAuthority & { signature: string }; source_fingerprint: string | null; agent: CloudV2Agent | null; selection: ExecutionSelection | null;
  state: "active" | "revoked" | "retired"; reason: CloudV2ContextReason | null; expires_at: Date; material: unknown; bootstrap_material_issued: boolean | null;
  /** D86 (0315): the turn's account per MCP server; null for a turn sealed before. */
  mcp_accounts?: Record<string, string> | null;
  retirement_id: string | null; retirement_hash: Buffer | null; environment_version_id: string | null; mcp_fingerprint: string | null; intent_id: string | null;
  sender_device_id: string | null; sender_registration_id: string | null; sender_binding_generation: string | null;
  sender_ended_at?: Date | null };
/** A started turn (its material issued) that a different payer funds survives its sender's access loss (0254). */
export const senderContinuable = (row: ExecutionContext) => row.kind === "turn" && row.material !== null && row.material !== undefined &&
  row.selection?.version === 2 && row.user_id !== null && row.selection.payer.userId !== row.user_id;
/** One-way: once the sender's access ended, the turn answers to its pinned payer and nothing sender-scoped is issued. */
export const senderEnded = (row: ExecutionContext) => row.kind === "turn" && row.sender_ended_at != null && row.selection?.version === 2;
export const continuationPrincipal = (row: ExecutionContext) => senderEnded(row) ? row.selection!.payer!.userId : row.user_id;
const senderAccessEnded = () => new HttpError(403, "github_cloud_access_denied", "The person who sent this message no longer has access");
export type PromptExecutionAdmission = ExecutionAdmission & { agent: CloudV2Agent; selection: ExecutionSelection | null; parentContextId?: string };
type Config = Extract<CloudV2ControlFrame, { t: "config" }>;
/** `mcpAccounts`: the account each of `mcpServers` signs in with, by server ID; a server absent from it uses the Default
 * account. Kept with the turn in its own column (mcp_accounts), never in the sealed material a replica re-issues as the
 * lease, and never sent to the worker: the turn keeps these accounts (D86). */
type Material = { gitIdentity: Config["gitIdentity"]; environment?: CloudWorkspaceEnvironment; mcpServers?: RuntimeMcpServer[]; mcpAccounts?: Record<string, string> };
export type ExecutionDeps = {
  authority: CloudExecutionAuthority; logins: CloudExecutionLogins; keys: CloudAgentCredentialKeys; apiUrl: string; proxyBase: string;
  material(context: ExecutionContext, check: (tx?: Tx) => Promise<void>, transaction?: Tx): Promise<Material>;
  agentConfig(logins: Partial<Record<CloudV2Agent, CloudAgentCredentialMaterial>>, base: string,
    proxy: () => Promise<{ token: string; expiresAt: number }>): Promise<Config["agents"]>;
  /** `repository`: one of the workspace's repositories (workspace-repositories-v1); the first without one. */
  githubToken?(context: ExecutionContext, check: (tx?: Tx) => Promise<void>, purpose: "git" | "gh", failedTokenSha256?: string, repository?: string): Promise<{ token: string; expiresAt: number }>;
  /** `startedWith`: the IDs of the servers the turn's material delivered. `account`: the account the turn started with for
   * this server, null for the Default; undefined for a turn sealed before accounts were (it uses the current account). */
  mcpAuthorization?(context: ExecutionContext, check: (tx?: Tx) => Promise<void>, id: string, force: boolean,
    startedWith: ReadonlySet<string>, account?: string | null): Promise<{ headers: Record<string, string>; expiresAt?: number }>;
  /** Always allow (mcp-always-allow-v1): McpStore.allowTool as the context's person. */
  mcpAlwaysAllow?(context: ExecutionContext, id: string, input: { tool: string; readOnly?: boolean }): Promise<{ revision: number }>;
  /** agent-handovers-v1: whether this person has a computer that their agents may hand work to. */
  handsOver?(tx: Tx, workspaceId: string, userId: string): Promise<boolean>;
};
type PromptRow = { user_message_id: string; chat_id: string; creator_user_id: string; sequence: string; epoch: string; access_epoch: string;
  state: CloudV2PromptState; cancel_requested: boolean; payload: CloudV2Prompt | null; delivery_id: string; dispatch_id: string | null;
  worker_boot_id: string; execution_context_id: string | null; execution_parent_context_id: string | null;
  sender_device_id: string | null; sender_registration_id: string | null; sender_binding_generation: string | null };
/** acknowledges: the worker advertised prompt-begin-ack-v1, so its begin also acknowledges a queued delivery of its own. */
type BeginInput = { userMessageId: string; deliveryId: string; dispatchId: string; reuseContextId?: string; acknowledges?: boolean };
const linkedMode = (row: PromptRow) => row.payload?.mode === "steer" ? "steer" as const : "follow-up" as const;
const sameSenderBinding = (context: ExecutionContext, prompt: PromptRow) => context.sender_device_id === prompt.sender_device_id &&
  context.sender_registration_id === prompt.sender_registration_id && context.sender_binding_generation === prompt.sender_binding_generation;
const pending = (state: string) => ["queued", "inboxed", "dispatching", "accepted"].includes(state);
const notify = (tx: Tx, id: string) => tx.query("SELECT pg_notify('zeros_cloud_v2_prompts',$1)", [id]);
const envelopeBinding = (row: ExecutionContext, kind = "material") => ({ id: row.id, workspaceId: row.workspace_id, organizationId: row.org_id, userId: row.user_id!, kind });

function tokenDeadline(context: ExecutionContext & { plan_boundary: Date | null }): number {
  return Math.min(context.expires_at.getTime(), context.client_token_expires_at?.getTime() ?? Infinity, context.plan_boundary?.getTime() ?? Infinity);
}

export type CachedTokenContext = { readonly expiresAt: number; readonly context: Readonly<Omit<ExecutionContext, "material"> & { token_id: string }>; readonly proof: ExecutionAdmission };

export class CloudExecutionContexts {
  readonly clients = new CloudExecutionClients(this);
  readonly boots = new CloudExecutionBoots(this);
  readonly maintenance = new CloudExecutionMaintenance(this);
  readonly sync = new CloudExecutionSync(this);
  /** Repeated token checks (proxy, workspace API tokens) may be served from memory; see authorization-cache.ts. */
  authorizations?: ExecutionAuthorizationCache<CachedTokenContext>;
  constructor(readonly pool: pg.Pool, readonly deps: ExecutionDeps) {}

  /** viewer: a personal project's workspace is its member's alone, so for anyone else it is never active and their
   * requests take the path an unknown id takes, answering as one. */
  async active(id: string, transaction?: Tx, viewer?: string): Promise<boolean> {
    const result = transaction
      ? await transaction.query(`SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 AND execution_mode='active'
          AND ($2::uuid IS NULL OR private_owner_user_id IS NULL OR private_owner_user_id=$2)`, [id, viewer ?? null])
      : await withSystemStatement(this.pool, sql`SELECT 1 FROM cloud_v2_workspaces WHERE id=${SqlFragment.uuid(id.toLowerCase())} AND execution_mode='active'${viewer
        ? sql` AND (private_owner_user_id IS NULL OR private_owner_user_id=${SqlFragment.uuid(viewer.toLowerCase())})` : sql``}`);
    return result.rowCount === 1;
  }

  async workspace(id: string, userId: string, user?: AuthedUser, transaction?: Tx) {
    const read = async (tx: Tx) => {
      const proof = await this.deps.authority.admit(id, userId, { user, transaction: tx });
      const row = (await tx.query<Parameters<typeof cloudV2WorkspaceFromRow>[0]>("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
      if (!row) throw actorChanged();
      await this.deps.authority.assert(proof, tx);
      return { workspace: cloudV2WorkspaceFromRow(row), proof };
    };
    return transaction ? read(transaction) : withSystemTx(this.pool, read);
  }

  async connectionWorkspace(id: string, user: AuthedUser) {
    return withSystemTx(this.pool, async tx => {
      if (!await this.active(id, tx, user.id)) return undefined;
      return this.workspace(id, user.id, user, tx);
    });
  }

  async authorizedContext(identity: ExecutionWorker, id: string | undefined, kinds?: readonly ExecutionContext["kind"][]) {
    if (!id) throw actorChanged();
    const context = await withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx, identity), row = await this.context(tx, id, workspace.id);
      if (kinds && !kinds.includes(row.kind)) throw actorChanged();
      return row;
    });
    const proof = await this.admission(context);
    const check = async (tx?: Tx) => { await (tx ? this.assertContext(tx, context, proof) : withSystemTx(this.pool, value => this.assertContext(value, context, proof))); };
    return { context, proof, check };
  }

  /** The context a worker-initiated GitHub action acts in, and so whose GitHub it uses: the sender's, never the payer's. */
  private async githubContext(identity: ExecutionWorker, id: string | undefined) {
    const authorized = await this.authorizedContext(identity, id);
    const { context } = authorized;
    if (context.kind === "client" && !context.operation) throw actorChanged();
    if (context.kind === "bootstrap" && context.material === null) throw actorChanged();
    // The payer keeps a started turn running, never the sender's GitHub.
    if (senderEnded(context)) throw senderAccessEnded();
    return authorized;
  }

  /** The person a worker-initiated GitHub action in this context acts as (the PR its agent created is verified as them). */
  async githubActor(identity: ExecutionWorker, id: string | undefined): Promise<string> {
    const { context, check } = await this.githubContext(identity, id);
    if (!context.user_id) throw actorChanged();
    await check();
    return context.user_id;
  }

  async githubToken(identity: ExecutionWorker, id: string | undefined, purpose: "git" | "gh", failedTokenSha256?: string, repository?: string) {
    const { context, check } = await this.githubContext(identity, id);
    if (!this.deps.githubToken) throw actorChanged();
    try {
      const result = repository ? await this.deps.githubToken(context, check, purpose, failedTokenSha256, repository)
        : await this.deps.githubToken(context, check, purpose, failedTokenSha256);
      await check();
      return { ...result, expiresAt: Math.min(result.expiresAt, context.expires_at.getTime()) };
    } catch (error) { await check(); throw error; }
  }

  async mcpAuthorization(identity: ExecutionWorker, contextId: string | undefined, id: string, force: boolean) {
    const { context, check } = await this.authorizedContext(identity, contextId, ["turn"]);
    if (senderEnded(context)) throw new HttpError(403, "mcp_access_denied", "The person who sent this message no longer has access");
    const material = context.material ? openExecution(context.material, envelopeBinding(context), this.deps.keys) as Pick<Material, "mcpServers"> : null;
    if (!material?.mcpServers?.some(server => server.id === id) || !this.deps.mcpAuthorization) throw actorChanged();
    const startedWith = new Set(material.mcpServers.map(server => server.id));
    const accounts = context.mcp_accounts;
    const account = accounts ? Object.hasOwn(accounts, id) ? accounts[id]! : null : undefined;
    try { const result = await this.deps.mcpAuthorization(context, check, id, force, startedWith, account); await check(); return result; }
    catch (error) { await check(); throw error; }
  }

  /** Always allow from a turn's Ask card (mcp-always-allow-v1): one tool of one of the turn's servers to Allow, as the
   * turn's person, who must still be able to change that server's rules (McpStore.allowTool checks, as the
   * organization route does). Only a turn's own servers, and never after its sender's access ended. */
  async mcpAlwaysAllow(identity: ExecutionWorker, contextId: string | undefined, id: string, input: { tool: string; readOnly?: boolean }) {
    const { context, check } = await this.authorizedContext(identity, contextId, ["turn"]);
    if (senderEnded(context)) throw new HttpError(403, "mcp_access_denied", "The person who sent this message no longer has access");
    const material = context.material ? openExecution(context.material, envelopeBinding(context), this.deps.keys) as Pick<Material, "mcpServers"> : null;
    if (!material?.mcpServers?.some(server => server.id === id) || !this.deps.mcpAlwaysAllow) throw actorChanged();
    await check();
    // The save loosens one rule and so ends no running turn (0331); its answer is the server's new revision.
    const { revision } = await this.deps.mcpAlwaysAllow(context, id, input);
    return { revision };
  }

  /** Without a transaction, the check is one read-only transaction (statements-2): the token, the admission snapshot, the
   * login and the final context fence. Any refusal replays the standalone path below, which alone may end a clock-cut
   * sender or move the turn to its payer, so refusal codes and those writes are unchanged. */
  async tokenContext(kind: "api" | "proxy", value: { token: string } | { id: string }, transaction?: Tx) {
    if (transaction) return { ...await this.tokenContextIn(kind, value, transaction), login: undefined };
    try { return await withSystemTx(this.pool, tx => this.tokenContextOnce(kind, value, tx)); }
    catch (error) { if (!(error instanceof HttpError)) throw error; }
    return { ...await this.tokenContextIn(kind, value), login: undefined };
  }

  /** tokenContext for a repeated check of one token, without a caller's transaction. Never returns login material. */
  async cachedTokenContext(kind: "api" | "proxy", value: { token: string } | { id: string }): Promise<CachedTokenContext> {
    const load = async () => {
      const { context: live, proof } = await this.tokenContext(kind, value);
      const { material: _material, plan_boundary: _boundary, ...context } = live;
      const payer = context.selection?.version === 2 ? context.selection.payer.userId : undefined;
      const expiresAt = tokenDeadline(live);
      return { value: Object.freeze({ context: Object.freeze(context), proof: Object.freeze(proof), expiresAt }),
        scopes: { workspaceId: context.workspace_id, organizationId: context.org_id, userIds: [context.user_id, payer].filter((id): id is string => !!id) },
        expiresAt };
    };
    if (!this.authorizations) return (await load()).value;
    const key = `${kind}:${"token" in value ? hashCloudV2Token(value.token).toString("hex") : `id:${value.id}`}`;
    return this.authorizations.get(key, load);
  }

  private async tokenContextOnce(kind: "api" | "proxy", value: { token: string } | { id: string }, tx: Tx) {
    const context = await this.tokenRow(kind, value, tx);
    if (!context.user_id || context.state !== "active" || context.expires_at.getTime() <= Date.now()) throw actorChanged();
    const proof = await this.deps.authority.admit(context.workspace_id, continuationPrincipal(context)!, { continuation: true, minimumSourceMs: 0, transaction: tx });
    if (kind === "api" && senderEnded(context)) throw actorChanged();
    const login = context.agent && context.selection ? await this.deps.logins.select(context.org_id, context.user_id, context.agent, context.selection, tx) : undefined;
    await this.assertContext(tx, context, proof);
    return { context, proof, login };
  }

  private async tokenRow(kind: "api" | "proxy", value: { token: string } | { id: string }, tx: Tx) {
    const result = await tx.query<ExecutionContext & { token_id: string; plan_boundary: Date | null }>(
      `SELECT c.*,t.id AS token_id,organization_plan_next_boundary(c.org_id) AS plan_boundary FROM cloud_v2_execution_tokens t
        JOIN cloud_v2_execution_contexts c ON c.id=t.context_id AND c.workspace_id=t.workspace_id
        JOIN cloud_v2_workspaces w ON w.id=c.workspace_id
        WHERE t.kind=$1 AND ($2::bytea IS NULL OR t.token_hash=$2) AND ($3::uuid IS NULL OR t.id=$3)
          AND c.state='active' AND c.expires_at>clock_timestamp() AND w.execution_mode='active'
          AND w.state IN ('creating','starting','running') AND w.archived_at IS NULL
          AND c.access_epoch=w.access_epoch AND c.stop_generation=w.stop_generation AND c.worker_boot_id=w.worker_boot_id
          AND c.worker_token_hash=w.worker_token_hash AND c.worker_boot_id=ANY(w.acting_user_boot_ids) AND ${CLOUD_V2_LIVE_ACCESS}
          AND ($1<>'api' OR (c.sender_ended_at IS NULL AND w.api_access AND coalesce((SELECT workspace_api_access FROM cloud_api_access_settings
            WHERE org_id=c.org_id AND user_id=c.user_id),true)))`, [kind, "token" in value ? hashCloudV2Token(value.token) : null, "id" in value ? value.id : null]);
    const context = result.rows[0];
    if (!context) throw new HttpError(401, "unauthorized", "Execution credential expired or was revoked");
    return context;
  }

  private async tokenContextIn(kind: "api" | "proxy", value: { token: string } | { id: string }, transaction?: Tx) {
    const read = (tx: Tx) => this.tokenRow(kind, value, tx);
    const context = transaction ? await read(transaction) : await withSystemTx(this.pool, read);
    try {
      const proof = await this.admission(context);
      // Admission may have just moved the turn to its payer: the sender's API token ends with their access.
      if (kind === "api" && senderEnded(context)) throw actorChanged();
      if (context.agent && context.selection) await this.deps.logins.select(context.org_id, context.user_id!, context.agent, context.selection, transaction);
      if (transaction) await this.assertContext(transaction, context, proof);
      else await withSystemTx(this.pool, tx => this.assertContext(tx, context, proof));
      return { context, proof };
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) throw new HttpError(401, "unauthorized", "Execution credential expired or was revoked");
      throw error;
    }
  }

  /** `checkedAt` (performance.now()) is when the last check this call made started; proxy.ts covers its window from it.
   * `verified` runs once the token itself is verified, before any login read or renewal. */
  async proxyAccess(token: string, verified?: (workspaceId: string) => void) {
    let checkedAt = performance.now();
    const first = await this.tokenContext("proxy", { token });
    let context: ExecutionContext = first.context;
    let expiresAt = tokenDeadline(first.context);
    if (context.kind !== "turn" || context.agent !== "codex" || !context.selection) throw actorChanged();
    verified?.(context.workspace_id);
    const selected = () => this.deps.logins.select(context.org_id, context.user_id!, "codex", context.selection!);
    const check = async () => {
      const started = performance.now(), current = await this.cachedTokenContext("proxy", { token });
      if (current.context.id !== context.id) throw actorChanged();
      context = { ...current.context, material: context.material };
      checkedAt = started;
      expiresAt = current.expiresAt;
      return expiresAt;
    };
    // The one-transaction check read the login before its final fence; only the replayed path needs the two reads.
    let login = first.login?.material;
    if (!login) { login = (await selected()).material; await check(); }
    const renew = async () => {
      await this.deps.logins.refreshCodex(context.org_id, context.user_id!, context.selection!, check);
      const renewed = (await selected()).material;
      await check();
      return renewed;
    };
    if (login.kind === "codex-chatgpt" && login.expiresAt * 1000 <= Date.now() + 300_000) login = await renew();
    if (login.kind === "codex-chatgpt" && login.expiresAt * 1000 <= Date.now() + 30_000)
      throw new AgentLoginRequired("codex", context.selection.version === 2 && context.selection.payer.userId !== context.user_id ? "creator" : "self");
    /** renew: the vault's single-use refresh of the pinned selection, fenced like the first read. */
    return { login, check, checkedAt, expiresAt, renew, workspaceId: context.workspace_id };
  }

  async assertToken(tx: Tx, tokenId: string, contextId: string, kind: "api" | "proxy", proof: ExecutionAdmission) {
    try {
      const found = await tx.query(`SELECT 1 FROM cloud_v2_execution_tokens t JOIN cloud_v2_workspaces w ON w.id=t.workspace_id
        WHERE t.id=$1 AND t.context_id=$2 AND t.kind=$3 AND w.execution_mode='active' AND w.state IN ('creating','starting','running')
          AND w.archived_at IS NULL AND ($3<>'api' OR (w.api_access AND coalesce((SELECT workspace_api_access FROM cloud_api_access_settings
            WHERE org_id=w.org_id AND user_id=$4),true)))`, [tokenId, contextId, kind, proof.person.userId]);
      if (!found.rowCount) throw actorChanged();
      const context = await this.context(tx, contextId, proof.person.workspaceId);
      if (kind === "api" && senderEnded(context)) throw actorChanged();
      await this.assertContext(tx, context, proof);
      if (context.agent && context.selection) await this.deps.logins.select(context.org_id, context.user_id!, context.agent, context.selection, tx);
      await this.assertContext(tx, context, proof);
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) throw new HttpError(401, "unauthorized", "Execution credential expired or was revoked");
      throw error;
    }
  }

  /** inactive: a workspace outside active execution mode throws ExecutionInactive (begin's route falls back to the outbox). */
  async worker(tx: Tx, identity: ExecutionWorker, lock = false, cleanup = false, inactive = false): Promise<ExecutionWorkspace> {
    const read = () => tx.query<ExecutionWorkspace & { clean: boolean }>(`SELECT w.id,w.org_id,w.creator_user_id,w.repository,w.state,w.access_epoch::text,w.stop_generation::text,
        w.worker_boot_id,w.worker_token_hash,w.execution_mode,w.acting_user_boot_ids,w.execution_initiator_user_id,w.execution_intent_id,w.api_access,
        (${CLOUD_RECOVERY_TURN_HOLD}) AS recovery_held,${cleanup ? "true" : CLEAN_EXECUTION_BOOT} AS clean
      FROM cloud_v2_workspaces w WHERE worker_token_hash=$1 AND worker_boot_id=$2
        AND state IN ('creating','starting','running','stopping') AND ${CLOUD_V2_LIVE_ACCESS} ${lock ? "FOR UPDATE OF w" : ""}`,
      [hashCloudV2Token(identity.token), identity.bootId]);
    let row = (await read()).rows[0];
    if (lock) row = (await read()).rows[0];
    if (!row) throw new HttpError(401, "worker_unauthorized", "Worker authorization is no longer current");
    if (inactive && row.execution_mode !== "active") throw new ExecutionInactive();
    if (row.execution_mode !== "active" || !row.acting_user_boot_ids.includes(identity.bootId)) throw executionWorkerRequired();
    if (!cleanup && row.state === "stopping") throw new HttpError(409, "workspace_stopping", "The workspace is stopping");
    if (!row.clean) throw actorBusy("boot_not_clean", row.id);
    return row;
  }

  async advertise(identity: ExecutionWorker, capable: boolean) {
    return withSystemTx(this.pool, async tx => {
      const result = await tx.query(`UPDATE cloud_v2_workspaces w SET acting_user_boot_ids=CASE WHEN $3 THEN ARRAY[$2::uuid] ELSE '{}'::uuid[] END
        WHERE worker_token_hash=$1 AND worker_boot_id=$2 AND ${CLOUD_V2_LIVE_ACCESS} RETURNING execution_mode`, [hashCloudV2Token(identity.token), identity.bootId, capable]);
      if (!result.rowCount) throw actorChanged();
      if (result.rows[0].execution_mode === "active" && !capable) throw executionWorkerRequired();
    });
  }

  /** send: a person's request answers chat_agent_mismatch; the worker's begin keeps actor_changed, which it settles on. */
  private async agent(tx: Tx, id: string, chatId: string, requested: CloudV2Agent, caller: "send" | "begin" = "send"): Promise<CloudV2Agent> {
    const row = (await tx.query<{ agent: string | null; deleted_at: Date | null }>(
      "SELECT row->>'agentId' AS agent,deleted_at FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$2", [id, chatId])).rows[0];
    if (row?.deleted_at) throw new HttpError(409, "conversation_deleted", "This conversation was deleted");
    // A conversation keeps the agent it was created with; say so instead of the generic actor_changed.
    if (row?.agent && row.agent !== requested)
      throw caller === "send" ? new HttpError(409, "chat_agent_mismatch", "This conversation uses a different agent") : actorChanged();
    return requested;
  }

  /** One transaction for every admission read (each statement still sees the latest commits): the enqueue's own when
   * given, ahead of its workspace lock (these reads take no locks). The enqueue transaction asserts again before it writes. */
  async preflightPrompt(id: string, userId: string, input: CloudV2Prompt, user?: AuthedUser, transaction?: Tx): Promise<PromptExecutionAdmission | undefined> {
    const read = async (tx: Tx): Promise<PromptExecutionAdmission | undefined> => {
      if (!await this.active(id, tx)) return undefined;
      const proof = await this.deps.authority.admit(id, userId, { user, transaction: tx });
      const agent = await this.agent(tx, id, input.chatId, input.agentId);
      const existing = await tx.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2 AND creator_user_id=$3", [id, input.userMessageId, userId]);
      let parent: ExecutionContext | undefined;
      if (!existing.rowCount && input.mode === "steer") {
        parent = (await tx.query<ExecutionContext>(`SELECT c.* FROM cloud_v2_prompt_chats chat JOIN cloud_v2_execution_contexts c
          ON c.id=chat.active_context_id AND c.workspace_id=chat.workspace_id WHERE chat.workspace_id=$1 AND chat.chat_id=$2
            AND c.user_id=$3 AND c.kind='turn' AND c.state='active' AND c.agent=$4 AND c.sender_ended_at IS NULL
            AND EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=c.workspace_id AND p.chat_id=c.chat_id
              AND p.execution_context_id=c.id AND p.state IN ('dispatching','accepted')
              AND (p.execution_parent_context_id IS NULL OR p.payload->>'mode' IS DISTINCT FROM 'steer'))`, [id, input.chatId, userId, agent])).rows[0];
        if (parent) await this.assertContext(tx, parent, proof);
      }
      const selection = existing.rowCount ? null : parent
        ? (await this.deps.logins.select(proof.person.organizationId, userId, agent, parent.selection!, tx)).selection
        : (await this.deps.logins.forWorkspace(id, userId, agent, undefined, tx)).selection;
      // No final assert here (statements-1): enqueue's transaction re-validates every output under the workspace lock
      // (assertPrompt) before it writes anything.
      return { ...proof, runBound: false, agent, selection, ...(parent ? { parentContextId: parent.id } : {}) };
    };
    return transaction ? read(transaction) : withSystemTx(this.pool, read);
  }

  async creationPrompt(tx: Tx, proof: ExecutionAdmission, input: Pick<CloudV2Prompt, "chatId" | "agentId">): Promise<PromptExecutionAdmission> {
    await this.deps.authority.assert(proof, tx);
    const agent = await this.agent(tx, proof.person.workspaceId, input.chatId, input.agentId);
    const { selection } = await this.deps.logins.forWorkspace(proof.person.workspaceId, proof.person.userId, agent, undefined, tx);
    await this.deps.authority.assert(proof, tx);
    return { ...proof, runBound: false, agent, selection };
  }

  /** The trailing assert is the fence; a leading one only failed earlier (statements-1). A refusal from the reads in
   * between first runs the assert, so a removed person still sees their own refusal rather than a login or agent one. */
  async assertPrompt(tx: Tx, proof: PromptExecutionAdmission, input: CloudV2Prompt) {
    try {
      await this.agent(tx, proof.person.workspaceId, input.chatId, input.agentId);
      if (proof.parentContextId) {
        await this.assertContext(tx, await this.context(tx, proof.parentContextId, proof.person.workspaceId), proof);
        await this.deps.logins.select(proof.person.organizationId, proof.person.userId, proof.agent, proof.selection!, tx);
      } else if (proof.selection) await this.deps.logins.forWorkspace(proof.person.workspaceId, proof.person.userId, proof.agent, proof.selection, tx);
    } catch (error) {
      if (error instanceof HttpError) await this.deps.authority.assert(proof, tx);
      throw error;
    }
    await this.deps.authority.assert(proof, tx);
  }

  private async prompt(tx: Tx, id: string, messageId: string): Promise<PromptRow> {
    const row = (await tx.query<PromptRow>("SELECT * FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2", [id, messageId])).rows[0];
    if (!row) throw new HttpError(404, "prompt_not_found", "Saved message not found");
    return row;
  }

  /** begin-lease-v1: a new turn's begin, then its lease in the same request. The lease reuses the context row begin just
   * inserted and begin's admission of its sender (the same principal a continuation would admit), so it skips its own setup read and
   * admission; its final transaction still re-checks worker, context, dispatch and authority, and material stays in its
   * own transaction. A new or retried turn qualifies; a steer leases as before. A lease that
   * cannot be issued now leaves the reply without one, and the worker leases on its own; `missed` names why (a closed
   * code) for the route's journal line. */
  async beginWithLease(identity: ExecutionWorker, input: BeginInput) {
    const prepared: { context?: ExecutionContext; proof?: ExecutionAdmission } = {};
    const begun = await this.begin(identity, input, prepared);
    if (!("dispatch" in begun) || !begun.dispatch || !prepared.context || !prepared.proof) return { reply: begun };
    try {
      const lease = await this.turnLease(identity, { chatId: prepared.context.chat_id!, userMessageId: input.userMessageId, dispatchId: input.dispatchId,
        generation: begun.actingUser.generation, contextId: begun.contextId }, { context: prepared.context, proof: prepared.proof });
      return { reply: { ...begun, lease } };
    } catch (error) {
      // begin has committed: any lease failure (a refusal, credentials not deliverable yet, a lost transaction) leaves
      // the reply without one, and the worker's own turn-lease meets the same condition with its usual handling.
      return { reply: begun, missed: { workspaceId: prepared.context.workspace_id, code: error instanceof HttpError ? error.code : "error" } };
    }
  }

  async begin(identity: ExecutionWorker, input: BeginInput,
    prepared?: { context?: ExecutionContext; proof?: ExecutionAdmission }) {
    return withExecutionLifetimeRetry(async () => {
      // One transaction (statements-1): the worker check, the prompt, the chat lock, the admission and the dispatch.
      // Revokers never take these locks; the final assert before COMMIT bounds what this transaction can miss, and
      // a later invalidation is applied by maintenance and the next begin's cancelQueued.
      const result = await withSystemTx(this.pool, async tx => {
        // Lock order users → workspace (concurrency.integration.test.ts): the sender's row first, found through the
        // worker's own credentials so nothing is read for a stranger.
        const sender = (await tx.query<{ id: string }>(`SELECT u.id FROM users u WHERE u.id=(SELECT p.creator_user_id
          FROM cloud_v2_prompt_outbox p JOIN cloud_v2_workspaces w ON w.id=p.workspace_id
          WHERE w.worker_token_hash=$1 AND w.worker_boot_id=$2 AND p.user_message_id=$3) FOR KEY SHARE OF u`,
        [hashCloudV2Token(identity.token), identity.bootId, input.userMessageId])).rows[0];
        // The route reads no worker session first: this locked read is the worker check (and the mode the route needs).
        const workspace = await this.worker(tx, identity, true, false, true);
        assertRecoveryTurnReady(workspace.recovery_held);
        await this.maintenance.cancelQueued(tx, workspace.id);
        const row = await this.prompt(tx, workspace.id, input.userMessageId);
        if (!pending(row.state)) return { dispatch: false as const, state: row.state };
        if (sender?.id !== row.creator_user_id) throw actorChanged();
        const chat = (await tx.query<{ epoch: string; acting_user_id: string | null; acting_generation: string; active_context_id: string | null }>(
          "SELECT epoch::text,acting_user_id,acting_generation::text,active_context_id FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2 FOR UPDATE", [workspace.id, row.chat_id])).rows[0];
        const proof = await this.deps.authority.admit(workspace.id, row.creator_user_id, { minimumSourceMs: EXECUTION_MINIMUM_LIFETIME_MS, transaction: tx });
        assertExecutionLifetime(proof.until);
        const agent = await this.agent(tx, workspace.id, row.chat_id, row.payload!.agentId, "begin");
        if (!chat || row.cancel_requested || row.epoch !== chat.epoch || row.access_epoch !== workspace.access_epoch || workspace.state !== "running")
          return { dispatch: false as const, state: "cancelled" as const };
        if (row.worker_boot_id !== identity.bootId || row.delivery_id !== input.deliveryId) throw new HttpError(409, "prompt_conflict", "This dispatch is no longer current");
        let late = false;
        if (row.dispatch_id) {
          const context = row.execution_context_id ? await this.context(tx, row.execution_context_id, workspace.id) : null;
          const mode = row.execution_parent_context_id === null ? "prompt" : linkedMode(row);
          // A begin that offers a context to reuse is a next turn's, even while the turn's own outcome is still on its way.
          late = !!context && mode === "steer" && row.state === "dispatching" &&
            (!!input.reuseContextId || context.state === "retired" || !await this.foreground(tx, context));
          if (!late) {
            if (row.dispatch_id !== input.dispatchId || !context) throw new HttpError(409, "prompt_conflict", "This dispatch is no longer current");
            if (mode === "follow-up" && (input.reuseContextId !== context.id || context.sender_ended_at || !sameSenderBinding(context, row))) throw actorChanged();
            await this.assertContext(tx, context, proof);
            // Only a new context's retry can carry lease material.
            if (prepared && mode === "prompt") { prepared.context = context; prepared.proof = proof; }
            return this.begun(context, row.state, mode, row.user_message_id);
          }
          // The turn ended without taking this steer (a worker never begins again what its agent may have read), so it runs as
          // the next turn: unlinked from the ended one, it is admitted below like any waiting message.
          await tx.query(`UPDATE cloud_v2_prompt_outbox SET dispatch_id=NULL,execution_context_id=NULL,execution_parent_context_id=NULL,begun_at=NULL
            WHERE workspace_id=$1 AND user_message_id=$2`, [workspace.id, row.user_message_id]);
        }
        if (!late && row.state !== "inboxed" && !(input.acknowledges && row.state === "queued"))
          throw new HttpError(409, "prompt_inbox_required", "Persist the message before dispatch");
        // Serialize reuse with authority polls before evaluating the queue and the context.
        let active = chat.active_context_id ? await this.context(tx, chat.active_context_id, workspace.id, input.reuseContextId === chat.active_context_id) : null;
        if (active?.state === "retired") {
          const parent = await this.prompt(tx, workspace.id, active.user_message_id!);
          if (pending(parent.state)) throw actorBusy("turn_retiring", workspace.id);
          active = null;
        }
        const sameActor = active && active.user_id === row.creator_user_id && !active.sender_ended_at &&
          active.chat_epoch === chat.epoch && active.access_epoch === workspace.access_epoch;
        let foreground: string | null = null;
        if (sameActor && row.payload?.mode === "steer" && !input.reuseContextId) foreground = await this.foreground(tx, active!);
        const reuse = sameActor && input.reuseContextId === active!.id && active!.state === "active" && active!.material !== null &&
          active!.agent === agent && (await tx.query(`SELECT 1 FROM cloud_v2_execution_contexts c
            JOIN cloud_v2_prompt_outbox p ON p.workspace_id=c.workspace_id AND p.user_message_id=c.user_message_id
            JOIN cloud_v2_prompt_outbox next ON next.workspace_id=c.workspace_id AND next.user_message_id=$2
            WHERE c.id=$1 AND p.state='completed' AND ${reusableBackgroundPromptSql("c", "p", "next")}
              AND ${backgroundTurnCurrentSql("c", "p")}
              AND NOT ${backgroundTurnHasForegroundSql("c")}`,
            [active!.id, row.user_message_id])).rowCount;
        if ((active && !foreground && !reuse) || (input.reuseContextId && !reuse)) throw actorBusy("chat_busy", workspace.id);
        const older = (await tx.query(`SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2 AND sequence<$3
          AND state IN ('queued','inboxed','dispatching','accepted') AND ($4::text IS NULL OR user_message_id<>$4) LIMIT 1`,
        [workspace.id, row.chat_id, row.sequence, foreground])).rowCount;
        if (older) throw actorBusy("older_queued", workspace.id);
        if (foreground || reuse) {
          await this.assertContext(tx, active!, proof, reuse ? active! : undefined);
          await this.deps.logins.select(workspace.org_id, row.creator_user_id, active!.agent!, active!.selection!, tx);
          if (foreground) active = await this.issueLease(tx, active!, proof);
          // Persist the admitted mode for idempotent begin and active Steer routing. The receipt hash still describes the submitted payload.
          const normalizeSteer = !!reuse && row.payload?.mode === "steer";
          await tx.query(`UPDATE cloud_v2_prompt_outbox SET state='dispatching',dispatch_id=$3,execution_context_id=$4,execution_parent_context_id=$4,updated_at=clock_timestamp(),
            begun_at=coalesce(begun_at,clock_timestamp()),
            payload=CASE WHEN $5::boolean THEN jsonb_set(payload,'{mode}','"prompt"') ELSE payload END,
            payload_bytes=payload_bytes+CASE WHEN $5 THEN 1 ELSE 0 END
            WHERE workspace_id=$1 AND user_message_id=$2`, [workspace.id, row.user_message_id, input.dispatchId, active!.id, normalizeSteer]);
          if (reuse) await this.assertContext(tx, active!, proof, active!);
          else await this.deps.authority.assert(proof, tx);
          assertExecutionLifetime(active!.expires_at.getTime());
          return this.begun(active!, "dispatching", reuse ? "follow-up" : "steer", row.user_message_id);
        }
        let selection: ExecutionSelection;
        try { selection = (await this.deps.logins.forWorkspace(workspace.id, row.creator_user_id, agent, undefined, tx, workspace)).selection; }
        catch (error) {
          if (!(error instanceof HttpError) || !["agent_login_required", "workspace_creator_required"].includes(error.code)) throw error;
          await this.deps.authority.assert(proof, tx);
          await tx.query("UPDATE cloud_v2_prompt_outbox SET state='failed',terminal_at=clock_timestamp(),updated_at=clock_timestamp() WHERE workspace_id=$1 AND user_message_id=$2", [workspace.id, row.user_message_id]);
          await notify(tx, workspace.id);
          return { refusal: error };
        }
        const generation = (BigInt(chat.acting_generation) + (chat.acting_user_id === row.creator_user_id ? 0n : 1n)).toString();
        if (BigInt(generation) < 1n || BigInt(generation) > 9223372036854775806n) throw actorChanged();
        const contextId = randomUUID();
        assertExecutionLifetime(proof.until);
        // The payer guard (0245) refuses a payer that changed since the selection read above with 23514 cloud_execution_payer_changed;
        // a change that commits in between is an authority change like any other (409 actor_changed), never a 500. Its RAISE names
        // no constraint, so its exact message is matched. cloud_execution_payer_required stays a 500: during a rolling deploy an
        // N-1 replica's selection is refused that way, and the worker retries the same dispatch until an upgraded replica admits it.
        const context = (await tx.query<ExecutionContext>(`INSERT INTO cloud_v2_execution_contexts(id,workspace_id,org_id,user_id,kind,chat_id,user_message_id,dispatch_id,
          generation,chat_epoch,access_epoch,stop_generation,worker_boot_id,worker_token_hash,authority,source_fingerprint,agent,selection,credential_id,
          sender_device_id,sender_registration_id,sender_binding_generation,expires_at)
          VALUES($1,$2,$3,$4,'turn',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
        [contextId, workspace.id, workspace.org_id, row.creator_user_id, row.chat_id, row.user_message_id, input.dispatchId, generation, chat.epoch,
          workspace.access_epoch, workspace.stop_generation, identity.bootId, workspace.worker_token_hash, executionContextAuthority(proof.person), proof.source?.fingerprint ?? null,
          agent, selection, selection.source === "personal" ? selection.credentialId : null, row.sender_device_id, row.sender_registration_id, row.sender_binding_generation, new Date(proof.until)])
          .catch((error: { code?: unknown; message?: unknown } | null) => {
            throw error?.code === "23514" && error.message === "cloud_execution_payer_changed" ? actorChanged() : error;
          })).rows[0]!;
        await tx.query("UPDATE cloud_v2_prompt_chats SET acting_user_id=$3,acting_generation=$4,active_context_id=$5 WHERE workspace_id=$1 AND chat_id=$2",
          [workspace.id, row.chat_id, row.creator_user_id, generation, contextId]);
        await tx.query(`UPDATE cloud_v2_prompt_outbox SET state='dispatching',dispatch_id=$3,execution_context_id=$4,updated_at=clock_timestamp(),
          begun_at=coalesce(begun_at,clock_timestamp())
          WHERE workspace_id=$1 AND user_message_id=$2`, [workspace.id, row.user_message_id, input.dispatchId, contextId]);
        await this.deps.logins.forWorkspace(workspace.id, row.creator_user_id, agent, selection, tx, workspace);
        await this.deps.authority.assert(proof, tx);
        assertExecutionLifetime(context.expires_at.getTime());
        if (prepared) { prepared.context = context; prepared.proof = proof; }
        return this.begun(context, "dispatching", "prompt", row.user_message_id);
      });
      // Keep the failed receipt even when dispatch loses its payer while queued.
      if ("refusal" in result) throw result.refusal;
      return result;
    });
  }

  /** The message whose turn runs in this context now; its steers do not count. */
  private async foreground(tx: Tx, context: ExecutionContext): Promise<string | null> {
    return (await tx.query<{ user_message_id: string }>(`SELECT user_message_id FROM cloud_v2_prompt_outbox
      WHERE workspace_id=$1 AND chat_id=$2 AND execution_context_id=$3 AND state IN ('dispatching','accepted')
        AND (execution_parent_context_id IS NULL OR payload->>'mode' IS DISTINCT FROM 'steer')
      ORDER BY sequence DESC LIMIT 1`, [context.workspace_id, context.chat_id, context.id])).rows[0]?.user_message_id ?? null;
  }

  private begun(context: ExecutionContext, state: CloudV2PromptState, mode: "prompt" | "steer" | "follow-up", userMessageId: string) {
    return { dispatch: true as const, state, contextId: context.id, mode,
      actingUser: { userId: context.user_id!, generation: context.generation!, userMessageId: mode === "steer" ? context.user_message_id! : userMessageId },
      ...(mode === "prompt" ? {} : { parentContextId: context.id }) };
  }

  async context(tx: Tx, id: string, workspaceId: string, lock = false): Promise<ExecutionContext> {
    const context = (await tx.query<ExecutionContext>(`SELECT * FROM cloud_v2_execution_contexts WHERE id=$1 AND workspace_id=$2 ${lock ? "FOR UPDATE" : ""}`, [id, workspaceId])).rows[0];
    if (!context) throw actorChanged();
    return context;
  }

  /** locked: the row as this transaction holds it FOR UPDATE (or just wrote it); nothing else can change it before
   * COMMIT, so it is not read again (statements-1). The payer and the person are still read: they are not locked. */
  async assertContext(tx: Tx, context: Pick<ExecutionContext, "id" | "workspace_id">, proof: ExecutionAdmission, locked?: ExecutionContext): Promise<ExecutionContext> {
    const row = locked ?? await this.context(tx, context.id, context.workspace_id);
    if (row.state !== "active" && row.reason === "access_revoked") throw new ExecutionContextRevoked();
    if (row.state !== "active") throw new ExecutionContextEnded(row.reason ?? "actor_changed");
    if (row.expires_at.getTime() <= Date.now() || row.client_token_expires_at && row.client_token_expires_at.getTime() <= Date.now())
      throw new ExecutionContextEnded("expired");
    // A sponsored turn answers to its payer: assertPayer below and the snapshot carry what the sender's signature did.
    const sponsored = senderEnded(row);
    if (!row.user_id || continuationPrincipal(row) !== proof.person.userId ||
        !sponsored && !matchesExecutionSignature(row.authority, row.authority.signature, proof.person, "signature")) throw actorChanged();
    if (row.access_epoch !== proof.person.accessEpoch || row.stop_generation !== proof.person.stopGeneration || row.worker_boot_id !== proof.person.bootId ||
        row.worker_token_hash.toString("hex") !== proof.person.workerTokenHash) throw actorChanged();
    if (row.selection) await this.deps.logins.assertPayer(tx, row.org_id, row.selection);
    await this.deps.authority.assert(proof, tx, false, row.id);
    return row;
  }

  async admission(context: ExecutionContext, minimumSourceMs = 0, transaction?: Tx): Promise<ExecutionAdmission> {
    if (context.state !== "active" && context.reason === "access_revoked") throw new ExecutionContextRevoked();
    if (!context.user_id || context.state !== "active" || context.expires_at.getTime() <= Date.now()) throw actorChanged();
    const admit = () => this.deps.authority.admit(context.workspace_id, continuationPrincipal(context)!, { continuation: true, minimumSourceMs,
      ...(transaction ? { transaction } : {}) });
    let proof: ExecutionAdmission;
    try { proof = await admit(); }
    catch (error) {
      // A clock-driven Hold has no write for the fence to see: the first check after it ends the sender here.
      if (transaction || !(error instanceof HttpError) || error.code !== "member_access_revoked" || senderEnded(context) || !senderContinuable(context)) throw error;
      Object.assign(context, await this.endSender(context));
      proof = await admit();
    }
    try { await (transaction ? this.assertContext(transaction, context, proof) : withSystemTx(this.pool, tx => this.assertContext(tx, context, proof))); }
    catch (error) {
      // The fence moved the turn to its payer after the sender was admitted: answer to the payer once.
      if (transaction || senderEnded(context) || !(error instanceof HttpError) || error.status >= 500) throw error;
      const current = await withSystemTx(this.pool, tx => this.context(tx, context.id, context.workspace_id));
      if (!senderEnded(current)) throw error;
      Object.assign(context, current);
      return this.admission(context, minimumSourceMs);
    }
    return proof;
  }

  /** Marks a started turn's sender as ended in its own transaction (workspace, then the context: the maintenance order). */
  private async endSender(context: ExecutionContext): Promise<ExecutionContext> {
    return withSystemTx(this.pool, async tx => {
      await tx.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [context.workspace_id]);
      const row = await this.context(tx, context.id, context.workspace_id, true);
      if (row.state !== "active" || !senderContinuable(row)) throw memberAccessRevoked();
      return (await tx.query<ExecutionContext>(`UPDATE cloud_v2_execution_contexts SET sender_ended_at=coalesce(sender_ended_at,clock_timestamp())
        WHERE id=$1 RETURNING *`, [row.id])).rows[0]!;
    });
  }

  /** A live context may renew under this newly checked proof before delivery;
   * an expired or revoked context never reaches the deadline update. */
  /** locked: the caller holds this context row FOR UPDATE. */
  async issueLease(tx: Tx, context: ExecutionContext, proof: ExecutionAdmission, locked = false): Promise<ExecutionContext> {
    const current = await this.assertContext(tx, context, proof, locked ? context : undefined);
    const ceiling = Math.min(proof.until, current.client_token_expires_at?.getTime() ?? Infinity);
    assertExecutionLifetime(proof.until);
    assertExecutionLifetime(ceiling, current.client_token_expires_at?.getTime());
    let until = Math.min(current.expires_at.getTime(), proof.source?.until ?? Infinity, current.client_token_expires_at?.getTime() ?? Infinity);
    if (until - Date.now() < EXECUTION_MINIMUM_LIFETIME_MS) until = ceiling;
    const update = async () => {
      const authority = executionContextAuthority(proof.person), fingerprint = proof.source?.fingerprint ?? null;
      await tx.query("UPDATE cloud_v2_execution_contexts SET expires_at=$2,authority=$3,source_fingerprint=$4 WHERE id=$1",
        [current.id, new Date(until), authority, fingerprint]);
      // A locked row after our own UPDATE is exactly that update applied.
      await this.assertContext(tx, current, proof, locked ? { ...current, expires_at: new Date(until), authority, source_fingerprint: fingerprint } : undefined);
    };
    if (until !== current.expires_at.getTime()) await update();
    // Reconsider an older delivery deadline after the final reads; the newly
    // observed proof can still cover the floor without sliding either proof.
    if (until !== ceiling && until - Date.now() < EXECUTION_MINIMUM_LIFETIME_MS) { until = ceiling; await update(); }
    assertExecutionLifetime(until, current.client_token_expires_at?.getTime());
    return { ...current, expires_at: new Date(until) };
  }

  private async token(tx: Tx, context: ExecutionContext, kind: "api" | "proxy") {
    const current = (await tx.query<{ envelope: unknown }>("SELECT envelope FROM cloud_v2_execution_tokens WHERE context_id=$1 AND kind=$2", [context.id, kind])).rows[0];
    if (current) return openExecution(current.envelope, envelopeBinding(context, kind), this.deps.keys) as string;
    const token = `${kind === "api" ? "zw2x_" : "zw2q_"}${randomBytes(32).toString("base64url")}`;
    await tx.query("INSERT INTO cloud_v2_execution_tokens(id,token_hash,context_id,workspace_id,org_id,kind,envelope) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [randomUUID(), hashCloudV2Token(token), context.id, context.workspace_id, context.org_id, kind, sealExecution(token, envelopeBinding(context, kind), this.deps.keys)]);
    return token;
  }

  async turnLease(identity: ExecutionWorker, input: { chatId: string; userMessageId: string; dispatchId: string; generation: string; contextId: string },
    prepared?: { context: ExecutionContext; proof: ExecutionAdmission }) {
    // A steer's own dispatch may end while its parent context is still live.
    const dispatch = async (tx: Tx, current: ExecutionContext) => {
      const row = await this.prompt(tx, current.workspace_id, input.userMessageId);
      if (current.kind !== "turn" || current.chat_id !== input.chatId || current.generation !== input.generation || row.dispatch_id !== input.dispatchId ||
          row.chat_id !== input.chatId || row.epoch !== current.chat_epoch || row.access_epoch !== current.access_epoch || row.cancel_requested ||
          row.execution_context_id !== current.id || row.creator_user_id !== current.user_id || row.worker_boot_id !== identity.bootId ||
          !["dispatching", "accepted"].includes(row.state) ||
          row.execution_parent_context_id !== null && linkedMode(row) === "follow-up") throw actorChanged();
    };
    const read = async (tx: Tx) => {
      const workspace = await this.worker(tx, identity);
      const current = await this.context(tx, input.contextId, workspace.id);
      await dispatch(tx, current);
      // Another lease would re-deliver the sender's environment, MCP and API material.
      if (senderEnded(current)) throw actorChanged();
      return current;
    };
    let prior = prepared?.context;
    // begin's proof serves the first attempt only; a lifetime retry admits afresh.
    let reuse = prepared?.proof;
    return withExecutionLifetimeRetry(async () => {
      let proof!: ExecutionAdmission;
      // The context, admission and the login are short, lock-free reads in one transaction. Material stays in its own:
      // resolving it must never hold locks a revocation is waiting for (concurrency.integration.test.ts).
      let login: Awaited<ReturnType<CloudExecutionLogins["select"]>> | undefined;
      if (reuse && prior) { proof = reuse; reuse = undefined; assertExecutionLifetime(proof.until); }
      else login = await withSystemTx(this.pool, async tx => {
        prior ??= await read(tx);
        proof = await this.admission(prior, EXECUTION_MINIMUM_LIFETIME_MS, tx);
        assertExecutionLifetime(proof.until);
        return this.deps.logins.select(prior.org_id, prior.user_id!, prior.agent!, prior.selection!, tx);
      });
      const context = prior!;
      const check = async (tx?: Tx) => {
        const read = async (value: Tx) => { await this.assertContext(value, context, proof); await dispatch(value, context); };
        await (tx ? read(tx) : withSystemTx(this.pool, read));
      };
      const material = context.material ? null : await this.deps.material(context, check);
      return withSystemTx(this.pool, async tx => {
        const workspace = await this.worker(tx, identity, true);
        let current = await this.context(tx, context.id, workspace.id, true);
        // A turn moved to its payer while this lease was prepared: never re-deliver the sender's material.
        if (senderEnded(current)) throw actorChanged();
        // No authority read before the writes below (statements-1): they all roll back, and issueLease and dispatch read
        // the payer, the person and the prompt after them, as the last reads before COMMIT. A refusal from the writes
        // first runs those checks, so the caller sees the same error as before.
        try {
        // Only begin's lease (no earlier login read) needs the login's material here.
        const selected = login || current.material ? undefined : await this.deps.logins.select(current.org_id, current.user_id!, current.agent!, current.selection!, tx);
        // The material UPDATE below fires the payer guard (0245); a payer cut by the clock must refuse as actor_changed
        // first, not as that trigger's raw error (statements-1 review 2).
        if (!selected && !current.material && current.selection) await this.deps.logins.assertPayer(tx, current.org_id, current.selection);
        let value: Record<string, unknown>;
        // The accounts the turn's servers sign in with: those sealed with its material, or those it is sealed with now.
        const accounts = current.material ? current.mcp_accounts : material?.mcpAccounts;
        if (current.material) value = openExecution(current.material, envelopeBinding(current), this.deps.keys) as Record<string, unknown>;
        else {
          const agents = await this.deps.agentConfig({ [current.agent!]: (login ?? selected)!.material }, this.deps.proxyBase,
            async () => ({ token: await this.token(tx, current, "proxy"), expiresAt: current.expires_at.getTime() }));
          const apiAllowed = workspace.api_access && (await tx.query<{ allowed: boolean }>(`SELECT coalesce((SELECT workspace_api_access
            FROM cloud_api_access_settings WHERE org_id=$1 AND user_id=$2),true) AS allowed`, [current.org_id, current.user_id])).rows[0]!.allowed;
          const { mcpAccounts, ...leased } = material ?? ({} as Partial<Material>);
          value = { contextId: current.id, userId: current.user_id, generation: current.generation, ...leased, agents,
            ...(apiAllowed ? { api: { url: this.deps.apiUrl, token: await this.token(tx, current, "api") } } : {}) };
          await tx.query("UPDATE cloud_v2_execution_contexts SET material=$2,mcp_accounts=$3 WHERE id=$1",
            [current.id, sealExecution(value, envelopeBinding(current), this.deps.keys), mcpAccounts ? JSON.stringify(mcpAccounts) : null]);
        }
        // mcp-always-allow-v1: the servers whose rules the turn's person may change, as they are now. Lease only, never
        // the sealed material; the worker route drops it for a worker that does not read it.
        const servers = (value.mcpServers as RuntimeMcpServer[] | undefined) ?? [];
        const editable = await mcpEditableServers(tx, current.org_id, current.user_id!, servers.map(server => server.id));
        const agentHandovers = await this.deps.handsOver?.(tx, current.workspace_id, current.user_id!);
        // Each server's account name, for the Ask card (mcp-tool-account-v1), as it is now. Added to the lease only, never
        // to the sealed material, which a replica without the field re-issues; the worker route drops it for older workers.
        const named = await withMcpAccountNames(tx, current.user_id!, value.mcpServers as RuntimeMcpServer[] | undefined, accounts);
        current = await this.issueLease(tx, current, proof, true);
        await dispatch(tx, current);
        assertExecutionLifetime(current.expires_at.getTime());
        return CloudV2TurnLeaseSchema.parse({ ...value, ...(named ? { mcpServers: named } : {}), ...(editable.length ? { mcpEditable: editable } : {}), ...(agentHandovers ? { agentHandovers: 1 } : {}),
          expiresAt: current.expires_at.getTime() });
        } catch (error) {
          // Same precedence as before: an access or context refusal wins over whatever the writes refused with
          // (a 503 from a login read included).
          if (error instanceof HttpError) await check(tx);
          throw error;
        }
      });
    });
  }

  async bootstrap(workspaceId: string, transaction?: Tx): Promise<string | undefined> {
    const bootstrap = async (tx: Tx) => {
      const current = (await tx.query<{ execution_initiator_user_id: string | null; execution_intent_id: string | null;
        execution_intent_authority: ExecutionIntentAuthority | null; worker_boot_id: string | null; acting_user_boot_ids: string[] }>(
        `SELECT execution_initiator_user_id,execution_intent_id,execution_intent_authority,worker_boot_id,acting_user_boot_ids
          FROM cloud_v2_workspaces WHERE id=$1 AND execution_mode='active'`, [workspaceId])).rows[0];
      const initial = current && (await tx.query<ExecutionContext>(`SELECT * FROM cloud_v2_execution_contexts
        WHERE workspace_id=$1 AND intent_id=$2 AND worker_boot_id=$3 AND kind='bootstrap'`,
        [workspaceId, current.execution_intent_id, current.worker_boot_id])).rows[0];
      if (!current?.execution_intent_id || !current.worker_boot_id || !current.acting_user_boot_ids.includes(current.worker_boot_id)) throw executionWorkerRequired();
      // Delivery is a one-way boundary even if the reply was lost. A new worker
      // process gets credential-free config, not an already-spent bootstrap id.
      const done = (row: ExecutionContext | undefined) => row && (row.state === "retired" || row.bootstrap_material_issued === true || row.material !== null);
      if (done(initial)) return undefined;
      if (!current.execution_initiator_user_id) throw executionWorkerRequired();
      const pending = initial?.state === "active" && initial.expires_at.getTime() > Date.now();
      await tx.query("SELECT id FROM users WHERE id=$1 FOR KEY SHARE", [current.execution_initiator_user_id]);
      if (!(await tx.query(`SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 AND execution_intent_id=$2
        AND execution_initiator_user_id=$3 AND worker_boot_id=$4 FOR UPDATE`,
        [workspaceId, current.execution_intent_id, current.execution_initiator_user_id, current.worker_boot_id])).rowCount) throw actorChanged();
      const proof = await this.deps.authority.admit(workspaceId, current.execution_initiator_user_id!,
        { minimumSourceMs: pending ? 0 : EXECUTION_MINIMUM_LIFETIME_MS, transaction: tx });
      assertExecutionIntent(current.execution_intent_authority, proof);
      const existing = (await tx.query<ExecutionContext>(`SELECT * FROM cloud_v2_execution_contexts
        WHERE workspace_id=$1 AND intent_id=$2 AND worker_boot_id=$3 AND kind='bootstrap' FOR UPDATE`,
        [workspaceId, current.execution_intent_id, current.worker_boot_id])).rows[0];
      if (done(existing)) return undefined;
      if (existing?.state === "active" && existing.expires_at.getTime() > Date.now()) {
        await this.assertContext(tx, existing, proof); return existing.id;
      }
      if (existing && (existing.bootstrap_material_issued !== false || existing.retirement_id || existing.material !== null ||
        existing.expires_at.getTime() > Date.now() || existing.state !== "active" && existing.reason !== "expired" ||
        !matchesExecutionSignature(existing.authority, existing.authority.signature, proof.person, "signature"))) throw actorChanged();
      assertExecutionLifetime(proof.until);
      if (existing) {
        const deleted = await tx.query(`DELETE FROM cloud_v2_execution_contexts c WHERE c.id=$1
          AND NOT EXISTS(SELECT 1 FROM cloud_v2_execution_contexts child WHERE child.parent_context_id=c.id)
          AND NOT EXISTS(SELECT 1 FROM cloud_v2_execution_tokens t WHERE t.context_id=c.id)`, [existing.id]);
        if (deleted.rowCount !== 1) throw actorChanged();
      }
      const id = randomUUID();
      await tx.query(`INSERT INTO cloud_v2_execution_contexts(id,workspace_id,org_id,user_id,kind,intent_id,access_epoch,stop_generation,worker_boot_id,worker_token_hash,authority,source_fingerprint,expires_at,bootstrap_material_issued)
        VALUES($1,$2,$3,$4,'bootstrap',$5,$6,$7,$8,decode($9,'hex'),$10,$11,$12,false)`,
      [id, workspaceId, proof.person.organizationId, proof.person.userId, current.execution_intent_id, proof.person.accessEpoch, proof.person.stopGeneration,
        proof.person.bootId, proof.person.workerTokenHash, executionContextAuthority(proof.person), proof.source?.fingerprint ?? null, new Date(proof.until)]);
      await this.deps.authority.assert(proof, tx);
      assertExecutionLifetime(proof.until);
      return id;
    };
    return transaction ? bootstrap(transaction) : withExecutionLifetimeRetry(() => withSystemTx(this.pool, bootstrap));
  }

  async bootstrapLease(identity: ExecutionWorker, id: string) { return this.identityLease(identity, id, "bootstrap"); }

  async identityLease(identity: ExecutionWorker, id: string, kind: "bootstrap" | "terminal" | "client") {
    return withExecutionLifetimeRetry(async () => {
      const { context, proof, material } = await withSystemTx(this.pool, async tx => {
        const workspace = await this.worker(tx, identity), context = await this.context(tx, id, workspace.id);
        if (context.kind !== kind || kind === "client" && (!context.operation || context.operation === "terminal.create")) throw actorChanged();
        if (context.state !== "active" && context.reason === "access_revoked") throw new ExecutionContextRevoked();
        if (!context.user_id || context.state !== "active" || context.expires_at.getTime() <= Date.now()) throw actorChanged();
        const proof = await this.deps.authority.admit(workspace.id, context.user_id, { continuation: true, minimumSourceMs: EXECUTION_MINIMUM_LIFETIME_MS, transaction: tx });
        const check = async (value?: Tx) => { await this.assertContext(value ?? tx, context, proof); };
        // No workspace/context lock precedes material preparation. A concurrent
        // Stop or expired-bootstrap replacement must still be able to win.
        const material = context.material ? null : await this.deps.material(context, check, tx).catch(async error => {
          await check(tx);
          throw error;
        });
        return { context, proof, material };
      });
      assertExecutionLifetime(proof.until);
      return withSystemTx(this.pool, async tx => {
        const workspace = await this.worker(tx, identity, true);
        let current = await this.context(tx, id, workspace.id, true);
        if (!current.material && !material) throw actorChanged();
        const value = current.material ? openExecution(current.material, envelopeBinding(current), this.deps.keys) as Record<string, unknown> :
          { contextId: current.id, userId: current.user_id, gitIdentity: material!.gitIdentity,
            ...(kind !== "client" && material!.environment ? { environment: material!.environment } : {}),
            ...(kind === "terminal" && workspace.api_access && (await tx.query<{ allowed: boolean }>(`SELECT coalesce((SELECT workspace_api_access
              FROM cloud_api_access_settings WHERE org_id=$1 AND user_id=$2),true) AS allowed`, [context.org_id, context.user_id])).rows[0]!.allowed
              ? { api: { url: this.deps.apiUrl, token: await this.token(tx, current, "api") } } : {}) };
        if (!current.material) await tx.query("UPDATE cloud_v2_execution_contexts SET material=$2 WHERE id=$1", [id, sealExecution(value, envelopeBinding(current), this.deps.keys)]);
        current = await this.issueLease(tx, current, proof);
        return (kind === "bootstrap" ? CloudV2BootstrapLeaseSchema : kind === "terminal" ? CloudV2TerminalLeaseSchema : CloudV2ClientLeaseSchema).parse({ ...value, expiresAt: current.expires_at.getTime() });
      });
    });
  }

  async revoke(tx: Tx, id: string, reason: CloudV2ContextReason) {
    await tx.query(`UPDATE cloud_v2_execution_contexts SET state='revoked',reason=coalesce(reason,$2),revoked_at=coalesce(revoked_at,clock_timestamp())
      WHERE id=$1 AND state='active'`, [id, reason]);
  }

  async ended(tx: Tx, workspaceId: string, chatId: string, messageId?: string) {
    const rows = await tx.query<{ id: string }>(`SELECT id FROM cloud_v2_execution_contexts WHERE workspace_id=$1 AND chat_id=$2
      AND ($3::text IS NULL OR user_message_id=$3)
      AND state='active' AND kind='turn'`, [workspaceId, chatId, messageId ?? null]);
    for (const row of rows.rows) await this.revoke(tx, row.id, messageId ? "completed" : "cancelled");
  }

  async retired(identity: ExecutionWorker, id: string, input: { retirementId: string; reason: string; processes: number }) {
    return withSystemTx(this.pool, tx => this.retiredIn(tx, identity, id, input));
  }

  /** turn-events-v1: the same retirement inside the caller's transaction (a history batch). */
  async retiredIn(tx: Tx, identity: ExecutionWorker, id: string, input: { retirementId: string; reason: string; processes: number }) {
    if (input.processes !== 0) throw new HttpError(409, "execution_not_retired", "Execution processes are still running");
    const digest = createHash("sha256").update(JSON.stringify([input.retirementId, input.reason, input.processes])).digest();
    {
      const workspace = await this.worker(tx, identity, true, true), context = await this.context(tx, id, workspace.id, true);
      if (context.worker_boot_id !== identity.bootId) throw actorChanged();
      if (context.retirement_id) {
        if (context.retirement_id !== input.retirementId || !context.retirement_hash?.equals(digest)) throw actorChanged();
        return { retired: true as const };
      }
      // The worker's own retirement is not an authority change (0253 counts only those).
      await tx.query("SELECT set_config('app.cloud_authority_retirement','on',true)");
      await this.revoke(tx, id, input.reason === "outcome" || input.reason === "setup_done" || input.reason === "operation_done" ? "completed" :
        input.reason === "expired" ? "expired" : input.reason === "stop" ? "cancelled" : "actor_changed");
      await tx.query(`UPDATE cloud_v2_execution_contexts SET state='retired',retired_at=clock_timestamp(),retirement_id=$2,retirement_hash=$3,
        material=NULL,environment_version_id=NULL WHERE id=$1`, [id, input.retirementId, digest]);
      // Only this retirement. Defensive: no event batched after it counts as an authority change today (an outcome
      // revokes with reason 'completed'), but a later one in the same transaction must not inherit the flag.
      await tx.query("SELECT set_config('app.cloud_authority_retirement','',true)");
      // No prompt wake: what pull offers depends on prompt states only, and the outcome already woke any waiting message.
      return { retired: true as const };
    }
  }

  async renew(identity: ExecutionWorker, ids: readonly string[], sharedFollowUps = false) {
    const initial = await withSystemTx(this.pool, async tx => {
      const workspace = await this.worker(tx, identity, false, true);
      if (workspace.state !== "stopping") await this.boots.assertClean(tx, workspace);
      return { workspace, contexts: (await tx.query<ExecutionContext>("SELECT * FROM cloud_v2_execution_contexts WHERE workspace_id=$1 AND id=ANY($2::uuid[])", [workspace.id, ids])).rows };
    });
    const contexts = new Map(initial.contexts.map(row => [row.id, row]));
    return withExecutionLifetimeRetry(async () => {
      const proofs = new Map<string, ExecutionAdmission>();
      const people = new Map<string, ExecutionAdmission>();
      const refused = new Map<string, CloudV2ContextReason>();
      const sponsor = new Set<string>();
      const person = async (workspaceId: string, userId: string) => {
        let proof = people.get(userId);
        if (!proof) {
          proof = await this.deps.authority.admit(workspaceId, userId, { continuation: true, minimumSourceMs: EXECUTION_MINIMUM_LIFETIME_MS });
          people.set(userId, proof);
        }
        return proof;
      };
      for (const id of ids) {
        const row = contexts.get(id);
        if (!row || row.state !== "active") { refused.set(id, row?.reason ?? "actor_changed"); continue; }
        if (row.worker_boot_id !== identity.bootId) { refused.set(id, "worker_changed"); continue; }
        if (row.expires_at.getTime() <= Date.now() || row.client_token_expires_at && row.client_token_expires_at.getTime() <= Date.now()) { refused.set(id, "expired"); continue; }
        if (initial.workspace.state === "stopping") { refused.set(id, "cancelled"); continue; }
        try {
          if (!row.user_id) throw memberAccessRevoked();
          let proof: ExecutionAdmission;
          try { proof = await person(row.workspace_id, continuationPrincipal(row)!); }
          catch (error) {
            if (!(error instanceof HttpError) || error.code !== "member_access_revoked" || senderEnded(row) || !senderContinuable(row)) throw error;
            sponsor.add(id);
            proof = await person(row.workspace_id, row.selection!.payer!.userId);
          }
          assertExecutionLifetime(proof.until);
          proofs.set(id, proof);
        } catch (error) {
          if (!(error instanceof HttpError) || error.status >= 500) throw error;
          refused.set(id, error instanceof ExecutionContextRevoked || error.code === "member_access_revoked" ? "access_revoked" : "actor_changed");
        }
      }
      return withSystemTx(this.pool, async tx => {
        const workspace = await this.worker(tx, identity, true, true);
        if (initial.contexts.some(context => context.kind === "turn"))
          await revokeStaleBackgroundTurns(tx, workspace.worker_token_hash, identity.bootId, ids, sharedFollowUps, this.deps.authority.agentProgress);
        const leases: Array<{ contextId: string; expiresAt: number } | { contextId: string; refused: CloudV2ContextReason }> = [];
        // Authority triggers take context locks in UUID order too.
        for (const id of [...ids].sort()) {
          const admitted = proofs.get(id);
          if (admitted && !refused.has(id)) {
            try {
              const row = await this.context(tx, id, workspace.id, true);
              if (row.state !== "active") refused.set(id, row.reason ?? "actor_changed");
              else if (row.expires_at.getTime() <= Date.now() || row.client_token_expires_at && row.client_token_expires_at.getTime() <= Date.now()) refused.set(id, "expired");
              else if (workspace.state === "stopping") refused.set(id, "cancelled");
              else {
                let current = row;
                if (sponsor.has(id) && senderContinuable(row)) current = (await tx.query<ExecutionContext>(`UPDATE cloud_v2_execution_contexts
                  SET sender_ended_at=coalesce(sender_ended_at,clock_timestamp()) WHERE id=$1 RETURNING *`, [id])).rows[0]!;
                // The fence may have moved the turn to its payer after the sender was admitted above: answer to the payer.
                let proof = admitted;
                if (senderEnded(current) && proof.person.userId !== continuationPrincipal(current)) {
                  proof = await this.deps.authority.admit(current.workspace_id, continuationPrincipal(current)!,
                    { continuation: true, minimumSourceMs: EXECUTION_MINIMUM_LIFETIME_MS, transaction: tx });
                  assertExecutionLifetime(proof.until);
                }
                await this.assertContext(tx, current, proof);
                if (row.agent && row.selection) await this.deps.logins.select(row.org_id, row.user_id!, row.agent, row.selection, tx);
                const until = Math.min(proof.until, row.client_token_expires_at?.getTime() ?? Infinity);
                assertExecutionLifetime(until, row.client_token_expires_at?.getTime());
                // A sponsored turn keeps the sender's recorded authority: the payer's proof only extends it.
                if (senderEnded(current)) await tx.query("UPDATE cloud_v2_execution_contexts SET expires_at=$2 WHERE id=$1", [id, new Date(until)]);
                else await tx.query("UPDATE cloud_v2_execution_contexts SET expires_at=$2,authority=$3,source_fingerprint=$4 WHERE id=$1",
                  [id, new Date(until), executionContextAuthority(proof.person), proof.source?.fingerprint ?? null]);
                await this.assertContext(tx, row, proof);
                assertExecutionLifetime(until, row.client_token_expires_at?.getTime());
                leases.push({ contextId: id, expiresAt: until });
                continue;
              }
            } catch (error) {
              if (!(error instanceof HttpError) || error.status >= 500) throw error;
              refused.set(id, error instanceof ExecutionContextRevoked || error.code === "member_access_revoked" ? "access_revoked" :
                error instanceof ExecutionContextEnded ? error.reason : "actor_changed");
            }
          }
          if (contexts.has(id)) await this.revoke(tx, id, refused.get(id) ?? "actor_changed");
          leases.push({ contextId: id, refused: refused.get(id) ?? "actor_changed" });
        }
        const byId = new Map(leases.map(lease => [lease.contextId, lease]));
        return { leases: ids.map(id => byId.get(id)!) };
      });
    });
  }
}
