import { createHash, randomBytes, randomUUID } from "node:crypto";
import { auth, extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { openMcpMaterial, sealMcpMaterial, type McpEnvelope } from "./envelope.js";
import { McpOAuthProvider, MCP_CALLBACK_PATH, MCP_CLIENT_PATH, type OAuthMaterial } from "./oauth-provider.js";
import { joinBasePath } from "../base-url.js";
import { mcpPublicUrl, safeMcpFetch, withMcpSignal } from "./safe-fetch.js";
import { defaultMcpAccount, mcpAccountBinding, mcpAccountIdentity, mcpGrantTable, type McpGrantSource } from "./accounts.js";
import { McpStore, mcpConflict, mcpNotFound, uuid, type McpResolutionOptions, type McpRow } from "./store.js";
import type { McpConfig, McpSecrets } from "./model.js";

interface Attempt {
  id: string; org_id: string; owner_user_id: string; extension_id: string | null; expected_revision: number | null;
  binding: string; status: "preparing" | "pending" | "exchanging" | "connected" | "failed" | "cancelled" | "used";
  envelope: McpEnvelope; expires_at: Date; account_id: string | null; failure_reason: McpSignInProblem | null;
}
interface AttemptMaterial { config: McpConfig; secrets: McpSecrets; material: OAuthMaterial; state: string }
interface Grant {
  extension_id: string; org_id: string; owner_user_id: string; binding: string; revision: number; envelope: McpEnvelope; refresh_claim: string | null; refresh_started_at: Date | null;
  /** NULL: written by an older replica; it is the owner's Default account. */
  account_id: string | null; envelope_binding: 1 | 2;
  /** The table the grant was read from (0324). */
  source: McpGrantSource;
  /** The account the grant was read for: account_id, or the Default that a
   * grant without an account belonged to in the same read. */
  target: string | null;
}
/** One account's grant from either table. `$5` null is the Default account.
 * A grant an older replica saved without an account is the Default's, decided
 * in this same read, so a Default that moves never hands one account's turn
 * another account's grant (D86). An account with a grant in both tables got
 * the released one from an older replica after its own, so the released one
 * is newer and wins (saveGrant then folds the two together). */
const GRANT_QUERY = `WITH fallback AS (SELECT a.id FROM organization_mcp_accounts a
    WHERE a.extension_id=$1 AND a.owner_user_id=$2 AND a.is_default),
  target AS (SELECT coalesce($5::uuid,(SELECT id FROM fallback)) AS id)
  SELECT * FROM (
    SELECT 'legacy' AS source,g.extension_id,g.owner_user_id,g.org_id,g.binding,g.revision,g.envelope,g.refresh_claim,g.refresh_started_at,g.account_id,g.envelope_binding,t.id AS target
      FROM organization_mcp_oauth g,target t WHERE g.extension_id=$1 AND g.owner_user_id=$2 AND g.org_id=$3 AND g.binding=$4
      AND (g.account_id=t.id OR (g.account_id IS NULL AND t.id IS NOT DISTINCT FROM (SELECT id FROM fallback)))
    UNION ALL
    SELECT 'account',n.extension_id,n.owner_user_id,n.org_id,n.binding,n.revision,n.envelope,n.refresh_claim,n.refresh_started_at,n.account_id,2::smallint,t.id
      FROM organization_mcp_account_grants n,target t WHERE n.extension_id=$1 AND n.owner_user_id=$2 AND n.org_id=$3 AND n.binding=$4 AND n.account_id=t.id
  ) grants ORDER BY account_id IS NULL,source='account' LIMIT 1`;
export interface McpAuthorization { headers: Record<string, string>; expiresAt?: number }
const stateHash = (state: string) => createHash("sha256").update(state).digest();
const authRequired = () => new HttpError(409, "mcp_auth_required", "Sign in to this MCP server");
const authBusy = () => new HttpError(503, "mcp_auth_busy", "MCP sign-in is already updating. Try again shortly.");
const failed = () => new HttpError(422, "mcp_oauth_failed", "MCP sign-in could not complete. Check the client configuration and try again.");

/** Why a sign-in can't work as configured: the server takes neither Zeros'
 * published identity nor registration, or refuses the client (D33), or it
 * allows sign-in only on localhost (D34). */
export type McpSignInProblem = "client" | "redirect";
/** The last OAuth error an authorization server answered a POST with
 * (registration or token). Its description is only matched, never kept. */
export interface McpOAuthRejection { registration: boolean; status: number; error?: string; description?: string }
const REDIRECT_WORDS = /redirect|localhost|loopback|127\.0\.0\.1/i;
export function mcpSignInProblem(error: unknown, rejection?: McpOAuthRejection, callbackError?: string): McpSignInProblem | null {
  if (callbackError === "unauthorized_client") return "client";
  if (rejection) {
    if (rejection.error === "invalid_redirect_uri") return "redirect";
    if (rejection.description && REDIRECT_WORDS.test(rejection.description) &&
      ["invalid_client_metadata", "invalid_request", "invalid_client", "unauthorized_client"].includes(rejection.error ?? "")) return "redirect";
    if (rejection.error === "invalid_client" || rejection.error === "unauthorized_client") return "client";
    // A registration refused outright (not an outage or a rate limit).
    if (rejection.registration && rejection.status >= 400 && rejection.status < 500 && rejection.status !== 429) return "client";
  }
  const message = error instanceof Error ? error.message : "";
  return /does not support dynamic client registration|does not support published OAuth client identities/.test(message) ? "client" : null;
}
const problemError = (problem: McpSignInProblem | null) => problem === "client"
  ? new HttpError(422, "mcp_oauth_client_required", "This server needs its own OAuth app. Add its client ID under Advanced client identity.")
  : problem === "redirect" ? new HttpError(422, "mcp_oauth_redirect_refused", "This server only allows sign-in on this computer.") : failed();
/** Reads an authorization server's OAuth error body without consuming the response the SDK reads. */
async function oauthRejection(request: Request, response: Response): Promise<McpOAuthRejection | undefined> {
  if (response.ok || request.method !== "POST") return undefined;
  const registration = (request.headers.get("content-type") ?? "").includes("application/json");
  const rejection: McpOAuthRejection = { registration, status: response.status };
  if (!(response.headers.get("content-type") ?? "").includes("json")) return rejection;
  try {
    const body = JSON.parse((await response.clone().text()).slice(0, 16384)) as { error?: unknown; error_description?: unknown };
    if (typeof body.error === "string") rejection.error = body.error.slice(0, 64);
    if (typeof body.error_description === "string") rejection.description = body.error_description.slice(0, 512);
  } catch { /* Not an OAuth error body. */ }
  return rejection;
}
/** Remembers why a member's sign-in can't work, for the saved server's current definition only. */
async function recordSignInProblem(tx: Tx, extensionId: string, userId: string, binding: string, problem: McpSignInProblem | "expired"): Promise<void> {
  // Only a server the member sees: the organization's, or their own.
  await tx.query(`INSERT INTO organization_mcp_sign_in_problems(extension_id,owner_user_id,org_id,binding,problem)
    SELECT e.id,$2,e.org_id,$3,$4 FROM organization_extensions e WHERE e.id=$1 AND e.oauth_binding=$3
      AND (e.owner_user_id IS NULL OR e.owner_user_id=$2) AND EXISTS(SELECT 1 FROM organization_members m WHERE m.org_id=e.org_id AND m.user_id=$2)
    ON CONFLICT (extension_id,owner_user_id) DO UPDATE SET binding=excluded.binding,problem=excluded.problem,updated_at=clock_timestamp()`,
  [extensionId, userId, binding, problem]);
}
/** A callback that failed, with the server's name when its attempt was known (D35). */
const callbackFailed = (name?: string) => Object.assign(failed(), name ? { serverName: name } : {});

/** Durable OAuth attempts survive API replica changes. No timer or refresh
 * loop runs while idle; refresh happens only on an admitted runtime request. */
export class McpOAuth {
  private readonly refreshes = new Map<string, { force: boolean; promise: Promise<McpAuthorization> }>();
  constructor(private readonly store: McpStore, readonly origin: string, private readonly fetchImpl: FetchLike = safeMcpFetch,
    private readonly authenticate: typeof auth = auth) {
    store.attachOAuth = (tx, org, user, attempt, row) => this.attach(tx, org, user, attempt, row);
  }
  private attemptBinding(row: Attempt) {
    return { organizationId: row.org_id, ownerUserId: row.owner_user_id, id: row.id, revision: 1, purpose: "attempt" as const };
  }
  private grantBinding(row: Grant) {
    return { organizationId: row.org_id, ownerUserId: row.owner_user_id, id: row.extension_id, revision: row.revision, purpose: "oauth" as const };
  }
  private openGrant(row: Grant): OAuthMaterial {
    if (row.envelope_binding === 2 && row.account_id) {
      try { return openMcpMaterial(row.envelope, mcpAccountBinding(row.org_id, row.owner_user_id, row.account_id, row.revision), this.store.keys) as OAuthMaterial; }
      catch { /* An older replica's sign-in replaced the envelope but cannot reset envelope_binding. */ }
    }
    return openMcpMaterial(row.envelope, this.grantBinding(row), this.store.keys) as OAuthMaterial;
  }
  private provider(material: AttemptMaterial): McpOAuthProvider {
    return new McpOAuthProvider({ config: material.config, material: material.material, state: material.state,
      callback: joinBasePath(this.origin, MCP_CALLBACK_PATH).href, identity: joinBasePath(this.origin, MCP_CLIENT_PATH).href,
      ...(material.secrets.oauthClientSecret ? { clientSecret: material.secrets.oauthClientSecret } : {}) });
  }
  private async challenge(config: Exclude<McpConfig, { transport: "stdio" }>, fetchFn: FetchLike, signal: AbortSignal) {
    let challenge: ReturnType<typeof extractWWWAuthenticateParams> = {};
    const origin = new URL(config.url).origin, client = new McpClient({ name: "zeros-sign-in", version: "1.0.0" });
    const resourceFetch: FetchLike = async (input, init) => {
      if (new URL(input instanceof Request ? input.url : String(input)).origin !== origin) throw failed();
      const response = await withMcpSignal(Promise.resolve(fetchFn(input, init)), signal);
      if (response.status === 401 || response.status === 403) {
        challenge = extractWWWAuthenticateParams(response);
        await withMcpSignal(response.body?.cancel() ?? Promise.resolve(), signal);
      }
      return response;
    };
    const transport = config.transport === "sse" ? new SSEClientTransport(new URL(config.url), { fetch: resourceFetch })
      : new StreamableHTTPClientTransport(new URL(config.url), { fetch: resourceFetch });
    try {
      // The real transport covers HTTP initialize and legacy SSE's advertised
      // POST endpoint. A GET-only check misses servers that challenge POST.
      await withMcpSignal(client.connect(transport as Transport, { signal, timeout: 30_000 }), signal);
    } catch {
      // Unsupported/unauthenticated transport responses can still use normal
      // well-known discovery. Cancellation cannot start another request.
      signal.throwIfAborted();
    } finally {
      if (!signal.aborted && transport instanceof StreamableHTTPClientTransport)
        await withMcpSignal(transport.terminateSession(), signal).catch(() => {});
      await client.close().catch(() => {});
    }
    return challenge;
  }
  /** `observed.rejection`: the last OAuth error an authorization server
   * answered while authenticating, to say why a sign-in can't work. */
  private async run(provider: McpOAuthProvider, config: McpConfig, code?: string, signal?: AbortSignal, observed: { rejection?: McpOAuthRejection } = {}): Promise<void> {
    if (config.transport === "stdio" || config.auth !== "oauth") throw failed();
    mcpPublicUrl(config.url);
    const timeout = AbortSignal.timeout(30_000), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let authenticating = false;
    const fetchFn: FetchLike = async (input, init) => {
      combined.throwIfAborted();
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      requestSignal?.throwIfAborted();
      const response = await this.fetchImpl(input, { ...init, signal: requestSignal ? AbortSignal.any([combined, requestSignal]) : combined });
      // Only the OAuth flow's own requests: the resource's challenge POSTs are MCP, not OAuth.
      if (authenticating && !response.ok) {
        const rejection = await oauthRejection(new Request(input, init), response);
        if (rejection) observed.rejection = rejection;
      }
      return response;
    };
    const challenge = !code && !provider.discoveryState()?.authorizationServerUrl ? await this.challenge(config, fetchFn, combined) : {};
    const resourceMetadataUrl = challenge.resourceMetadataUrl ? mcpPublicUrl(challenge.resourceMetadataUrl) : undefined;
    const scope = challenge.scope ?? config.oauth_scopes?.join(" ");
    combined.throwIfAborted();
    authenticating = true;
    await this.authenticate(provider, { serverUrl: config.url, fetchFn,
      ...(code ? { authorizationCode: code } : {}), ...(scope ? { scope } : {}), ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}) });
    combined.throwIfAborted();
  }
  async start(organizationId: string, userId: string, raw: unknown, signal?: AbortSignal) {
    const draft = await this.store.draft(organizationId, userId, raw);
    if (draft.config.transport === "stdio" || draft.config.auth !== "oauth") throw failed();
    mcpPublicUrl(draft.config.url);
    const id = randomUUID(), state = randomBytes(32).toString("base64url");
    const material: AttemptMaterial = { config: draft.config, secrets: draft.secrets, material: {}, state };
    const attempt = await withSystemTx(this.store.pool, async tx => {
      await this.store.mutation(tx, organizationId, userId);
      await tx.query("/* lock_purpose='mcp-authorization-start' */ SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`mcp-auth:${organizationId}:${userId}`]);
      await tx.query("DELETE FROM organization_mcp_oauth_attempts WHERE org_id=$1 AND owner_user_id=$2 AND expires_at<=clock_timestamp()", [organizationId, userId]);
      const count = await tx.query<{ count: number }>("SELECT count(*)::int AS count FROM organization_mcp_oauth_attempts WHERE org_id=$1 AND owner_user_id=$2", [organizationId, userId]);
      if (count.rows[0]!.count >= 10) throw new HttpError(429, "mcp_auth_limit", "Too many sign-in attempts. Finish or cancel an existing attempt.");
      if (draft.input.extensionId && (await this.store.read(tx, organizationId, userId, draft.input.extensionId)).revision !== draft.input.expectedRevision) throw mcpConflict();
      // Signing in one of the caller's accounts on this saved server; none is the Default.
      const account = draft.input.accountId?.toLowerCase() ?? null;
      if (account && (!draft.input.extensionId || !(await tx.query("SELECT 1 FROM organization_mcp_accounts WHERE id=$1 AND extension_id=$2 AND owner_user_id=$3",
        [account, uuid(draft.input.extensionId), uuid(userId)])).rowCount)) throw new HttpError(404, "mcp_account_not_found", "MCP account not found");
      const envelope = sealMcpMaterial(material, { organizationId, ownerUserId: userId, id, revision: 1, purpose: "attempt" }, this.store.keys);
      return (await tx.query<Attempt>(`INSERT INTO organization_mcp_oauth_attempts(id,org_id,owner_user_id,extension_id,expected_revision,binding,state_hash,status,envelope,expires_at,account_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,'preparing',$8,clock_timestamp()+interval '10 minutes',$9) RETURNING *`,
      [id, organizationId, userId, draft.input.extensionId ?? null, draft.input.expectedRevision ?? null, draft.binding, stateHash(state), envelope, account])).rows[0]!;
    });
    const provider = this.provider(material), observed: { rejection?: McpOAuthRejection } = {};
    try {
      await this.run(provider, draft.config, undefined, signal, observed);
      if (!provider.authorizationUrl) throw failed();
      const envelope = sealMcpMaterial({ ...material, material: provider.material }, this.attemptBinding(attempt), this.store.keys);
      await withSystemTx(this.store.pool, async tx => {
        await this.store.mutation(tx, organizationId, userId);
        const result = await tx.query("UPDATE organization_mcp_oauth_attempts SET status='pending',envelope=$2 WHERE id=$1 AND status='preparing' AND expires_at>clock_timestamp()", [id, envelope]);
        if (!result.rowCount) throw failed();
      });
      return { attemptId: id, authorizationUrl: provider.authorizationUrl, redirectUrl: provider.redirectUrl, expiresAt: attempt.expires_at.getTime() };
    } catch (error) {
      const problem = signal?.aborted ? null : mcpSignInProblem(error, observed.rejection);
      await this.failAttempt(id, problem);
      if (problem && draft.input.extensionId) await this.remember(organizationId, userId, draft.input.extensionId, draft.binding, problem);
      throw problemError(problem);
    }
  }
  /** A saved server's sign-in problem for this member; never fails the request that found it. */
  private async remember(organizationId: string, userId: string, extensionId: string, binding: string, problem: McpSignInProblem): Promise<void> {
    await withSystemTx(this.store.pool, async tx => {
      await this.store.member(tx, organizationId, userId);
      await recordSignInProblem(tx, uuid(extensionId), uuid(userId), binding, problem);
    }).catch(() => {});
  }
  async status(organizationId: string, userId: string, id: string) {
    return withSystemTx(this.store.pool, async tx => {
      await this.store.member(tx, organizationId, userId);
      const attempt = (await tx.query<Attempt>("SELECT * FROM organization_mcp_oauth_attempts WHERE id=$1 AND org_id=$2 AND owner_user_id=$3", [uuid(id), organizationId, userId])).rows[0];
      if (!attempt) throw mcpNotFound();
      const status = attempt.status === "connected" && attempt.expires_at.getTime() > Date.now() ? "connected" as const
        : ["preparing", "pending", "exchanging"].includes(attempt.status) && attempt.expires_at.getTime() > Date.now() ? "pending" as const : "failed" as const;
      // Clients in the field parse this loosely; `reason` says why it can't work (D33, D34).
      return { status, ...(status === "failed" && attempt.failure_reason ? { reason: attempt.failure_reason } : {}) };
    });
  }
  async cancel(organizationId: string, userId: string, id: string): Promise<void> {
    await withSystemTx(this.store.pool, async tx => {
      await this.store.mutation(tx, organizationId, userId);
      // Delete both drops material and fences a callback/refresh already in flight.
      await tx.query("DELETE FROM organization_mcp_oauth_attempts WHERE id=$1 AND org_id=$2 AND owner_user_id=$3", [uuid(id), organizationId, userId]);
    });
  }
  /** Returns the server's name for the page the browser lands on (D35); a
   * failure carries it as `serverName` once the attempt is known. */
  async callback(state: string, code: string, issuer?: string, error?: string): Promise<{ name: string }> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || code.length > 4096) throw failed();
    const attempt = await withSystemTx(this.store.pool, async tx => {
      const observed = (await tx.query<Attempt>("SELECT * FROM organization_mcp_oauth_attempts WHERE state_hash=$1", [stateHash(state)])).rows[0];
      if (!observed) throw failed();
      await this.store.mutation(tx, observed.org_id, observed.owner_user_id);
      const row = (await tx.query<Attempt>("SELECT * FROM organization_mcp_oauth_attempts WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() FOR UPDATE", [observed.id])).rows[0];
      if (!row) throw failed();
      if (row.extension_id && (await this.store.read(tx, row.org_id, row.owner_user_id, row.extension_id)).revision !== row.expected_revision) throw mcpConflict();
      await tx.query("UPDATE organization_mcp_oauth_attempts SET status='exchanging' WHERE id=$1", [row.id]);
      return row;
    });
    let name: string | undefined;
    const observed: { rejection?: McpOAuthRejection } = {};
    try {
      const material = openMcpMaterial(attempt.envelope, this.attemptBinding(attempt), this.store.keys) as AttemptMaterial;
      name = material.config.name;
      // Claim only a live pending attempt before consuming denial. Late or
      // replayed callbacks cannot fail an exchange that already owns it.
      if (!code || error !== undefined) throw failed();
      if (issuer && new URL(issuer).href !== new URL(material.material.discovery?.authorizationServerUrl ?? "").href) throw failed();
      const provider = this.provider(material);
      await this.run(provider, material.config, code, undefined, observed);
      if (!provider.material.tokens?.access_token) throw failed();
      delete provider.material.verifier;
      await withSystemTx(this.store.pool, async tx => {
        await this.store.mutation(tx, attempt.org_id, attempt.owner_user_id);
        const current = (await tx.query<Attempt>("SELECT * FROM organization_mcp_oauth_attempts WHERE id=$1 AND status='exchanging' AND expires_at>clock_timestamp() FOR UPDATE", [attempt.id])).rows[0];
        if (!current) throw failed();
        if (current.extension_id) {
          const server = await this.store.read(tx, current.org_id, current.owner_user_id, current.extension_id, true);
          if (server.revision !== current.expected_revision || server.oauth_binding !== current.binding) throw mcpConflict();
          await this.saveGrant(tx, server, current.owner_user_id, provider.material, current.account_id);
        }
        const envelope = sealMcpMaterial({ ...material, material: provider.material }, this.attemptBinding(attempt), this.store.keys);
        await tx.query("UPDATE organization_mcp_oauth_attempts SET status='connected',envelope=$2 WHERE id=$1", [attempt.id, envelope]);
      });
      return { name: name ?? "" };
    } catch (failure) {
      const problem = mcpSignInProblem(failure, observed.rejection, error);
      await this.failAttempt(attempt.id, problem);
      if (problem && attempt.extension_id) await this.remember(attempt.org_id, attempt.owner_user_id, attempt.extension_id, attempt.binding, problem);
      throw callbackFailed(name);
    }
  }
  private async failAttempt(id: string, reason: McpSignInProblem | null = null): Promise<void> {
    await withSystemTx(this.store.pool, tx => tx.query(`UPDATE organization_mcp_oauth_attempts SET status='failed',envelope='{}',failure_reason=$2
      WHERE id=$1 AND status IN ('preparing','pending','exchanging')`, [id, reason])).catch(() => {});
  }
  /** Saves a sign-in to one account (none: the Default). The Default's grant,
   * and any grant already in organization_mcp_oauth, stays there with the
   * extension seal (binding 1) released replicas open; another account's grant
   * goes to organization_mcp_account_grants, sealed to its account. */
  private async saveGrant(tx: Tx, row: McpRow, userId: string, material: OAuthMaterial, accountId: string | null): Promise<void> {
    if (!material.tokens?.access_token || /[\r\n\0]/.test(material.tokens.access_token) ||
      material.tokens.access_token.length > 16384 || material.tokens.token_type.toLowerCase() !== "bearer") throw failed();
    // Adopts a grant an older replica saved without an account into the Default first.
    const fallback = await defaultMcpAccount(tx, row.id, row.org_id, userId), account = accountId ?? fallback;
    const old = (await tx.query<Grant>("SELECT * FROM organization_mcp_oauth WHERE extension_id=$1 AND owner_user_id=$2 FOR UPDATE", [row.id, userId])).rows[0];
    const own = (await tx.query<Grant>("SELECT * FROM organization_mcp_account_grants WHERE extension_id=$1 AND account_id=$2 FOR UPDATE", [row.id, account])).rows[0];
    const expires = material.expiresAt === undefined ? null : new Date(material.expiresAt);
    // An account in the released table stays there; its own grant, which an
    // older replica's sign-in made stale, goes.
    if (old ? old.account_id === account : !own && account === fallback) {
      if (own) await tx.query("DELETE FROM organization_mcp_account_grants WHERE extension_id=$1 AND account_id=$2", [row.id, account]);
      const revision = (old?.revision ?? 0) + 1;
      const envelope = sealMcpMaterial(material, { organizationId: row.org_id, ownerUserId: userId, id: row.id, revision, purpose: "oauth" }, this.store.keys);
      await tx.query(`INSERT INTO organization_mcp_oauth(extension_id,owner_user_id,org_id,binding,revision,envelope,access_expires_at,refreshable,account_id,envelope_binding)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1) ON CONFLICT(extension_id,owner_user_id) DO UPDATE SET binding=excluded.binding,revision=excluded.revision,
        envelope=excluded.envelope,access_expires_at=excluded.access_expires_at,refreshable=excluded.refreshable,
        account_id=excluded.account_id,envelope_binding=excluded.envelope_binding,
        sign_in_revision=organization_mcp_oauth.sign_in_revision+1,refresh_claim=NULL,refresh_started_at=NULL`,
      [row.id, userId, row.org_id, row.oauth_binding, revision, envelope, expires, !!material.tokens.refresh_token, account]);
    } else {
      const revision = (own?.revision ?? 0) + 1;
      const envelope = sealMcpMaterial(material, mcpAccountBinding(row.org_id, userId, account, revision), this.store.keys);
      await tx.query(`INSERT INTO organization_mcp_account_grants(extension_id,account_id,owner_user_id,org_id,binding,revision,envelope,access_expires_at,refreshable)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(extension_id,account_id) DO UPDATE SET binding=excluded.binding,revision=excluded.revision,
        envelope=excluded.envelope,access_expires_at=excluded.access_expires_at,refreshable=excluded.refreshable,
        sign_in_revision=organization_mcp_account_grants.sign_in_revision+1,refresh_claim=NULL,refresh_started_at=NULL`,
      [row.id, account, userId, row.org_id, row.oauth_binding, revision, envelope, expires, !!material.tokens.refresh_token]);
    }
    // A sign-in without a usable identity clears the one an earlier sign-in showed.
    await tx.query("UPDATE organization_mcp_accounts SET identity=$2 WHERE id=$1", [account, mcpAccountIdentity(material.tokens)]);
    // A sign-in that worked shows the server can sign in as configured; an
    // expired one stays on the Default until the Default signs in again.
    await tx.query("DELETE FROM organization_mcp_sign_in_problems WHERE extension_id=$1 AND owner_user_id=$2 AND (problem<>'expired' OR $3)",
      [row.id, userId, account === fallback]);
  }
  private async attach(tx: Tx, org: string, user: string, id: string, row: McpRow): Promise<void> {
    const attempt = (await tx.query<Attempt>(`SELECT * FROM organization_mcp_oauth_attempts
      WHERE id=$1 AND org_id=$2 AND owner_user_id=$3 AND status='connected' AND expires_at>clock_timestamp() FOR UPDATE`, [uuid(id), org, user])).rows[0];
    if (!attempt || attempt.binding !== row.oauth_binding || (attempt.extension_id && attempt.extension_id !== row.id)) throw failed();
    const material = openMcpMaterial(attempt.envelope, this.attemptBinding(attempt), this.store.keys) as AttemptMaterial;
    await this.saveGrant(tx, row, user, material.material, attempt.account_id);
    await tx.query("UPDATE organization_mcp_oauth_attempts SET status='used',envelope='{}' WHERE id=$1", [id]);
  }

  /** An explicit unsaved probe can consume the connected draft's access token
   * without saving an extension, exposing refresh material, or mutating it. */
  async draftAuthorization(org: string, user: string, id: string, binding: string): Promise<McpAuthorization> {
    return withSystemTx(this.store.pool, async tx => {
      await this.store.member(tx, org, user);
      const attempt = (await tx.query<Attempt>(`SELECT * FROM organization_mcp_oauth_attempts
        WHERE id=$1 AND org_id=$2 AND owner_user_id=$3 AND status='connected' AND expires_at>clock_timestamp()`, [uuid(id), org, user])).rows[0];
      if (!attempt || attempt.binding !== binding) throw authRequired();
      const { material } = openMcpMaterial(attempt.envelope, this.attemptBinding(attempt), this.store.keys) as AttemptMaterial;
      if (material.expiresAt !== undefined && material.expiresAt <= Date.now() + 5000) throw authRequired();
      const tokens = material.tokens;
      if (!tokens?.access_token || /[\r\n\0]/.test(tokens.access_token) || tokens.access_token.length > 16384 || tokens.token_type.toLowerCase() !== "bearer") throw authRequired();
      return { headers: { Authorization: `Bearer ${tokens.access_token}` }, ...(material.expiresAt === undefined ? {} : { expiresAt: material.expiresAt }) };
    });
  }

  /** `account`: the caller's account a repository chose for this server; none
   * is the Default account. */
  async authorization(org: string, user: string, id: string, force = false, account: string | null = null): Promise<McpAuthorization> {
    // No account is the Default, read once here: the request keeps that
    // account even if another becomes the Default meanwhile (D86), and joins
    // the refresh of a request that names it. Only that account's grant is returned.
    return this.accountAuthorization(org, user, id, force, account ?? await this.defaultAccount(user, id));
  }
  /** `account`: already resolved, the Default included; null only when the
   * member has no account yet. */
  private async accountAuthorization(org: string, user: string, id: string, force: boolean, account: string | null): Promise<McpAuthorization> {
    const key = `${uuid(org)}:${uuid(user)}:${uuid(id)}:${account ?? "default"}`;
    const active = this.refreshes.get(key);
    if (active) {
      // A 401 must not join a simultaneous cached read and return the token
      // that was just rejected. Join an actual refresh, or refresh after read.
      if (force && !active.force) { await active.promise; return this.accountAuthorization(org, user, id, true, account); }
      return active.promise;
    }
    if (this.refreshes.size >= 128) throw authBusy();
    const flight = this.authorize(org, user, id, force, account).finally(() => { if (this.refreshes.get(key)?.promise === flight) this.refreshes.delete(key); });
    this.refreshes.set(key, { force, promise: flight });
    return flight;
  }
  private async defaultAccount(user: string, id: string): Promise<string | null> {
    return withSystemTx(this.store.pool, async tx => (await tx.query<{ id: string }>(`SELECT id FROM organization_mcp_accounts
      WHERE extension_id=$1 AND owner_user_id=$2 AND is_default`, [uuid(id), uuid(user)])).rows[0]?.id ?? null);
  }
  /** `delivery.bothRun` must match the resolve that delivered the server.
   * `delivery.account`: the account a running turn started with (D86), null
   * for the Default; the repository's account chosen since applies from the
   * next turn. Absent: the repository's current account. */
  async authorizationForRepository(org: string, user: string, repository: string, id: string, force = false,
    admittedWorkspace?: Parameters<McpStore["resolve"]>[3],
    delivery: Pick<McpResolutionOptions, "bothRun" | "startedWith"> & { account?: string | null } = {}): Promise<McpAuthorization> {
    id = uuid(id);
    // The server must still be this repository's, for the same account, after sign-in.
    const selected = async () => {
      const resolution = await this.store.resolution(org, user, repository, admittedWorkspace, undefined, { bothRun: delivery.bothRun === true,
        ...(delivery.startedWith ? { startedWith: delivery.startedWith } : {}) });
      if (!resolution.servers.some(server => server.id === id)) throw mcpNotFound();
      return delivery.account !== undefined ? delivery.account : resolution.accounts.get(id) ?? null;
    };
    // The account itself, never "the Default": the grant returned is that
    // account's, and a repository that follows the Default must still follow
    // it afterwards (the resolution names the Default when nothing else is
    // chosen). None: the member had no account at that read, so the only grant
    // is one an older replica saved, and the grant read decides whose it is.
    const account = await selected();
    const result = await this.accountAuthorization(org, user, id, force, account);
    // Always recheck: a server without an account must still be the repository's.
    const after = await selected();
    if (account !== null && (after ?? await this.defaultAccount(user, id)) !== account) throw mcpConflict();
    return result;
  }
  private async authorize(org: string, user: string, id: string, force: boolean, account: string | null): Promise<McpAuthorization> {
    const row = await this.store.get(org, user, id), runtime = this.store.runtime(row);
    if (runtime.transport === "stdio") throw mcpNotFound();
    if (runtime.auth !== "oauth") return { headers: runtime.headers ?? {} };
    const claim = randomUUID();
    const state = await withSystemTx(this.store.pool, async tx => {
      await this.store.member(tx, org, user);
      // A repository's chosen account signs in with that account's grant only.
      // Otherwise the Default's: a grant without an account is an older
      // replica's, which is the Default.
      const grant = (await tx.query<Grant>(GRANT_QUERY, [id, user, org, row.oauth_binding, account])).rows[0];
      if (!grant) throw authRequired();
      const material = this.openGrant(grant);
      const usable = !force && material.tokens?.access_token && (material.expiresAt === undefined || material.expiresAt > Date.now() + 60_000);
      if (usable && !grant.refresh_claim) return { grant, material, refresh: false };
      if (grant.refresh_claim) {
        // An expired claim is ambiguous provider spend, never permission to
        // replay a rotating refresh token. Require a fresh sign-in.
        if (grant.refresh_started_at && grant.refresh_started_at.getTime() < Date.now() - 60_000) throw authRequired();
        throw authBusy();
      }
      if (!material.tokens?.refresh_token) throw authRequired();
      await this.store.mutation(tx, org, user);
      const current = await this.store.read(tx, org, user, id);
      if (current.revision !== row.revision || current.oauth_binding !== row.oauth_binding) throw mcpConflict();
      // Only the grant just read: never another account's grant of the same member and server.
      const claimed = await tx.query(`UPDATE ${mcpGrantTable(grant.source)} SET refresh_claim=$3,refresh_started_at=clock_timestamp()
        WHERE extension_id=$1 AND owner_user_id=$2 AND revision=$4 AND binding=$5 AND refresh_claim IS NULL
        AND account_id IS NOT DISTINCT FROM $6::uuid`, [id, user, claim, grant.revision, row.oauth_binding, grant.account_id]);
      if (!claimed.rowCount) throw authBusy();
      return { grant, material, refresh: true };
    });
    let material = state.material, liveAccount = state.grant.account_id, envelope = state.grant.envelope;
    const table = mcpGrantTable(state.grant.source);
    if (state.refresh) {
      try {
        const provider = this.provider({ config: row.config, secrets: this.store.secrets(row), material, state: "" });
        await this.run(provider, row.config);
        if (provider.authorizationUrl || !provider.material.tokens?.access_token) throw authRequired();
        material = provider.material;
        await withSystemTx(this.store.pool, async tx => {
          await this.store.mutation(tx, org, user);
          const current = await this.store.read(tx, org, user, id);
          if (current.revision !== row.revision || current.oauth_binding !== row.oauth_binding) throw mcpConflict();
          const revision = state.grant.revision + 1, expires = material.expiresAt === undefined ? null : new Date(material.expiresAt);
          if (state.grant.source === "account") {
            // An account's own grant stays sealed to its account.
            envelope = sealMcpMaterial(material, mcpAccountBinding(org, user, state.grant.account_id!, revision), this.store.keys);
            const updated = await tx.query(`UPDATE organization_mcp_account_grants SET revision=$5,envelope=$6,refresh_claim=NULL,refresh_started_at=NULL,
              access_expires_at=$8,refreshable=$9 WHERE extension_id=$1 AND owner_user_id=$2 AND revision=$3 AND refresh_claim=$4 AND binding=$7 AND account_id=$10`,
            [id, user, state.grant.revision, claim, revision, envelope, row.oauth_binding, expires, !!material.tokens?.refresh_token, state.grant.account_id]);
            if (!updated.rowCount) throw mcpConflict();
            return;
          }
          // A grant an older replica saved without an account joins the
          // account it was read for: the Default at that read. Renewal keeps
          // the extension seal (binding 1) so older replicas still open it
          // during a rolling deploy.
          const account = state.grant.account_id ?? state.grant.target ?? await defaultMcpAccount(tx, id, org, user);
          liveAccount = account;
          envelope = sealMcpMaterial(material, { organizationId: org, ownerUserId: user, id, revision, purpose: "oauth" }, this.store.keys);
          const updated = await tx.query(`UPDATE organization_mcp_oauth SET revision=$5,envelope=$6,refresh_claim=NULL,refresh_started_at=NULL,
            access_expires_at=$8,refreshable=$9,account_id=$10,envelope_binding=1
            WHERE extension_id=$1 AND owner_user_id=$2 AND revision=$3 AND refresh_claim=$4 AND binding=$7 AND coalesce(account_id,$10)=$10`,
          [id, user, state.grant.revision, claim, revision, envelope, row.oauth_binding, expires, !!material.tokens?.refresh_token, account]);
          if (!updated.rowCount) throw mcpConflict();
        });
      } catch {
        await withSystemTx(this.store.pool, async tx => {
          await this.store.mutation(tx, org, user);
          const removed = await tx.query(`DELETE FROM ${table} WHERE extension_id=$1 AND owner_user_id=$2 AND refresh_claim=$3
            AND (account_id IS NOT DISTINCT FROM $4::uuid OR account_id=$5::uuid)`, [id, user, claim, state.grant.account_id, state.grant.target]);
          // The Default's sign-in ran out rather than never happening (Cust-MCP-Signin #3).
          const ranOut = removed.rowCount && (state.grant.account_id === null ||
            (await tx.query("SELECT 1 FROM organization_mcp_accounts WHERE id=$1 AND is_default", [state.grant.account_id])).rowCount);
          if (ranOut) await recordSignInProblem(tx, uuid(id), uuid(user), state.grant.binding, "expired");
        }).catch(() => {});
        throw authRequired();
      }
    }
    // Revalidate after provider I/O and before releasing any token to a
    // caller: the very grant read or renewed above, by its sealed envelope, so
    // a sign-out and a new sign-in at the same revision never passes for it.
    // A grant without an account may since have joined the account it was read for.
    await withSystemTx(this.store.pool, async tx => {
      await this.store.member(tx, org, user);
      const current = await this.store.read(tx, org, user, id);
      if (current.revision !== row.revision || current.oauth_binding !== row.oauth_binding) throw mcpConflict();
      const live = await tx.query(`SELECT 1 FROM ${table} WHERE extension_id=$1 AND owner_user_id=$2
        AND revision=$3 AND binding=$4 AND refresh_claim IS NULL AND envelope=$7::jsonb
        AND (account_id IS NOT DISTINCT FROM $5::uuid OR account_id=$6::uuid)`,
      [id, user, state.grant.revision + (state.refresh ? 1 : 0), row.oauth_binding, liveAccount, state.grant.target, JSON.stringify(envelope)]);
      if (!live.rowCount) throw authRequired();
    });
    const token = material.tokens;
    if (!token?.access_token || /[\r\n]/.test(token.access_token) || token.token_type.toLowerCase() !== "bearer") throw authRequired();
    return { headers: { ...runtime.headers, Authorization: `Bearer ${token.access_token}` }, expiresAt: material.expiresAt ?? Date.now() + 5 * 60_000 };
  }
}
