import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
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
type CredentialScope = CloudGithubConnectionScope & { [desktopAppRow]?: string };
export interface CloudGithubCredentialSnapshot {
  material: CloudGithubCredential;
  identity: CloudGithubAccount;
  generation: string;
  assertCurrent(): Promise<void>;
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
};
type Snapshot = {
  scope: CloudGithubConnectionScope;
  actor: Actor;
  generation: string;
  rows: Row[];
};
type FingerprintRow = Pick<Row,"id" | "method" | "generation" | "github_user_id">;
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
    + `Use one GitHub account for both, or disconnect the ${METHOD_NAMES[peerMethod]} in Personal → Integrations → GitHub.`;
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
const binding = (row: Row): CloudGithubCredentialBinding => ({
  id: row.id,
  organizationId: row.org_id,
  userId: row.owner_user_id,
  method: row.method,
  generation: row.generation,
  version: row.version,
  keyVersion: row.key_version,
});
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
  constructor(
    private readonly pool: pg.Pool,
    private readonly keys: CloudAgentCredentialKeys,
  ) {}

  private async snapshot(
    tx: Tx,
    scope: CredentialScope,
  ): Promise<Snapshot> {
    const { organizationId, userId, actor } = await this.confirmedActor(tx, scope);
    const rows = (
      await tx.query<Row>(
        "SELECT * FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2 ORDER BY method",
        [scope.organizationId, scope.userId],
      )
    ).rows;
    const generation = fingerprintOf(organizationId,userId,actor,rows);
    return { scope: { organizationId, userId }, actor, generation, rows };
  }

  /** The snapshot's generation alone: rechecks run around every GitHub call and never need credential material. */
  private async generation(tx: Tx, scope: CredentialScope): Promise<string> {
    const { organizationId, userId, actor } = await this.confirmedActor(tx, scope);
    const rows = (await tx.query<FingerprintRow>(`SELECT id,method,generation,github_user_id
      FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2 ORDER BY method`, [scope.organizationId, scope.userId])).rows;
    return fingerprintOf(organizationId,userId,actor,rows);
  }

  private async confirmedActor(tx: Tx, scope: CredentialScope) {
    const confirmed = (
      await tx.query<Actor & { organization_id: string; user_id: string }>(
        `SELECT ${actorColumns}
      FROM organization_members m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.org_id
      LEFT JOIN cloud_github_selections s ON s.org_id=m.org_id AND s.owner_user_id=m.user_id
      WHERE m.org_id=$1 AND m.user_id=$2 AND u.auth_status='active' AND u.deleted_at IS NULL
        AND o.deleted_at IS NULL AND (cloud_organization_enabled(o)
          OR ($3::boolean AND o.is_personal AND o.created_by=m.user_id))`,
        [scope.organizationId, scope.userId, !!scope[desktopAppRow]],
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
    const rows = (await tx.query<FingerprintRow & { owner_user_id: string }>(`SELECT owner_user_id,id,method,generation,github_user_id
      FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=ANY($2::uuid[]) ORDER BY owner_user_id,method`,[organizationId,userIds])).rows;
    const byUser = new Map<string,FingerprintRow[]>();
    for (const row of rows) { const values = byUser.get(row.owner_user_id) ?? []; values.push(row); byUser.set(row.owner_user_id,values); }
    return new Map(actors.map(({ organization_id,user_id,...actor }) => [user_id,fingerprintOf(organization_id,user_id,actor,byUser.get(user_id) ?? [])]));
  }
  private read(scope: CloudGithubConnectionScope) {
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
  async gitAuthor(scope: CloudGithubConnectionScope, tx: Tx) {
    // One snapshot binds the selected account and optional display name to
    // membership, without reading or decrypting credential material.
    const row = (await tx.query<{ selected_id: string | null; selected_login: string | null;
      github_user_id: string | null; github_login: string; git_author_name: string | null }>(`SELECT
        c.github_user_id AS selected_id,c.github_login AS selected_login,a.github_user_id,a.github_login,a.git_author_name
      FROM organization_members m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.org_id
      LEFT JOIN cloud_github_selections s ON s.org_id=m.org_id AND s.owner_user_id=m.user_id
      LEFT JOIN cloud_github_credentials c ON c.org_id=m.org_id AND c.owner_user_id=m.user_id AND c.method=s.selected_method
      LEFT JOIN github_authorizations a ON a.owner_user_id=m.user_id AND a.app_variant='github.com'
      WHERE m.org_id=$1 AND m.user_id=$2 AND u.auth_status='active' AND u.deleted_at IS NULL
        AND o.deleted_at IS NULL AND cloud_organization_enabled(o)`, [scope.organizationId, scope.userId])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Organization not found.");
    return row.selected_id && row.selected_login ? githubGitAuthor(row, { id: row.selected_id, login: row.selected_login }) : null;
  }
  async fingerprint(scope: CloudGithubConnectionScope, tx?: Tx): Promise<string> {
    return tx ? this.generation(tx, scope) : withSystemTx(this.pool, tx => this.generation(tx, scope));
  }
  async assertCurrent(
    scope: CloudGithubConnectionScope,
    generation: string,
    tx?: Tx,
  ): Promise<void> {
    if ((await this.fingerprint(scope, tx)) !== generation) throw changed();
  }
  async lockCurrent(
    tx: Tx,
    scope: CloudGithubConnectionScope,
    generation: string,
  ): Promise<void> {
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
  private locked<T>(scope: CloudGithubConnectionScope, action: (tx: Tx) => Promise<T>): Promise<T> {
    return withSystemTx(this.pool, async (tx) => {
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
    await this.edit(scope, expected, async (tx, value) => {
      // A Mac-only PAT removal confirms the empty slot under the lock. Preserve
      // the generation for an unrelated App exchange waiting to commit.
      if (method === "pat" && value.actor.selected_method !== "pat" && !value.rows.some(row => row.method === "pat")) {
        await tx.query(
          `INSERT INTO cloud_github_pat_removals(org_id, owner_user_id) VALUES ($1,$2)
           ON CONFLICT (org_id, owner_user_id) DO UPDATE SET revision=EXCLUDED.revision`,
          [scope.organizationId, scope.userId],
        );
        return;
      }
      await tx.query(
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
    });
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
  async currentCredential(tx: Tx, scope: CloudGithubConnectionScope): Promise<CloudGithubCredentialSnapshot | null> {
    return this.usable(scope, await this.snapshot(tx, scope));
  }
  private usable(scope: CloudGithubConnectionScope, value: Snapshot): CloudGithubCredentialSnapshot | null {
    const { row, material } = this.selectedCredential(value);
    if ((material.expiresAt !== null && material.expiresAt <= Date.now() + 60_000) ||
      (row.expires_at !== null && row.expires_at.getTime() <= Date.now() + 60_000) || row.refresh_lease !== null) return null;
    return { material, identity: { id: row.github_user_id, login: row.github_login }, generation: value.generation,
      assertCurrent: () => this.assertCurrent(scope, value.generation) };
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
  ): Promise<CloudGithubCredentialSnapshot> {
    const value = await this.read(scope), { row, material } = this.selectedCredential(value, scope[desktopAppRow]);
    if (failedTokenSha256 === createHash("sha256").update(material.accessToken).digest("hex")) {
      const marked = await this.edit(scope, value.generation, async tx => (await tx.query(
        "UPDATE cloud_github_credentials SET expires_at=LEAST(expires_at,now()),updated_at=now() WHERE id=$1 AND version=$2 RETURNING id",
        [row.id, row.version],
      )).rowCount);
      // A late report must not expire a concurrently rotated credential.
      if (!marked) return this.credential(scope, refresh, undefined, minRemainingMs);
      row.expires_at = new Date(0);
    }
    const now = Date.now();
    // A rotation that returned a short-lived pair leaves refresh_lease_until set
    // without a lease: serve that pair until it expires instead of spending
    // another rotating token on every read.
    const coolingDown = row.refresh_lease === null && row.refresh_lease_until !== null && row.refresh_lease_until.getTime() > now;
    if (coolingDown && ((material.expiresAt !== null && material.expiresAt <= now) || (row.expires_at !== null && row.expires_at.getTime() <= now)))
      throw new HttpError(503, "github_refresh_pending", "GitHub is refreshing this connection. Try again shortly.");
    if (!coolingDown && (
      (material.expiresAt !== null && material.expiresAt <= now + minRemainingMs) ||
      (row.expires_at !== null && row.expires_at.getTime() <= now + minRemainingMs) ||
      row.refresh_lease !== null
    )) {
      if (
        material.method !== "github-app" ||
        !refresh ||
        material.refreshExpiresAt <= now + RENEW_MARGIN_MS
      )
        throw expired();
      await this.renew(scope, value.generation, row, material, refresh);
      await this.assertCurrent(scope, value.generation);
      return this.credential(scope);
    }
    await this.assertCurrent(scope, value.generation);
    return {
      material,
      identity: { id: row.github_user_id, login: row.github_login },
      generation: value.generation,
      assertCurrent: () => this.assertCurrent(scope, value.generation),
    };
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
  async account(userId: string): Promise<GithubAccountRow | null> {
    return withSystemTx(this.pool, async (tx) => {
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
  }
  private openApp(row: Row): AppCredential | null {
    try {
      const opened = openGithubCredential({ nonce: row.nonce, ciphertext: row.ciphertext, authTag: row.auth_tag }, binding(row), this.keys);
      return opened.method === "github-app" ? opened : null;
    } catch {
      return null;
    }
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
      /** The Personal organization's fingerprint when the caller pinned one. */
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
      if (input.expected !== undefined && value.generation !== input.expected) throw changed();
      const row = value.rows.find(item => item.method === "github-app");
      const sameUser = row?.github_user_id === identity.id;
      if (row && input.intent === "adopt") throw new HttpError(409, "github_account_connected", "This account already has a GitHub connection.");
      if (input.startedAt) await this.assertNotDisconnectedSince(tx, userId, input.startedAt);
      // Only an explicit switch may change the GitHub user behind the connection.
      if ((input.intent === "reconnect" || input.intent === "connect") &&
        ((input.expectedGithubUserId && input.expectedGithubUserId !== identity.id) || (row && !sameUser)))
        throw accountMismatch(identity.login, row?.github_login);
      assertMethodIdentity(value, "github-app", identity);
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
      const selected = value.actor.selected_method;
      await this.selection(tx, scope, input.select === true ? "github-app"
        : input.select === "if-unset" ? selected ?? "github-app" : selected);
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
    const claimed = await this.edit(
      scope,
      generation,
      async (tx) =>
        (
          await tx.query(
            `UPDATE cloud_github_credentials
      SET refresh_lease=$3,refresh_lease_until=now()+interval '45 seconds' WHERE id=$1 AND version=$2 AND refresh_lease IS NULL RETURNING id`,
            [row.id, row.version, lease],
          )
        ).rowCount,
    );
    if (!claimed) {
      const deadline = Date.now() + 10_000;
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
        if (live.refresh_lease && live.refresh_lease_until && live.refresh_lease_until.getTime() <= Date.now())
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
        await this.retire(scope, row, lease, "refresh_refused");
      else if (error instanceof HttpError && UNSPENT_REFRESH_ERRORS.has(error.code))
        await this.locked(scope, tx => tx.query(
          "UPDATE cloud_github_credentials SET refresh_lease=NULL,refresh_lease_until=NULL WHERE id=$1 AND version=$2 AND refresh_lease=$3",
          [row.id, row.version, lease]));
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
    const saved = await this.locked(scope, async (tx) => (await tx.query(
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
      if (saved && await this.release(scope, rotated, lease, next)) return;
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
      await this.retire(scope, rotated, lease, "account_changed");
      await rotation.revoke?.(next.accessToken).catch(() => {});
      throw changed();
    }
    await release();
  }
  private async release(scope: CloudGithubConnectionScope, row: Row, lease: string, next: AppCredential): Promise<boolean> {
    const cooldown = next.expiresAt <= Date.now() + RENEW_MARGIN_MS;
    return !!(await this.locked(scope, async (tx) => (await tx.query(
      `UPDATE cloud_github_credentials SET refresh_lease=NULL,
        refresh_lease_until=CASE WHEN $4::boolean THEN now()+make_interval(secs => $5) END
      WHERE id=$1 AND version=$2 AND refresh_lease=$3 RETURNING id`,
      [row.id, row.version, lease, cooldown, RENEW_MARGIN_MS / 1000])).rowCount));
  }
  /** Removes an App row that can no longer be renewed, as Disconnect would, so
   * every reader is asked to connect again instead of waiting on its lease. */
  private retire(scope: CloudGithubConnectionScope, row: Row, lease: string,
    reason: "refresh_refused" | "account_changed"): Promise<void> {
    return this.locked(scope, async (tx) => {
      const removed = await tx.query(
        `DELETE FROM cloud_github_credentials WHERE id=$1 AND version=$2 AND refresh_lease=$3 RETURNING id`,
        [row.id, row.version, lease]);
      if (!removed.rowCount) return;
      const selected = (await tx.query<{ selected_method: CloudGithubMethod | null }>(
        "SELECT selected_method FROM cloud_github_selections WHERE org_id=$1 AND owner_user_id=$2",
        [row.org_id, row.owner_user_id])).rows[0]?.selected_method ?? null;
      const owner = { organizationId: row.org_id, userId: row.owner_user_id };
      await this.selection(tx, owner, selected === row.method ? null : selected);
      await tx.query(
        `INSERT INTO github_audit_log(owner_user_id,action,subject) VALUES($1,'github.cloud_credential.expired',$2::jsonb)`,
        [row.owner_user_id, JSON.stringify({ organizationId: row.org_id, method: row.method, reason })]);
    });
  }
}
