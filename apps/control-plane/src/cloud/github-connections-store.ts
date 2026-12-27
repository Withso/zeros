import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { authorizeCloudBotOwner } from "./bots.js";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import type { PreviewDevelopmentIdentity } from "../development-environment.js";
import { githubGitAuthor } from "../github-git-author.js";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import {
  openGithubCredential,
  sealGithubCredential,
  type CloudGithubCredential,
  type CloudGithubCredentialBinding,
  type CloudGithubMethod,
} from "./github-credential-envelope.js";

export type CloudGithubConnectionScope = {
  organizationId: string;
  userId: string;
};
export type CloudGithubAccount = { id: string; login: string; name?: string };
const desktopAppRow = Symbol("desktopAppRow");
export const historyBot = Symbol("historyBot");
type CredentialScope = CloudGithubConnectionScope & { [desktopAppRow]?: string; [historyBot]?: string };
/** `leased`: a rotation lease was held when it was read (live or lapsed). */
export type CloudGithubCredentialRow = { id: string; version: number; leased?: boolean };
export interface CloudGithubCredentialSnapshot {
  material: CloudGithubCredential;
  identity: CloudGithubAccount;
  generation: string;
  /** Rechecks the generation and that the credential row was not renewed or claimed for renewal since this read. */
  assertCurrent(): Promise<void>;
  /** The row this credential was read from, for rechecks made elsewhere (assertCurrent's `credentialRow`). */
  credentialRow?: CloudGithubCredentialRow;
  /** Served after a renewal whose answer was lost (servesUnderLease): GitHub may already have retired it. */
  renewalUncertain?: true;
}
export type CloudGithubConnectionStatus = {
  generation: string;
  selectedMethod: CloudGithubMethod | null;
  methods: Record<
    CloudGithubMethod,
    {
      configured: boolean;
      login?: string;
      expiresAt?: number | null;
      health: "connected" | "not-connected" | "expired";
    }
  >;
};
type Actor = {
  user_revision: string;
  org_revision: string;
  member_revision: string;
  member_created: string;
  selected_method: CloudGithubMethod | null;
  selection_generation: string | null;
};
type Row = {
  id: string;
  org_id: string;
  owner_user_id: string;
  method: CloudGithubMethod;
  generation: string;
  github_user_id: string;
  github_login: string;
  version: number;
  key_version: number;
  nonce: Buffer;
  ciphertext: Buffer;
  auth_tag: Buffer;
  expires_at: Date | null;
  refresh_lease: string | null;
  refresh_lease_until: Date | null;
  updated_at: Date;
  /** Snapshot reads only: the rotation lease ended by database time. */
  lease_lapsed?: boolean | null;
};
type Snapshot = {
  scope: CloudGithubConnectionScope;
  actor: Actor;
  generation: string;
  rows: Row[];
  /** The organization still holds its own App row while the account has none, so a read may move it. */
  leftover?: true;
};
type FingerprintRow = Pick<Row,"id" | "method" | "generation" | "github_user_id">;
/** A credential row as deleted, enough to open its envelope afterwards. */
export type StoredCloudGithubCredential = Pick<Row, "id" | "org_id" | "owner_user_id" | "method" | "generation" | "version"
  | "key_version" | "nonce" | "ciphertext" | "auth_tag">;
/** A stored App row's pair, or null for a PAT or an envelope that no longer opens. */
export function openStoredGithubApp(row: StoredCloudGithubCredential, keys: CloudAgentCredentialKeys): AppCredential | null {
  if (row.method !== "github-app") return null;
  try {
    const opened = openGithubCredential({ nonce: row.nonce, ciphertext: row.ciphertext, authTag: row.auth_tag }, binding(row), keys);
    return opened.method === "github-app" ? opened : null;
  } catch {
    return null;
  }
}
/** The person's Personal organization, whose App row is the account's GitHub App connection. */
export const personalOrganizationSql = (person: string) =>
  `(SELECT po.id FROM organizations po WHERE po.created_by=${person} AND po.is_personal AND po.deleted_at IS NULL)`;
/** The rows an organization's GitHub methods resolve to. With the account connection, the App
 * method is the account's row in every organization; an organization's own App row is ignored. */
export function cloudGithubCredentialRowsSql(alias: string, organization: string, person: string, accountConnection: boolean): string {
  return accountConnection
    ? `${alias}.owner_user_id=${person} AND ((${alias}.method<>'github-app' AND ${alias}.org_id=${organization})
      OR (${alias}.method='github-app' AND ${alias}.org_id=${personalOrganizationSql(person)}))`
    : `${alias}.org_id=${organization} AND ${alias}.owner_user_id=${person}`;
}
/** The row an organization's selected method resolves to, for a join on the selection `s`. */
export function selectedCloudGithubCredentialSql(alias: string, selection: string, accountConnection: boolean): string {
  return accountConnection
    ? `${alias}.owner_user_id=${selection}.owner_user_id AND ${alias}.method=${selection}.selected_method
      AND ${alias}.org_id=CASE WHEN ${selection}.selected_method='github-app'
        THEN ${personalOrganizationSql(`${selection}.owner_user_id`)} ELSE ${selection}.org_id END`
    : `${alias}.org_id=${selection}.org_id AND ${alias}.owner_user_id=${selection}.owner_user_id AND ${alias}.method=${selection}.selected_method`;
}
const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended(format('["%s","%s"]',$1::uuid::text,$2::uuid::text),0)) /* lock_purpose='cloud-github-connection' */`;
const actorColumns = `u.auth_revision::text AS user_revision,o.authorization_revision::text AS org_revision,
  m.authorization_revision::text AS member_revision,m.created_at::text AS member_created,
  s.selected_method,s.generation::text AS selection_generation,m.org_id AS organization_id,m.user_id`;
function fingerprintOf(organizationId: string, userId: string, actor: Actor, rows: readonly FingerprintRow[]): string {
  return createHash("sha256").update(JSON.stringify([organizationId,userId,actor,
    rows.map(row => [row.id,row.method,row.generation,row.github_user_id])])).digest("hex");
}
const changed = () =>
  new HttpError(
    409,
    "github_authorization_changed",
    "Your cloud GitHub connection changed. Refresh before continuing.",
  );
// Mirrors githubAccountMismatchMessage in packages/protocol/src/github-auth.ts (the control plane stays standalone).
const METHOD_NAMES = { "github-app": "GitHub App", pat: "personal access token" } as const;
function githubAccountMismatchMessage(method: CloudGithubMethod, login: string, peerMethod: CloudGithubMethod, peerLogin: string): string {
  return `This ${METHOD_NAMES[method]} is for @${login}, but your ${METHOD_NAMES[peerMethod]} is for @${peerLogin}. `
    + `Use one GitHub account for both, or disconnect the ${METHOD_NAMES[peerMethod]} in Settings → Integrations → GitHub.`;
}
function assertMethodIdentity(value: Snapshot, method: CloudGithubMethod, identity: CloudGithubAccount): void {
  const peer = value.rows.find(row => row.method !== method);
  if (peer && peer.github_user_id !== identity.id) {
    throw new HttpError(409, "github_account_mismatch",
      githubAccountMismatchMessage(method, identity.login, peer.method, peer.github_login));
  }
}
const required = () =>
  new HttpError(
    409,
    "github_connection_required",
    "Connect GitHub in this organization's cloud settings.",
  );
const expired = () =>
  new HttpError(
    409,
    "github_authorization_expired",
    "Reconnect your cloud GitHub account to continue.",
  );
const binding = (row: StoredCloudGithubCredential): CloudGithubCredentialBinding => ({
  id: row.id,
  organizationId: row.org_id,
  userId: row.owner_user_id,
  method: row.method,
  generation: row.generation,
  version: row.version,
  keyVersion: row.key_version,
});
const ownerScope = (row: Row): CloudGithubConnectionScope => ({ organizationId: row.org_id, userId: row.owner_user_id });
const sameScope = (scope: CloudGithubConnectionScope, row: Row) =>
  scope.organizationId.toLowerCase() === row.org_id && scope.userId.toLowerCase() === row.owner_user_id;
/** A renewal holds the row's lease; a lapsed one is ignored, since an organization's own row no longer renews. */
const renewing = (row: Row) => !!row.refresh_lease && !(row.refresh_lease_until && row.refresh_lease_until.getTime() <= Date.now());
type AppCredential = Extract<CloudGithubCredential, { method: "github-app" }>;
export type CloudGithubRotation = {
  exchange(credential: AppCredential): Promise<AppCredential>;
  identify?(accessToken: string): Promise<CloudGithubAccount>;
  revoke?(accessToken: string): Promise<void>;
};
export type RefreshCloudGithub = CloudGithubRotation | CloudGithubRotation["exchange"];
/** The exchange ended without GitHub rotating, so the stored refresh token is unspent. */
const UNSPENT_REFRESH_ERRORS = new Set(["github_oauth_failed", "github_not_configured"]);
const RENEW_MARGIN_MS = 60_000;
/** A rotation lease's length (refresh()'s claim). */
const REFRESH_LEASE_MS = 45_000;
/** After an optional early renewal fails, this replica serves the pair as it is for this long before trying again. */
const OPTIONAL_RENEWAL_RETRY_MS = 5 * 60_000;
/** The expiry margin under which a credential read renews first: `renewBelowMs` (never below `minRemainingMs`) only for an
 * App pair that can renew now (its refresh token lives on, no rotation lease, cool-down or recent failed optional
 * renewal), else `minRemainingMs`. */
function renewalFloor(row: Pick<Row, "refresh_lease" | "refresh_lease_until">, material: CloudGithubCredential, now: number,
  minRemainingMs: number, renewBelowMs?: number, retryHeld = false): number {
  const coolingDown = row.refresh_lease === null && row.refresh_lease_until !== null && row.refresh_lease_until.getTime() > now;
  return renewBelowMs !== undefined && !retryHeld && row.refresh_lease === null && material.method === "github-app" &&
    material.refreshExpiresAt > now + RENEW_MARGIN_MS && !coolingDown ? Math.max(minRemainingMs, renewBelowMs) : minRemainingMs;
}
/** While a rotation lease is live, GitHub may already have rotated (its old access token then no longer works), so every
 * reader waits for it. Once it lapsed with its answer lost (`lease_lapsed`, database time), the outcome is unknown: a
 * row not saved since the claim still holds the token confirmed before it, which serves while it has more than the
 * reader's required margin left, marked `renewalUncertain` (a held VM grant of it is two minutes). If GitHub did rotate,
 * that token is rejected, reported, and the required renewal answers `github_refresh_uncertain`, as before; if it did
 * not, no reconnect was forced by a timeout. */
function servesUnderLease(row: Pick<Row, "refresh_lease" | "refresh_lease_until" | "updated_at" | "lease_lapsed">): boolean {
  return row.refresh_lease !== null && row.refresh_lease_until !== null && row.lease_lapsed === true &&
    row.updated_at.getTime() < row.refresh_lease_until.getTime() - REFRESH_LEASE_MS;
}
/** Errors refresh() rethrows with its lease left in place (the exchange's outcome is unknown). */
const leftLeased = new WeakSet<object>();
/** One credential read waits at most this long for renewals (its own, one it joins, or another replica's), within the
 * worker's own per-request timeout; then `github_refresh_pending`, which the worker retries. */
const RENEWAL_WAIT_MS = 10_000;
const refreshPending = () => new HttpError(503, "github_refresh_pending", "GitHub is refreshing this connection. Try again shortly.");
/** `work`, or `github_refresh_pending` at `deadline`; the work itself continues (others may join it). */
function within<T>(work: Promise<T>, deadline: number): Promise<T> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(refreshPending()), Math.max(0, deadline - Date.now())); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
const credentialRow = (row: Pick<Row, "id" | "version" | "refresh_lease">): CloudGithubCredentialRow =>
  ({ id: row.id, version: row.version, leased: row.refresh_lease !== null });

export type GithubAccountIntent = "connect" | "reconnect" | "switch";
const CLOUD_OAUTH_STATE_TTL_MS = 10 * 60_000;
/** `legacy`: a shared exchange from a desktop that sends no intent. `adopt`: only when the account has no connection. */
export type GithubAccountSaveIntent = GithubAccountIntent | "legacy" | "adopt";
export type GithubAccountSaveResult = {
  id: string;
  outcome: "created" | "replaced" | "switched";
  /** The access token this save replaced, for a best-effort revoke after commit. */
  replacedAccessToken?: string;
};
export type GithubAccountRow = {
  scope: CloudGithubConnectionScope;
  row: {
    id: string;
    githubUserId: string;
    login: string;
    material: AppCredential | null;
    /** A rotation's lease lapsed: GitHub may have spent the refresh token, so it is never replayed. */
    leaseLapsed: boolean;
  } | null;
};
export type GithubReconnectReason = "not_connected" | "expired" | "revoked";
/** The only answer that ends a desktop's cached account token. */
export class GithubReconnectRequired extends HttpError {
  constructor(readonly reason: GithubReconnectReason) {
    super(409, "github_reconnect_required", "Connect GitHub again to continue.");
  }
}
/** Keeps the legacy identity and liveness row in step with the account connection.
 * Its grant generation survives a same-user save, so existing bindings keep working;
 * a switch or a different GitHub user starts a new one. */
export async function syncGithubAuthorization(
  tx: Tx,
  userId: string,
  identity: { id: string; login: string; name?: string | undefined },
  rotate: boolean,
): Promise<void> {
  await tx.query(
    `INSERT INTO github_authorizations(owner_user_id,app_variant,github_login,github_user_id,git_author_name,last_verified_at,grant_generation)
    VALUES($1,'github.com',$2,$3,$4,now(),gen_random_uuid())
    ON CONFLICT(owner_user_id,app_variant) DO UPDATE SET
      grant_generation=CASE WHEN NOT $5::boolean AND (github_authorizations.github_user_id=EXCLUDED.github_user_id
        OR (github_authorizations.github_user_id IS NULL AND lower(github_authorizations.github_login)=lower(EXCLUDED.github_login)))
        THEN github_authorizations.grant_generation ELSE EXCLUDED.grant_generation END,
      git_author_name=CASE WHEN github_authorizations.github_user_id=EXCLUDED.github_user_id
        THEN COALESCE(EXCLUDED.git_author_name,github_authorizations.git_author_name) ELSE EXCLUDED.git_author_name END,
      github_login=EXCLUDED.github_login,github_user_id=EXCLUDED.github_user_id,last_verified_at=now(),updated_at=now()`,
    [userId, identity.login, identity.id, identity.name ?? null, rotate]);
}
const accountMismatch = (login: string, expectedLogin?: string) => new HttpError(409, "github_account_mismatch",
  expectedLogin
    ? `GitHub signed in as @${login}, but your Zeros account is connected to @${expectedLogin}. Sign in to GitHub as @${expectedLogin}, or switch GitHub accounts in Settings.`
    : `GitHub signed in as @${login}, which is not the account connected to Zeros. Switch GitHub accounts in Settings instead.`);

/** Secrets and explicit method selection belong to one human and organization.
 * Reads never borrow Local credentials or another member's installation. */
export class CloudGithubConnectionStore {
  private readonly refreshes = new Map<string, Promise<void>>();
  /** `${row id}:${row version}` → until when this replica serves the pair without retrying a failed optional renewal. */
  private readonly optionalRenewalFailed = new Map<string, number>();
  /** `GITHUB_ACCOUNT_CONNECTION_ENABLED`: every organization's App method is the account's connection. */
  readonly accountConnection: boolean;
  /** Spends and revokes a removed App pair at GitHub; `CloudGithubConnections` supplies it. */
  retirePair?: (pair: AppCredential) => Promise<unknown>;
  constructor(
    private readonly pool: pg.Pool,
    private readonly keys: CloudAgentCredentialKeys,
    options: { accountConnection?: boolean } = {},
  ) {
    this.accountConnection = options.accountConnection === true;
  }

  /** A device's legacy binding names its exact row, so it reads its own organization's rows. */
  private resolvesAccount(scope: CredentialScope): boolean {
    return this.accountConnection && !scope[desktopAppRow];
  }

  private async accountRows<T extends FingerprintRow>(tx: Tx, columns: string, scope: CloudGithubConnectionScope) {
    const rows = (await tx.query<T & { account: boolean | null }>(
      `SELECT ${columns},c.org_id=${personalOrganizationSql("$2")} AS account FROM cloud_github_credentials c
      WHERE c.owner_user_id=$2 AND (c.org_id=$1 OR (c.method='github-app' AND c.org_id=${personalOrganizationSql("$2")}))
      ORDER BY c.method`, [scope.organizationId, scope.userId])).rows;
    const resolved = rows.filter(row => row.method !== "github-app" || row.account).map(({ account: _, ...row }) => row as unknown as T);
    const leftover = !resolved.some(row => row.method === "github-app") && rows.some(row => row.method === "github-app");
    return { rows: resolved, ...(leftover ? { leftover: true as const } : {}) };
  }

  private async snapshot(
    tx: Tx,
    scope: CredentialScope,
  ): Promise<Snapshot> {
    const { organizationId, userId, actor } = await this.confirmedActor(tx, scope);
    if (this.resolvesAccount(scope)) {
      const { rows, leftover } = await this.accountRows<Row>(tx, "c.*,c.refresh_lease_until<=clock_timestamp() AS lease_lapsed", scope);
      return { scope: { organizationId, userId }, actor, generation: fingerprintOf(organizationId,userId,actor,rows), rows,
        ...(leftover ? { leftover } : {}) };
    }
    const rows = (
      await tx.query<Row>(
        `SELECT *,refresh_lease_until<=clock_timestamp() AS lease_lapsed FROM cloud_github_credentials
        WHERE org_id=$1 AND owner_user_id=$2 ORDER BY method`,
        [scope.organizationId, scope.userId],
      )
    ).rows;
    const generation = fingerprintOf(organizationId,userId,actor,rows);
    return { scope: { organizationId, userId }, actor, generation, rows };
  }

  /** The snapshot's generation alone: rechecks run around every GitHub call and never need credential material. */
  private async generation(tx: Tx, scope: CredentialScope): Promise<string> {
    return (await this.generationRows(tx, scope)).generation;
  }
  /** The generation and, per row, its version and whether a rotation lease on it is live (database time). */
  private async generationRows(tx: Tx, scope: CredentialScope) {
    const { organizationId, userId, actor } = await this.confirmedActor(tx, scope);
    type Checked = FingerprintRow & { version: number; leased: boolean; renewing: boolean | null };
    const rows = this.resolvesAccount(scope)
      ? (await this.accountRows<Checked>(tx,
        `c.id,c.method,c.generation,c.github_user_id,c.version,c.refresh_lease IS NOT NULL AS leased,
        c.refresh_lease IS NOT NULL AND c.refresh_lease_until>clock_timestamp() AS renewing`, scope)).rows
      : (await tx.query<Checked>(`SELECT id,method,generation,github_user_id,version,
        refresh_lease IS NOT NULL AS leased,refresh_lease IS NOT NULL AND refresh_lease_until>clock_timestamp() AS renewing
      FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2 ORDER BY method`, [scope.organizationId, scope.userId])).rows;
    return { generation: fingerprintOf(organizationId,userId,actor,rows), rows };
  }

  private async confirmedActor(tx: Tx, scope: CredentialScope) {
    // This internal scope can verify only the signed-in Personal owner's saved
    // Bot history. It must use the same selected connection, including on refresh.
    if (scope[historyBot]) {
      await authorizeCloudBotOwner(tx, scope.organizationId, scope.userId, false, "history");
      if (!(await tx.query(`SELECT 1 FROM cloud_v2_bots b JOIN organizations o ON o.id=b.org_id
          WHERE b.id=$1 AND b.org_id=$2 AND b.owner_user_id=$3 AND o.is_personal AND o.created_by=$3`,
        [scope[historyBot], scope.organizationId, scope.userId])).rowCount)
        throw new HttpError(404, "not_found", "Bot not found");
    }
    const confirmed = (
      await tx.query<Actor & { organization_id: string; user_id: string }>(
        `SELECT ${actorColumns}
      FROM organization_members m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.org_id
      LEFT JOIN cloud_github_selections s ON s.org_id=m.org_id AND s.owner_user_id=m.user_id
      WHERE m.org_id=$1 AND m.user_id=$2 AND u.auth_status='active' AND u.deleted_at IS NULL
        AND o.deleted_at IS NULL AND (cloud_organization_enabled(o)
          OR ($3::boolean AND o.is_personal AND o.created_by=m.user_id))`,
        [scope.organizationId, scope.userId, !!scope[desktopAppRow] || !!scope[historyBot]],
      )
    ).rows[0];
    if (!confirmed)
      throw new HttpError(404, "not_found", "Organization not found.");
    const {
      organization_id: organizationId,
      user_id: userId,
      ...actor
    } = confirmed;
    return { organizationId, userId, actor };
  }

  /** Presence projects at most 200 people at once. Read only generation
   * metadata in two queries, never decrypt credentials or call GitHub. */
  async fingerprintsForPeople(tx: Tx, organizationId: string, userIds: readonly string[]): Promise<Map<string,string>> {
    if (!userIds.length) return new Map();
    if (userIds.length>200) throw new Error("too_many_github_fingerprints");
    const actors = (await tx.query<Actor & { organization_id: string; user_id: string }>(`SELECT ${actorColumns}
      FROM organization_members m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.org_id
      LEFT JOIN cloud_github_selections s ON s.org_id=m.org_id AND s.owner_user_id=m.user_id
      WHERE m.org_id=$1 AND m.user_id=ANY($2::uuid[]) AND u.auth_status='active' AND u.deleted_at IS NULL
        AND o.deleted_at IS NULL AND cloud_organization_enabled(o)`,[organizationId,userIds])).rows;
    const rows = (await tx.query<FingerprintRow & { owner_user_id: string }>(this.accountConnection
      ? `SELECT c.owner_user_id,c.id,c.method,c.generation,c.github_user_id FROM cloud_github_credentials c
        WHERE c.owner_user_id=ANY($2::uuid[]) AND ((c.method<>'github-app' AND c.org_id=$1)
          OR (c.method='github-app' AND c.org_id=${personalOrganizationSql("c.owner_user_id")})) ORDER BY c.owner_user_id,c.method`
      : `SELECT owner_user_id,id,method,generation,github_user_id
      FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=ANY($2::uuid[]) ORDER BY owner_user_id,method`,[organizationId,userIds])).rows;
    const byUser = new Map<string,FingerprintRow[]>();
    for (const row of rows) { const values = byUser.get(row.owner_user_id) ?? []; values.push(row); byUser.set(row.owner_user_id,values); }
    return new Map(actors.map(({ organization_id,user_id,...actor }) => [user_id,fingerprintOf(organization_id,user_id,actor,byUser.get(user_id) ?? [])]));
  }
  private async read(scope: CredentialScope) {
    const value = await withSystemTx(this.pool, (tx) => this.snapshot(tx, scope));
    if (!value.leftover || !await this.moveIntoAccount(value.scope.userId)) return value;
    return withSystemTx(this.pool, (tx) => this.snapshot(tx, scope));
  }
  async selectedIdentity(scope: CloudGithubConnectionScope, tx?: Tx) {
    const value = await (tx ? this.snapshot(tx, scope) : this.read(scope));
    const row = value.rows.find(
      (row) => row.method === value.actor.selected_method,
    );
    if (!row) return null;
    const assertCurrent = () => this.assertCurrent(value.scope, value.generation, tx);
    await assertCurrent();
    return {
      identity: { id: row.github_user_id, login: row.github_login },
      assertCurrent,
    };
  }
  async gitAuthor(scope: CloudGithubConnectionScope, tx: Tx, preview?: PreviewDevelopmentIdentity) {
    // One snapshot binds the selected account and optional display name to
    // membership, without reading or decrypting credential material.
    // Zeros Internal holds the preview credential. A missing selection on a real
    // Cloud connection still means no author, even when a profile exists.
    const fallback = preview ? `, NOT EXISTS (SELECT 1 FROM cloud_github_credentials other
      WHERE ${cloudGithubCredentialRowsSql("other", "m.org_id", "m.user_id", this.accountConnection)}) AS preview_only` : "";
    const row = (await tx.query<{ selected_id: string | null; selected_login: string | null; preview_only?: boolean;
      github_user_id: string | null; github_login: string; git_author_name: string | null }>(`SELECT
        c.github_user_id AS selected_id,c.github_login AS selected_login,a.github_user_id,a.github_login,a.git_author_name${fallback}
      FROM organization_members m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.org_id
      LEFT JOIN cloud_github_selections s ON s.org_id=m.org_id AND s.owner_user_id=m.user_id
      LEFT JOIN cloud_github_credentials c ON ${this.accountConnection ? selectedCloudGithubCredentialSql("c", "s", true)
        : "c.org_id=m.org_id AND c.owner_user_id=m.user_id AND c.method=s.selected_method"}
      LEFT JOIN github_authorizations a ON a.owner_user_id=m.user_id AND a.app_variant='github.com'
      WHERE m.org_id=$1 AND m.user_id=$2 AND u.auth_status='active' AND u.deleted_at IS NULL
        AND o.deleted_at IS NULL AND cloud_organization_enabled(o)`, [scope.organizationId, scope.userId])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Organization not found.");
    if (row.selected_id && row.selected_login) return githubGitAuthor(row, { id: row.selected_id, login: row.selected_login });
    return row.preview_only ? githubGitAuthor(row) : null;
  }
  async fingerprint(scope: CloudGithubConnectionScope, tx?: Tx): Promise<string> {
    return tx ? this.generation(tx, scope) : withSystemTx(this.pool, tx => this.generation(tx, scope));
  }
  /** `credentialRow`: the row a credential snapshot read. A rotation claimed on it since (GitHub may already have retired
   * its access token) or saved since refuses the hand-out as `github_refresh_pending`; asking again waits for it. So does
   * a lease that appeared and lapsed in between: asked again, the token serves marked renewalUncertain (no hold). */
  async assertCurrent(
    scope: CloudGithubConnectionScope,
    generation: string,
    tx?: Tx,
    credentialRow?: CloudGithubCredentialRow,
  ): Promise<void> {
    if (!credentialRow) {
      if ((await this.fingerprint(scope, tx)) !== generation) throw changed();
      return;
    }
    const checked = await (tx ? this.generationRows(tx, scope) : withSystemTx(this.pool, tx => this.generationRows(tx, scope)));
    if (checked.generation !== generation) throw changed();
    const row = checked.rows.find(row => row.id === credentialRow.id);
    if (!row) throw changed();
    if (row.version !== credentialRow.version || row.renewing || (row.leased && credentialRow.leased === false)) throw refreshPending();
  }
  async lockCurrent(
    tx: Tx,
    scope: CloudGithubConnectionScope,
    generation: string,
  ): Promise<void> {
    await this.lockAccountScope(tx, scope);
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended(format('["%s","%s"]',$1::uuid::text,$2::uuid::text),0)) /* lock_purpose='cloud-github-connection' */`,
      [scope.organizationId, scope.userId],
    );
    if ((await this.generation(tx, scope)) !== generation)
      throw changed();
  }
  async status(
    scope: CloudGithubConnectionScope,
  ): Promise<CloudGithubConnectionStatus> {
    return this.summary(await this.read(scope));
  }
  /** One read: the summary and, when it needs no renewal, the selected credential (else null). */
  async statusCredential(
    scope: CloudGithubConnectionScope,
  ): Promise<{ status: CloudGithubConnectionStatus; credential: CloudGithubCredentialSnapshot | null }> {
    const value = await this.read(scope);
    let credential: CloudGithubCredentialSnapshot | null = null;
    try { if (value.actor.selected_method) credential = this.usable(scope, value); } catch { /* The full credential path answers it. */ }
    return { status: this.summary(value), credential };
  }
  private summary(value: Snapshot): CloudGithubConnectionStatus {
    const method = (kind: CloudGithubMethod) => {
      const row = value.rows.find((row) => row.method === kind);
      return row
        ? {
            configured: true,
            login: row.github_login,
            expiresAt: row.expires_at?.getTime() ?? null,
            health:
              row.method === "pat" &&
              row.expires_at &&
              row.expires_at.getTime() <= Date.now()
                ? ("expired" as const)
                : ("connected" as const),
          }
        : { configured: false, health: "not-connected" as const };
    };
    return {
      generation: value.generation,
      selectedMethod: value.actor.selected_method,
      methods: { "github-app": method("github-app"), pat: method("pat") },
    };
  }
  /** Another organization reads the account's row, which changes only under Personal's lock: an
   * organization's lock also holds Personal's, always taken first so the two cannot deadlock. */
  private async lockAccountScope(tx: Tx, scope: CloudGithubConnectionScope): Promise<void> {
    const personal = this.accountConnection ? await this.accountScope(tx, scope.userId.toLowerCase()) : null;
    if (personal && personal.organizationId !== scope.organizationId.toLowerCase())
      await tx.query(LOCK_SQL, [personal.organizationId, personal.userId]);
  }
  private locked<T>(scope: CloudGithubConnectionScope, action: (tx: Tx) => Promise<T>): Promise<T> {
    return withSystemTx(this.pool, async (tx) => {
      await this.lockAccountScope(tx, scope);
      // Short mutation-only lock; no provider I/O occurs while it is held.
      // Canonical UUIDs share the existing JSON lock key across spellings.
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(format('["%s","%s"]',$1::uuid::text,$2::uuid::text),0)) /* lock_purpose='cloud-github-connection' */`,
        [scope.organizationId, scope.userId],
      );
      return action(tx);
    });
  }
  private async edit<T>(
    scope: CloudGithubConnectionScope,
    expected: string,
    action: (tx: Tx, value: Snapshot) => Promise<T>,
  ): Promise<T> {
    return this.locked(scope, async (tx) => {
      const value = await this.snapshot(tx, scope);
      if (value.generation !== expected) throw changed();
      return action(tx, value);
    });
  }
  /** A write to one credential row runs under that row's own scope lock. Another organization
   * reads the account's row, which Personal's lock (and the row's version and lease) guards. */
  private editRow<T>(scope: CredentialScope, expected: string, row: Row, action: (tx: Tx) => Promise<T>): Promise<T> {
    if (sameScope(scope, row)) return this.edit(scope, expected, action);
    return this.locked(ownerScope(row), async (tx) => {
      if (await this.generation(tx, scope) !== expected) throw changed();
      return action(tx);
    });
  }
  private async selection(
    tx: Tx,
    scope: CloudGithubConnectionScope,
    method: CloudGithubMethod | null,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO cloud_github_selections(org_id,owner_user_id,selected_method,generation) VALUES($1,$2,$3,gen_random_uuid())
      ON CONFLICT(org_id,owner_user_id) DO UPDATE SET selected_method=EXCLUDED.selected_method,generation=EXCLUDED.generation`,
      [scope.organizationId, scope.userId, method],
    );
    await tx.query(
      `UPDATE cloud_v2_workspaces SET login_revision=login_revision+1
      WHERE org_id=$1 AND creator_user_id=$2 AND state<>'deleted'`,
      [scope.organizationId, scope.userId],
    );
    await tx.query("SELECT pg_notify('zeros_cloud_v2_logins',$1)", [
      JSON.stringify({
        organizationId: scope.organizationId,
        ownerUserId: scope.userId,
      }),
    ]);
  }
  async save(
    scope: CloudGithubConnectionScope,
    expected: string,
    identity: CloudGithubAccount,
    material: CloudGithubCredential,
    checkAuthority?: (tx: Tx) => Promise<void>,
    /** `select: false` stores the credential and leaves the selected method as it is. */
    options: { select?: boolean } = {},
  ): Promise<string> {
    if (
      !/^[1-9][0-9]{0,15}$/.test(identity.id) ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(identity.login)
    )
      throw expired();
    return this.edit(scope, expected, async (tx, value) => {
      await checkAuthority?.(tx);
      assertMethodIdentity(value, material.method, identity);
      const seal = {
        id: randomUUID(),
        generation: randomUUID(),
        organizationId: value.scope.organizationId,
        userId: value.scope.userId,
        method: material.method,
        version: 1,
        keyVersion: this.keys.currentKeyVersion,
      };
      const envelope = sealGithubCredential(material, seal, this.keys);
      await this.selection(tx, value.scope, options.select === false ? value.actor.selected_method : material.method);
      await tx.query(
        `INSERT INTO cloud_github_credentials(id,org_id,owner_user_id,method,generation,github_user_id,github_login,
        version,key_version,nonce,ciphertext,auth_tag,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10,$11,$12)
        ON CONFLICT(org_id,owner_user_id,method) DO UPDATE SET id=EXCLUDED.id,generation=EXCLUDED.generation,
        github_user_id=EXCLUDED.github_user_id,github_login=EXCLUDED.github_login,version=1,key_version=EXCLUDED.key_version,
        nonce=EXCLUDED.nonce,ciphertext=EXCLUDED.ciphertext,auth_tag=EXCLUDED.auth_tag,expires_at=EXCLUDED.expires_at,
        refresh_lease=NULL,refresh_lease_until=NULL,updated_at=now()`,
        [
          seal.id,
          seal.organizationId,
          seal.userId,
          material.method,
          seal.generation,
          identity.id,
          identity.login,
          seal.keyVersion,
          envelope.nonce,
          envelope.ciphertext,
          envelope.authTag,
          material.expiresAt === null ? null : new Date(material.expiresAt),
        ],
      );
      return seal.id;
    });
  }
  async select(
    scope: CloudGithubConnectionScope,
    expected: string,
    method: CloudGithubMethod,
    verifyPat: (token: string, githubUserId: string) => Promise<void>,
  ): Promise<void> {
    if (method === "pat") {
      const snapshot = await this.read(scope);
      if (snapshot.generation !== expected) throw changed();
      const { row, material } = this.selectedCredential(snapshot, undefined, method);
      await verifyPat(material.accessToken, row.github_user_id);
    }
    await this.edit(scope, expected, async (tx, value) => {
      const row = value.rows.find(row => row.method === method);
      if (!row) throw required();
      assertMethodIdentity(value, method, { id: row.github_user_id, login: row.github_login });
      await this.selection(tx, value.scope, method);
    });
  }
  /** Cloud uses no method until one is selected again; saved credentials stay. */
  async deselect(scope: CloudGithubConnectionScope, expected: string): Promise<void> {
    await this.edit(scope, expected, async (tx, value) => {
      await this.selection(tx, value.scope, null);
    });
  }
  async patSaveGuard(scope: CloudGithubConnectionScope, expected: string) {
    const readRevision = async (tx: Tx) => (await tx.query<{ revision: string }>(
      "SELECT revision FROM cloud_github_pat_removals WHERE org_id=$1 AND owner_user_id=$2",
      [scope.organizationId, scope.userId],
    )).rows[0]?.revision;
    const beforeValidation = await this.edit(scope, expected, readRevision);
    return async (tx: Tx) => {
      if (await readRevision(tx) !== beforeValidation) throw changed();
    };
  }
  async disconnect(
    scope: CloudGithubConnectionScope,
    expected: string,
    method: CloudGithubMethod,
  ): Promise<void> {
    const leftovers = await this.edit(scope, expected, async (tx, value): Promise<AppCredential[]> => {
      // A Mac-only PAT removal confirms the empty slot under the lock. Preserve
      // the generation for an unrelated App exchange waiting to commit.
      if (method === "pat" && value.actor.selected_method !== "pat" && !value.rows.some(row => row.method === "pat")) {
        await tx.query(
          `INSERT INTO cloud_github_pat_removals(org_id, owner_user_id) VALUES ($1,$2)
           ON CONFLICT (org_id, owner_user_id) DO UPDATE SET revision=EXCLUDED.revision`,
          [scope.organizationId, scope.userId],
        );
        return [];
      }
      const account = method === "github-app" && this.accountConnection;
      const personal = account && (await this.accountScope(tx, value.scope.userId))?.organizationId === value.scope.organizationId;
      // The account's connection serves every organization: only Personal (or Disconnect
      // everywhere) removes it, and another organization only stops using it.
      if (!account || personal) await tx.query(
        "DELETE FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2 AND method=$3",
        [scope.organizationId, scope.userId, method],
      );
      await this.selection(
        tx,
        value.scope,
        value.actor.selected_method === method
          ? null
          : value.actor.selected_method,
      );
      if (!personal) return [];
      await this.bumpAllLogins(tx, value.scope.userId);
      return this.removeLeftovers(tx, value.scope);
    });
    await this.retirePairs(leftovers);
  }
  async beginOauth(
    scope: CloudGithubConnectionScope,
    expected: string,
    state: string,
    verifier: string,
    account?: { intent: GithubAccountIntent; expectedGithubUserId: string | null },
  ): Promise<string> {
    return this.edit(scope, expected, async (tx, value) => {
      // Starting a new attempt invalidates older callbacks without changing the
      // selected method or discarding its usable credential.
      await this.selection(tx, value.scope, value.actor.selected_method);
      const generation = await this.generation(tx, scope);
      await tx.query(
        "DELETE FROM cloud_github_oauth_states WHERE org_id=$1 AND owner_user_id=$2",
        [scope.organizationId, scope.userId],
      );
      await tx.query(
        `INSERT INTO cloud_github_oauth_states(state_hash,org_id,owner_user_id,expected_generation,pkce_verifier,expires_at,
          account_intent,expected_github_user_id)
        VALUES($1,$2,$3,$4,$5,now()+make_interval(secs => $8),$6,$7)`,
        [
          createHash("sha256").update(state).digest(),
          scope.organizationId,
          scope.userId,
          generation,
          verifier,
          account?.intent ?? null,
          account?.expectedGithubUserId ?? null,
          CLOUD_OAUTH_STATE_TTL_MS / 1000,
        ],
      );
      return generation;
    });
  }
  async consumeOauth(
    state: string,
  ): Promise<{
    scope: CloudGithubConnectionScope;
    expected: string;
    verifier: string;
    startedAt: Date;
    account?: { intent: GithubAccountIntent; expectedGithubUserId: string | null; startedAt: Date };
  }> {
    const row = await withSystemTx(
      this.pool,
      async (tx) =>
        (
          await tx.query<{
            org_id: string;
            owner_user_id: string;
            expected_generation: string;
            pkce_verifier: string;
            account_intent: GithubAccountIntent | null;
            expected_github_user_id: string | null;
            expires_at: Date;
          }>(
            `DELETE FROM cloud_github_oauth_states WHERE state_hash=$1 AND expires_at>now() RETURNING *`,
            [createHash("sha256").update(state).digest()],
          )
        ).rows[0],
    );
    if (!row)
      throw new HttpError(
        422,
        "oauth_state_expired",
        "This GitHub sign-in expired. Start again from Zeros.",
      );
    const scope = { organizationId: row.org_id, userId: row.owner_user_id };
    await this.assertCurrent(scope, row.expected_generation);
    const startedAt = new Date(row.expires_at.getTime() - CLOUD_OAUTH_STATE_TTL_MS);
    return {
      scope,
      expected: row.expected_generation,
      verifier: row.pkce_verifier,
      startedAt,
      ...(row.account_intent ? { account: { intent: row.account_intent, expectedGithubUserId: row.expected_github_user_id, startedAt } } : {}),
    };
  }
  async cancelOauth(
    scope: CloudGithubConnectionScope,
    expected: string,
  ): Promise<void> {
    await this.edit(scope, expected, async (tx, value) => {
      await this.selection(tx, value.scope, value.actor.selected_method);
      await tx.query(
        "DELETE FROM cloud_github_oauth_states WHERE org_id=$1 AND owner_user_id=$2",
        [scope.organizationId, scope.userId],
      );
    });
  }
  private selectedCredential(value: Snapshot, deviceAppId?: string, method = value.actor.selected_method) {
    const row = value.rows.find(row => deviceAppId
      ? row.id === deviceAppId && row.method === "github-app"
      : row.method === method);
    if (!row) throw required();
    try {
      return { row, material: openGithubCredential(
        { nonce: row.nonce, ciphertext: row.ciphertext, authTag: row.auth_tag }, binding(row), this.keys,
      ) };
    } catch { throw expired(); }
  }

  /** The caller owns a live source/context fence in this same transaction.
   * Renewal stays outside it so no database connection waits for GitHub. */
  /** `renewBelowMs`: credential() would renew a renewable App pair this close to expiry first (renewalFloor), so null. */
  async currentCredential(tx: Tx, scope: CloudGithubConnectionScope, renewBelowMs?: number): Promise<CloudGithubCredentialSnapshot | null> {
    return this.usable(scope, await this.snapshot(tx, scope), renewBelowMs);
  }
  private usable(scope: CloudGithubConnectionScope, value: Snapshot, renewBelowMs?: number): CloudGithubCredentialSnapshot | null {
    const { row, material } = this.selectedCredential(value), now = Date.now();
    const floor = renewalFloor(row, material, now, RENEW_MARGIN_MS, renewBelowMs, this.optionalRenewalHeld(row, now));
    if ((material.expiresAt !== null && material.expiresAt <= now + floor) ||
      (row.expires_at !== null && row.expires_at.getTime() <= now + floor) ||
      (row.refresh_lease !== null && !servesUnderLease(row)) || this.refreshes.has(row.id)) return null;
    return this.served(scope, value, row, material);
  }
  private served(scope: CloudGithubConnectionScope, value: Snapshot, row: Row, material: CloudGithubCredential): CloudGithubCredentialSnapshot {
    const checked = credentialRow(row);
    return { material, identity: { id: row.github_user_id, login: row.github_login }, generation: value.generation,
      assertCurrent: () => this.assertCurrent(scope, value.generation, undefined, checked), credentialRow: checked,
      ...(servesUnderLease(row) ? { renewalUncertain: true as const } : {}) };
  }

  /** A device proof can renew its owner's exact Personal App row after Pro ends. */
  deviceAppCredential(scope: CloudGithubConnectionScope, id: string, refresh: RefreshCloudGithub, rejected?: string) {
    return this.credential({ ...scope, [desktopAppRow]: id }, refresh, rejected);
  }

  async credential(
    scope: CredentialScope,
    refresh?: RefreshCloudGithub,
    failedTokenSha256?: string,
    minRemainingMs = RENEW_MARGIN_MS,
    /** Renew a renewable App pair this close to expiry, best effort: when that renewal fails, the current credential is
     * served under `minRemainingMs` alone, as without it. */
    renewBelowMs?: number,
  ): Promise<CloudGithubCredentialSnapshot> {
    return this.credentialBy(Date.now() + RENEWAL_WAIT_MS, scope, refresh, failedTokenSha256, minRemainingMs, renewBelowMs);
  }
  /** credential(), every wait for a renewal bounded by one `deadline` per read. */
  private async credentialBy(
    deadline: number,
    scope: CredentialScope,
    refresh?: RefreshCloudGithub,
    failedTokenSha256?: string,
    minRemainingMs = RENEW_MARGIN_MS,
    renewBelowMs?: number,
  ): Promise<CloudGithubCredentialSnapshot> {
    const again = () => this.credentialBy(deadline, scope, refresh, undefined, minRemainingMs, renewBelowMs);
    const value = await this.read(scope), { row, material } = this.selectedCredential(value, scope[desktopAppRow]);
    if (failedTokenSha256 === createHash("sha256").update(material.accessToken).digest("hex")) {
      const marked = await this.editRow(scope, value.generation, row, async tx => (await tx.query(
        "UPDATE cloud_github_credentials SET expires_at=LEAST(expires_at,now()),updated_at=now() WHERE id=$1 AND version=$2 RETURNING id",
        [row.id, row.version],
      )).rowCount);
      // A late report must not expire a concurrently rotated credential.
      if (!marked) return again();
      row.expires_at = new Date(0);
    }
    // This replica's renewal of the row may be past its claim, or even GitHub's rotation, before this read saw a lease.
    const inFlight = this.refreshes.get(row.id);
    if (inFlight) {
      await within(inFlight.catch(() => {}), deadline);
      return again();
    }
    const now = Date.now();
    // A rotation that returned a short-lived pair leaves refresh_lease_until set
    // without a lease: serve that pair until it expires instead of spending
    // another rotating token on every read.
    const coolingDown = row.refresh_lease === null && row.refresh_lease_until !== null && row.refresh_lease_until.getTime() > now;
    if (coolingDown && ((material.expiresAt !== null && material.expiresAt <= now) || (row.expires_at !== null && row.expires_at.getTime() <= now)))
      throw new HttpError(503, "github_refresh_pending", "GitHub is refreshing this connection. Try again shortly.");
    const due = (floor: number) => (material.expiresAt !== null && material.expiresAt <= now + floor) ||
      (row.expires_at !== null && row.expires_at.getTime() <= now + floor) ||
      (row.refresh_lease !== null && !servesUnderLease(row));
    if (!coolingDown && due(minRemainingMs)) {
      if (
        material.method !== "github-app" ||
        !refresh ||
        material.refreshExpiresAt <= now + RENEW_MARGIN_MS
      )
        throw expired();
      try { await within(this.renew(scope, value.generation, row, material, refresh), deadline); }
      catch (error) {
        // The lease this read saw live lapsed while it waited: read again, which may serve the confirmed token
        // (servesUnderLease). The next read sees it lapsed, so this happens once.
        if (error instanceof HttpError && error.code === "github_refresh_uncertain" && row.refresh_lease !== null && row.lease_lapsed === false)
          return again();
        throw error;
      }
      await this.assertCurrent(scope, value.generation);
      return this.credentialBy(deadline, scope);
    }
    // A held grant's early renewal (github-token-hold-v2) spends the rotation now, while the pair still serves.
    // Only a raised floor renews here: a cooling-down or unrenewable pair is served under `minRemainingMs` alone.
    // It is optional: when GitHub answers that the pair did not rotate, the pair is read again and served as it is, and
    // this replica does not retry that pair for OPTIONAL_RENEWAL_RETRY_MS. Another holder's renewal is joined like any
    // other. A lost answer leaves the lease: it is refused now, and readers wait for the lease (servesUnderLease).
    const early = renewalFloor(row, material, now, minRemainingMs, renewBelowMs, this.optionalRenewalHeld(row, now));
    if (refresh && material.method === "github-app" && early > minRemainingMs && due(early)) {
      try { await within(this.renew(scope, value.generation, row, material, refresh), deadline); }
      catch (error) {
        this.holdOptionalRenewal(row, Date.now());
        if (typeof error === "object" && error !== null && leftLeased.has(error)) throw error;
        return this.credentialBy(deadline, scope, refresh, undefined, minRemainingMs);
      }
      await this.assertCurrent(scope, value.generation);
      return this.credentialBy(deadline, scope);
    }
    // A renewal claimed or saved since this read (GitHub may have retired this token) is waited for by reading again.
    try { await this.assertCurrent(scope, value.generation, undefined, credentialRow(row)); }
    catch (error) {
      if (error instanceof HttpError && error.code === "github_refresh_pending" && Date.now() < deadline) return again();
      throw error;
    }
    return this.served(scope, value, row, material);
  }
  /** A browser attempt that began before a disconnect everywhere cannot save after it. */
  async assertNotDisconnectedSince(tx: Tx, userId: string, startedAt: Date): Promise<void> {
    if ((await tx.query(
      `SELECT 1 FROM github_audit_log WHERE owner_user_id=$1 AND action='github.account_connection.disconnected' AND created_at>=$2 LIMIT 1`,
      [userId, startedAt])).rowCount) throw changed();
  }
  /** The account's connection is its Personal organization's App row, readable without Pro. */
  async accountScope(tx: Tx, userId: string): Promise<CloudGithubConnectionScope | null> {
    const row = (await tx.query<{ id: string }>(
      `SELECT o.id FROM organizations o JOIN organization_members m ON m.org_id=o.id AND m.user_id=o.created_by
      JOIN users u ON u.id=o.created_by WHERE o.created_by=$1 AND o.is_personal AND o.deleted_at IS NULL
        AND u.auth_status='active' AND u.deleted_at IS NULL`, [userId])).rows[0];
    return row ? { organizationId: row.id, userId } : null;
  }
  /** `prefer`: an organization row id to move into the account connection, when it has none,
   * instead of the newest. */
  async account(userId: string, prefer?: string): Promise<GithubAccountRow | null> {
    const read = () => withSystemTx(this.pool, async (tx) => {
      const scope = await this.accountScope(tx, userId);
      if (!scope) return null;
      const row = (await tx.query<Row>(
        "SELECT * FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2 AND method='github-app'",
        [scope.organizationId, userId])).rows[0];
      if (!row) return { scope, row: null };
      return { scope, row: { id: row.id, githubUserId: row.github_user_id, login: row.github_login, material: this.openApp(row),
        // Only a held lease that lapsed is uncertain; a cool-down sets refresh_lease_until without one.
        leaseLapsed: !!row.refresh_lease && !!row.refresh_lease_until && row.refresh_lease_until.getTime() <= Date.now() } };
    });
    const value = await read();
    if (!value || value.row || !this.accountConnection || !await this.moveIntoAccount(userId, prefer)) return value;
    return read();
  }
  /** Moves an App row this person saved in another organization into the account connection
   * when it has none, resealed under Personal with its id and generation, so its legacy bindings
   * and that organization's fingerprint stay the same. The rest stay where they are, unused.
   * Personal's lock and then the row's own scope lock make it one move. True when the account
   * now has a connection. */
  private moveIntoAccount(userId: string, prefer?: string): Promise<boolean> {
    return withSystemTx(this.pool, async (tx) => {
      const personal = await this.accountScope(tx, userId);
      if (!personal) return false;
      // Reads usually find nothing movable, so only a movable row takes the lock and is read again under it.
      const seen = await this.moveCandidate(tx, personal, prefer);
      if (seen === null || seen === "connected") return seen === "connected";
      await tx.query(LOCK_SQL, [personal.organizationId, userId]);
      const candidate = await this.moveCandidate(tx, personal, prefer);
      if (candidate === null || candidate === "connected") return candidate === "connected";
      // A caller may hold that organization's lock in its own transaction while it reads, so
      // this never waits for it; a later read moves the row.
      if (!(await tx.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtextextended(format('["%s","%s"]',$1::uuid::text,$2::uuid::text),0)) AS locked /* lock_purpose='cloud-github-connection' */`,
        [candidate.row.org_id, userId])).rows[0]?.locked) return false;
      const row = (await tx.query<Row>("SELECT * FROM cloud_github_credentials WHERE id=$1 FOR UPDATE", [candidate.row.id])).rows[0];
      if (!row || row.org_id !== candidate.row.org_id || row.version !== candidate.row.version || renewing(row)) return false;
      const next = { ...binding(row), organizationId: personal.organizationId, version: row.version + 1, keyVersion: this.keys.currentKeyVersion };
      const sealed = sealGithubCredential(candidate.material, next, this.keys);
      await tx.query(
        "INSERT INTO cloud_github_selections(org_id,owner_user_id) VALUES($1,$2) ON CONFLICT(org_id,owner_user_id) DO NOTHING",
        [personal.organizationId, userId]);
      await tx.query(
        `UPDATE cloud_github_credentials SET org_id=$2,version=$3,key_version=$4,nonce=$5,ciphertext=$6,auth_tag=$7,
          refresh_lease=NULL,refresh_lease_until=NULL,updated_at=now() WHERE id=$1`,
        [row.id, personal.organizationId, next.version, next.keyVersion, sealed.nonce, sealed.ciphertext, sealed.authTag]);
      // Every organization selecting the App now uses this connection, as after a connect.
      await this.bumpAllLogins(tx, userId);
      await tx.query(
        `INSERT INTO github_audit_log(owner_user_id,actor_id,action,subject) VALUES($1,$1,'github.account_connection.saved',$2::jsonb)`,
        [userId, JSON.stringify({ intent: "move", outcome: "created" })]);
      return true;
    });
  }
  /** The row a move would take: the preferred or newest App row this person saved in an
   * organization they still belong to. Nothing moves unless those rows, Personal's PAT and the
   * PAT of every organization selecting the App all name one GitHub user, so a move never
   * switches an organization to another account; the person reconnects instead. */
  private async moveCandidate(tx: Tx, personal: CloudGithubConnectionScope, prefer?: string) {
    const rows = (await tx.query<Row & { updated_at: Date; app_selected: boolean }>(
      `SELECT c.*,COALESCE(s.selected_method='github-app',false) AS app_selected FROM cloud_github_credentials c
      LEFT JOIN cloud_github_selections s ON s.org_id=c.org_id AND s.owner_user_id=c.owner_user_id
      WHERE c.owner_user_id=$1 AND EXISTS (SELECT 1 FROM organization_members m JOIN organizations o ON o.id=m.org_id
        WHERE m.org_id=c.org_id AND m.user_id=$1 AND o.deleted_at IS NULL)`, [personal.userId])).rows;
    if (rows.some(row => row.method === "github-app" && row.org_id === personal.organizationId)) return "connected" as const;
    const apps = rows.filter(row => row.method === "github-app");
    const users = new Set([...apps, ...rows.filter(row => row.method === "pat" && (row.org_id === personal.organizationId || row.app_selected))]
      .map(row => row.github_user_id));
    if (!apps.length || users.size !== 1) return null;
    apps.sort((a, b) => Number(b.id === prefer) - Number(a.id === prefer)
      || b.updated_at.getTime() - a.updated_at.getTime() || (a.id < b.id ? -1 : 1));
    for (const row of apps) {
      // A renewal in progress finishes first; a later read moves the row.
      if (renewing(row)) return null;
      const material = this.openApp(row);
      if (material) return { row, material };
    }
    return null;
  }
  /** The account's connection ended: the App rows this person saved in other organizations end
   * with it, so no later read moves one back. Personal's lock is held; the rest follow in order. */
  private async removeLeftovers(tx: Tx, personal: CloudGithubConnectionScope): Promise<AppCredential[]> {
    const organizations = (await tx.query<{ org_id: string }>(
      "SELECT DISTINCT org_id FROM cloud_github_credentials WHERE owner_user_id=$1 AND method='github-app' AND org_id<>$2 ORDER BY org_id",
      [personal.userId, personal.organizationId])).rows;
    for (const { org_id: organizationId } of organizations) await tx.query(LOCK_SQL, [organizationId, personal.userId]);
    const removed = (await tx.query<Row>(
      "DELETE FROM cloud_github_credentials WHERE owner_user_id=$1 AND method='github-app' AND org_id<>$2 RETURNING *",
      [personal.userId, personal.organizationId])).rows;
    return removed.flatMap(row => this.openApp(row) ?? []);
  }
  /** A desktop now uses the account's connection instead of its organization's own App row, so
   * that row is removed and its pair retired, as a discarded standalone pair is. */
  async discardOrganizationApp(scope: CloudGithubConnectionScope, id: string): Promise<void> {
    const removed = await this.locked(scope, async (tx) => (await tx.query<Row>(
      `DELETE FROM cloud_github_credentials WHERE id=$1 AND org_id=$2 AND owner_user_id=$3 AND method='github-app'
        AND org_id<>${personalOrganizationSql("$3")} AND (refresh_lease IS NULL OR refresh_lease_until<=now()) RETURNING *`,
      [id, scope.organizationId, scope.userId])).rows);
    await this.retirePairs(removed.flatMap(row => this.openApp(row) ?? []));
  }
  /** After commit, and best effort: GitHub may be unreachable. */
  private async retirePairs(pairs: AppCredential[]): Promise<void> {
    const retire = this.retirePair;
    if (retire) await Promise.all(pairs.map(pair => retire(pair).catch(() => false)));
  }
  private openApp(row: Row): AppCredential | null {
    return openStoredGithubApp(row, this.keys);
  }
  /** The account row's token with at least `minRemainingMs` left, renewed under the row's lease when needed. */
  accountCredential(scope: CloudGithubConnectionScope, id: string, refresh: RefreshCloudGithub,
    options: { minRemainingMs?: number; rejected?: string } = {}) {
    return this.credential({ ...scope, [desktopAppRow]: id }, refresh, options.rejected, options.minRemainingMs);
  }
  /** Same-user saves replace the pair in place and keep the row's id and generation, so
   * every device and legacy binding keeps working; a switch issues a new id and generation. */
  async saveAccount(
    userId: string,
    input: {
      intent: GithubAccountSaveIntent;
      expectedGithubUserId?: string | null;
      /** The organization this save comes through (Personal by default). `expected` is its fingerprint,
       * its PAT must be for the same GitHub user, and only its selection follows `select`. */
      organizationId?: string;
      /** The organization's fingerprint when the caller pinned one. */
      expected?: string;
      /** When the browser attempt began: a disconnect since then ends it. */
      startedAt?: Date;
      select: boolean | "if-unset";
    },
    identity: CloudGithubAccount,
    material: AppCredential,
    inTransaction?: (tx: Tx, result: GithubAccountSaveResult) => Promise<void>,
  ): Promise<GithubAccountSaveResult> {
    if (!/^[1-9][0-9]{0,15}$/.test(identity.id) || !/^[A-Za-z0-9_.-]{1,100}$/.test(identity.login)) throw expired();
    const scope = await withSystemTx(this.pool, tx => this.accountScope(tx, userId));
    if (!scope) throw new HttpError(404, "not_found", "Organization not found.");
    return this.locked(scope, async (tx) => {
      const value = await this.snapshot(tx, { ...scope, [desktopAppRow]: "account" });
      const viaOther = !!input.organizationId && input.organizationId.toLowerCase() !== scope.organizationId;
      // Personal's lock first, as everywhere that takes both.
      if (viaOther) await tx.query(LOCK_SQL, [input.organizationId, userId]);
      const through = viaOther ? await this.snapshot(tx, { organizationId: input.organizationId!, userId }) : value;
      if (input.expected !== undefined && through.generation !== input.expected) throw changed();
      const row = value.rows.find(item => item.method === "github-app");
      const sameUser = row?.github_user_id === identity.id;
      if (row && input.intent === "adopt") throw new HttpError(409, "github_account_connected", "This account already has a GitHub connection.");
      if (input.startedAt) await this.assertNotDisconnectedSince(tx, userId, input.startedAt);
      // Only an explicit switch may change the GitHub user behind the connection.
      if ((input.intent === "reconnect" || input.intent === "connect") &&
        ((input.expectedGithubUserId && input.expectedGithubUserId !== identity.id) || (row && !sameUser)))
        throw accountMismatch(identity.login, row?.github_login);
      assertMethodIdentity(value, "github-app", identity);
      if (viaOther) assertMethodIdentity(through, "github-app", identity);
      const replaced = row ? this.openApp(row)?.accessToken : undefined;
      const switched = !!row && (input.intent === "switch" || !sameUser);
      const kept = row && !switched ? row : null;
      const seal = {
        id: kept?.id ?? randomUUID(),
        generation: kept?.generation ?? randomUUID(),
        organizationId: scope.organizationId,
        userId,
        method: "github-app" as const,
        version: kept ? kept.version + 1 : 1,
        keyVersion: this.keys.currentKeyVersion,
      };
      const envelope = sealGithubCredential(material, seal, this.keys);
      const selected = through.actor.selected_method;
      await this.selection(tx, through.scope, input.select === true ? "github-app"
        : input.select === "if-unset" ? selected ?? "github-app" : selected);
      if (viaOther) await this.selection(tx, scope, value.actor.selected_method);
      // Clearing the lease makes a rotation still in flight fail its compare-and-swap
      // and revoke what it minted, instead of overwriting this pair.
      await tx.query(
        `INSERT INTO cloud_github_credentials(id,org_id,owner_user_id,method,generation,github_user_id,github_login,
        version,key_version,nonce,ciphertext,auth_tag,expires_at) VALUES($1,$2,$3,'github-app',$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT(org_id,owner_user_id,method) DO UPDATE SET id=EXCLUDED.id,generation=EXCLUDED.generation,
        github_user_id=EXCLUDED.github_user_id,github_login=EXCLUDED.github_login,version=EXCLUDED.version,key_version=EXCLUDED.key_version,
        nonce=EXCLUDED.nonce,ciphertext=EXCLUDED.ciphertext,auth_tag=EXCLUDED.auth_tag,expires_at=EXCLUDED.expires_at,
        refresh_lease=NULL,refresh_lease_until=NULL,updated_at=now()`,
        [seal.id, seal.organizationId, userId, seal.generation, identity.id, identity.login, seal.version, seal.keyVersion,
          envelope.nonce, envelope.ciphertext, envelope.authTag, new Date(material.expiresAt)],
      );
      if (switched) await this.bumpAllLogins(tx, userId);
      const result: GithubAccountSaveResult = {
        id: seal.id,
        outcome: switched ? "switched" : row ? "replaced" : "created",
        ...(replaced && replaced !== material.accessToken ? { replacedAccessToken: replaced } : {}),
      };
      await inTransaction?.(tx, result);
      await tx.query(
        `INSERT INTO github_audit_log(owner_user_id,actor_id,action,subject) VALUES($1,$1,'github.account_connection.saved',$2::jsonb)`,
        [userId, JSON.stringify({ intent: input.intent, outcome: result.outcome })]);
      return result;
    });
  }
  /** Disconnect everywhere. One transaction removes this person's App rows in every
   * organization and pending browser attempts, ends every legacy binding and asks
   * every cloud workspace to sign in again. */
  async disconnectAccount(userId: string, inTransaction: (tx: Tx) => Promise<void>): Promise<AppCredential[]> {
    return withSystemTx(this.pool, async (tx) => {
      const personal = await this.accountScope(tx, userId);
      const organizations = (await tx.query<{ org_id: string }>(
        "SELECT DISTINCT org_id FROM cloud_github_credentials WHERE owner_user_id=$1 AND method='github-app'", [userId])).rows
        .map(row => row.org_id).filter(id => id !== personal?.organizationId).sort();
      // Personal first, then a fixed order, so concurrent edits of one scope cannot deadlock with this.
      for (const organizationId of [...(personal ? [personal.organizationId] : []), ...organizations])
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtextextended(format('["%s","%s"]',$1::uuid::text,$2::uuid::text),0)) /* lock_purpose='cloud-github-connection' */`,
          [organizationId, userId]);
      const removed = (await tx.query<Row>(
        "DELETE FROM cloud_github_credentials WHERE owner_user_id=$1 AND method='github-app' RETURNING *", [userId])).rows;
      const deselect = (await tx.query<{ org_id: string }>(
        "SELECT org_id FROM cloud_github_selections WHERE owner_user_id=$1 AND selected_method='github-app' ORDER BY org_id", [userId])).rows;
      for (const { org_id: organizationId } of deselect) await this.selection(tx, { organizationId, userId }, null);
      await tx.query("DELETE FROM cloud_github_oauth_states WHERE owner_user_id=$1", [userId]);
      await this.bumpAllLogins(tx, userId);
      await inTransaction(tx);
      await tx.query(
        `INSERT INTO github_audit_log(owner_user_id,actor_id,action,subject) VALUES($1,$1,'github.account_connection.disconnected',$2::jsonb)`,
        [userId, JSON.stringify({ scope: "everywhere", connections: removed.length })]);
      return removed.flatMap(row => this.openApp(row) ?? []);
    });
  }
  /** Why the account has no usable connection, from its latest connection event. */
  async accountMissingReason(scope: CloudGithubConnectionScope): Promise<"not_connected" | "expired" | "revoked"> {
    const latest = (await withSystemTx(this.pool, tx => tx.query<{ action: string; reason: string | null }>(
      `SELECT action,subject->>'reason' AS reason FROM github_audit_log WHERE owner_user_id=$1
        AND (action IN ('github.account_connection.saved','github.account_connection.disconnected')
          OR (action='github.cloud_credential.expired' AND subject->>'organizationId'=$2 AND subject->>'method'='github-app'))
      ORDER BY created_at DESC,id DESC LIMIT 1`, [scope.userId, scope.organizationId]))).rows[0];
    if (latest?.action === "github.account_connection.disconnected") return "revoked";
    if (latest?.action === "github.cloud_credential.expired") return latest.reason === "account_changed" ? "revoked" : "expired";
    return "not_connected";
  }
  /** Every cloud workspace of this person, in every organization, signs in again. */
  private async bumpAllLogins(tx: Tx, userId: string): Promise<void> {
    await tx.query("UPDATE cloud_v2_workspaces SET login_revision=login_revision+1 WHERE creator_user_id=$1 AND state<>'deleted'", [userId]);
    const organizations = (await tx.query<{ org_id: string }>(
      "SELECT org_id FROM organization_members WHERE user_id=$1 ORDER BY org_id", [userId])).rows;
    for (const { org_id: organizationId } of organizations)
      await tx.query("SELECT pg_notify('zeros_cloud_v2_logins',$1)", [JSON.stringify({ organizationId, ownerUserId: userId })]);
  }
  private optionalRenewalHeld(row: Pick<Row, "id" | "version">, now: number): boolean {
    return (this.optionalRenewalFailed.get(`${row.id}:${row.version}`) ?? 0) > now;
  }
  private holdOptionalRenewal(row: Pick<Row, "id" | "version">, now: number): void {
    for (const [key, until] of this.optionalRenewalFailed) if (until <= now) this.optionalRenewalFailed.delete(key);
    this.optionalRenewalFailed.set(`${row.id}:${row.version}`, now + OPTIONAL_RENEWAL_RETRY_MS);
  }
  private renew(
    scope: CloudGithubConnectionScope,
    generation: string,
    row: Row,
    material: AppCredential,
    refresh: RefreshCloudGithub,
  ): Promise<void> {
    const existing = this.refreshes.get(row.id);
    if (existing) return existing;
    const pending = this.refresh(
      scope,
      generation,
      row,
      material,
      refresh,
    ).finally(() => {
      if (this.refreshes.get(row.id) === pending) this.refreshes.delete(row.id);
    });
    this.refreshes.set(row.id, pending);
    return pending;
  }
  private async refresh(
    scope: CloudGithubConnectionScope,
    generation: string,
    row: Row,
    material: AppCredential,
    refresh: RefreshCloudGithub,
  ): Promise<void> {
    const lease = randomUUID();
    const claimed = await this.editRow(
      scope,
      generation,
      row,
      async (tx) =>
        (
          await tx.query(
            `UPDATE cloud_github_credentials
      SET refresh_lease=$3,refresh_lease_until=now()+make_interval(secs => $4) WHERE id=$1 AND version=$2 AND refresh_lease IS NULL RETURNING id`,
            [row.id, row.version, lease, REFRESH_LEASE_MS / 1000],
          )
        ).rowCount,
    );
    if (!claimed) {
      const deadline = Date.now() + RENEWAL_WAIT_MS;
      for (;;) {
        const current = await this.read(scope), live = current.rows.find(value => value.id === row.id);
        if (current.generation !== generation || !live) throw changed();
        // A reader can also arrive after the owner saved its pair but before it
        // confirmed the account; that row is current once the lease clears.
        if (!live.refresh_lease && (live.version > row.version
          || (live.refresh_lease_until && live.refresh_lease_until.getTime() > Date.now())
          || (live.expires_at && live.expires_at.getTime() > Date.now() + RENEW_MARGIN_MS))) return;
        // An expired lease may already have consumed its rotating token. Join
        // the existing owner only; never reclaim and replay its exchange.
        if (live.refresh_lease && live.lease_lapsed === true)
          throw new HttpError(503, "github_refresh_uncertain", "GitHub connection refresh could not be verified. Reconnect GitHub to restore new access.");
        const remaining = deadline - Date.now();
        if (!live.refresh_lease || remaining <= 0) break;
        await delay(Math.min(250, remaining));
      }
      throw new HttpError(
        503,
        "github_refresh_pending",
        "GitHub is refreshing this connection. Try again shortly.",
      );
    }
    const rotation = typeof refresh === "function" ? { exchange: refresh } : refresh;
    let next: AppCredential;
    try {
      next = await rotation.exchange(material);
    } catch (error) {
      // Only a definite answer settles the lease. A timeout or lost response may
      // have spent the refresh token, so that lease stays until it lapses.
      if (error instanceof HttpError && error.code === "github_authorization_expired")
        await this.retire(row, lease, "refresh_refused");
      else if (error instanceof HttpError && UNSPENT_REFRESH_ERRORS.has(error.code))
        await this.locked(ownerScope(row), tx => tx.query(
          "UPDATE cloud_github_credentials SET refresh_lease=NULL,refresh_lease_until=NULL WHERE id=$1 AND version=$2 AND refresh_lease=$3",
          [row.id, row.version, lease]));
      else if (typeof error === "object" && error !== null) leftLeased.add(error);
      throw error;
    }
    const nextBinding = {
      ...binding(row),
      version: row.version + 1,
      keyVersion: this.keys.currentKeyVersion,
    };
    const sealed = sealGithubCredential(next, nextBinding, this.keys);
    // GitHub has already spent the old refresh token, so the new pair is saved
    // before anything else can fail. Only this lease's row is compared: a
    // selection or OAuth change elsewhere must not discard the only live pair.
    // The lease stays held so no reader receives the token before its account
    // is confirmed.
    const saved = await this.locked(ownerScope(row), async (tx) => (await tx.query(
      `UPDATE cloud_github_credentials SET version=$3,key_version=$4,nonce=$5,ciphertext=$6,auth_tag=$7,
      expires_at=$8,updated_at=now() WHERE id=$1 AND version=$2 AND refresh_lease=$9 RETURNING id`,
      [
        row.id,
        row.version,
        nextBinding.version,
        nextBinding.keyVersion,
        sealed.nonce,
        sealed.ciphertext,
        sealed.authTag,
        new Date(next.expiresAt),
        lease,
      ],
    )).rowCount);
    const rotated = { ...row, version: nextBinding.version };
    const release = async () => {
      if (saved && await this.release(rotated, lease, next)) return;
      // A disconnect or reconnect replaced the row while GitHub rotated.
      await rotation.revoke?.(next.accessToken).catch(() => {});
      throw changed();
    };
    if (!saved) return release();
    let account: CloudGithubAccount | undefined;
    try {
      account = await rotation.identify?.(next.accessToken);
    } catch (error) {
      // A refresh token stays bound to its GitHub user, so an unconfirmed
      // rotated pair is still this account's. Keep it; never exchange again.
      await release();
      throw error;
    }
    if (account && account.id !== row.github_user_id) {
      await this.retire(rotated, lease, "account_changed");
      await rotation.revoke?.(next.accessToken).catch(() => {});
      throw changed();
    }
    await release();
  }
  private async release(row: Row, lease: string, next: AppCredential): Promise<boolean> {
    const cooldown = next.expiresAt <= Date.now() + RENEW_MARGIN_MS;
    return !!(await this.locked(ownerScope(row), async (tx) => (await tx.query(
      `UPDATE cloud_github_credentials SET refresh_lease=NULL,
        refresh_lease_until=CASE WHEN $4::boolean THEN now()+make_interval(secs => $5) END
      WHERE id=$1 AND version=$2 AND refresh_lease=$3 RETURNING id`,
      [row.id, row.version, lease, cooldown, RENEW_MARGIN_MS / 1000])).rowCount));
  }
  /** Removes an App row that can no longer be renewed, as Disconnect would, so
   * every reader is asked to connect again instead of waiting on its lease. */
  private async retire(row: Row, lease: string,
    reason: "refresh_refused" | "account_changed"): Promise<void> {
    const leftovers = await this.locked(ownerScope(row), async (tx): Promise<AppCredential[]> => {
      const removed = await tx.query(
        `DELETE FROM cloud_github_credentials WHERE id=$1 AND version=$2 AND refresh_lease=$3 RETURNING id`,
        [row.id, row.version, lease]);
      if (!removed.rowCount) return [];
      const selected = (await tx.query<{ selected_method: CloudGithubMethod | null }>(
        "SELECT selected_method FROM cloud_github_selections WHERE org_id=$1 AND owner_user_id=$2",
        [row.org_id, row.owner_user_id])).rows[0]?.selected_method ?? null;
      const owner = ownerScope(row);
      await this.selection(tx, owner, selected === row.method ? null : selected);
      await tx.query(
        `INSERT INTO github_audit_log(owner_user_id,action,subject) VALUES($1,'github.cloud_credential.expired',$2::jsonb)`,
        [row.owner_user_id, JSON.stringify({ organizationId: row.org_id, method: row.method, reason })]);
      // Every organization was using the account's connection.
      if (!this.accountConnection || row.method !== "github-app"
        || (await this.accountScope(tx, row.owner_user_id))?.organizationId !== row.org_id) return [];
      await this.bumpAllLogins(tx, row.owner_user_id);
      return this.removeLeftovers(tx, owner);
    });
    await this.retirePairs(leftovers);
  }
}
