import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withSystemTx, type Tx } from "../db.js";
import { HttpError } from "../authz.js";
import { isGithubAccessRevoked, isGithubTemporary } from "../github-availability.js";
import { CLOUD_SOURCE_ADMISSION_MS, CLOUD_SOURCE_GRACE_MS, CLOUD_SOURCE_RENEWAL_MS, CloudSourceTargetSchema, type CloudSourceProof } from "./source-authority.js";
import type { CloudV2Workspace } from "./store.js";
import { repositoryNameTaken } from "./workspace-repositories.js";
import { CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "./workspace-access.js";

export type GithubVerificationScope = {
  organizationId: string; userId: string; repositoryId: string; fingerprint: string;
};
export type GithubVerification = {
  verifiedAt: number | null;
  canonicalRepository?: string | null;
  /** Original database timestamp, used only to order canonical-name updates. */
  observedAt?: Date | null;
  retryAt: number;
  failures: number;
  failure: HttpError | null;
  claimId: string | null;
  claimUntil: number;
  claimStartedAt: number;
};
export type GithubVerificationResult =
  | { allowed: true; canonicalRepository?: string }
  | { allowed: false; temporary: boolean; error: HttpError; retryAfterMs: number };
export interface GithubVerificationStore {
  read(scope: GithubVerificationScope): Promise<GithubVerification | null>;
  backoff(scope: GithubVerificationScope): Promise<GithubVerification | null>;
  /** renewAfterMs below the admission window lets a renewal claim a positive
   * that is still in force; the positive stays readable during the claim. */
  claim(scope: GithubVerificationScope, renewAfterMs?: number): Promise<GithubVerification | null>;
  /** backoff(), then, only when it found none, claim() in the same transaction (`claim` present). */
  backoffThenClaim?(scope: GithubVerificationScope, renewAfterMs?: number): Promise<{ backoff: GithubVerification | null; claim?: GithubVerification | null }>;
  finish(scope: GithubVerificationScope, claimId: string, result: GithubVerificationResult): Promise<GithubVerification | null>;
  /** Ends a claim without recording an outcome. */
  release(scope: GithubVerificationScope, claimId: string): Promise<void>;
}

type Row = {
  verified_at: Date | null; retry_at: Date | null; failures: number;
  canonical_repository: string | null;
  failure_code: string | null; failure_status: HttpError["status"] | null;
  claim_id: string | null; claim_until: Date | null; claim_started_at: Date | null;
  database_now: Date;
};
const columns = "verified_at,canonical_repository,retry_at,failures,failure_code,failure_status,claim_id,claim_until,claim_started_at,clock_timestamp() AS database_now";
const params = (scope: GithubVerificationScope) => [scope.organizationId, scope.userId, scope.repositoryId, scope.fingerprint];
type WorkspaceSource = {
  repository: string; source: string; repository_id: string | null; source_count: number;
  verified_at: Date | null; failure_code: string | null; failure_status: HttpError["status"] | null; database_now: Date;
};
export type CloudGithubCatalogAuthority = {
  proof: CloudSourceProof; state: CloudV2Workspace["state"]; repository: string; sources: string;
  admission: { repositoryId: string; until: number; refreshAt: number } | null;
};
const sourceReviewRequired = () => new HttpError(409, "cloud_source_review_required", "This workspace needs its original source identities verified. Its files have been retained.");
function admission(rows: readonly WorkspaceSource[], started: number, retainPositive = false) {
  const primary = rows.find(row => row.source.toLowerCase() === row.repository.toLowerCase());
  if (!primary || rows.length > 100 || rows.length !== primary.source_count || rows.some(row =>
    !CloudSourceTargetSchema.safeParse({ repository: row.source, repositoryId: row.repository_id }).success))
    throw sourceReviewRequired();
  let until = Infinity, refreshAt = Infinity;
  const lifetime = retainPositive ? CLOUD_SOURCE_GRACE_MS : CLOUD_SOURCE_ADMISSION_MS;
  for (const row of rows) {
    const age = row.verified_at ? row.database_now.getTime() - row.verified_at.getTime() : -1;
    if (row.failure_code && (!retainPositive || !row.failure_status ||
      !isGithubTemporary(new HttpError(row.failure_status,row.failure_code,"Repository access could not be verified.")))) return null;
    if (age < 0 || age >= lifetime) return null;
    until = Math.min(until, started + lifetime - age);
    refreshAt = Math.min(refreshAt, started + CLOUD_SOURCE_ADMISSION_MS - CLOUD_SOURCE_RENEWAL_MS - age);
  }
  return { repositoryId: primary.repository_id!, until, refreshAt };
}

/** No timer, provider call or lock held across I/O. Short claims coalesce
 * replicas; CAS prevents a late result from replacing a newer observation. */
export class PostgresGithubVerificationStore implements GithubVerificationStore {
  constructor(private readonly pool: pg.Pool, private readonly now = () => Date.now()) {}

  /** Network requests require a fresh positive. Passive catalog reads may
   * retain one through temporary failure, with the original one-hour bound. */
  async workspaceAdmission(tx: Tx, workspaceId: string, scope: { organizationId: string; userId: string }, fingerprint: string, retainPositive = false) {
    const started = this.now();
    const { rows } = await tx.query<WorkspaceSource>(`SELECT w.repository,src.name AS source,s.repository_id::text,cardinality(w.source_repositories) AS source_count,
        v.verified_at,v.failure_code,v.failure_status,clock_timestamp() AS database_now
      FROM cloud_v2_workspaces w CROSS JOIN LATERAL unnest(w.source_repositories) src(name)
      LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=w.id AND s.source_repository=lower(src.name)
      LEFT JOIN cloud_github_source_verifications v ON v.org_id=w.org_id AND v.owner_user_id=$3
        AND v.repository_id=s.repository_id AND v.fingerprint=$4
      WHERE w.id=$1 AND w.org_id=$2 AND ${cloudV2ActorAccess("$3")} AND ${CLOUD_V2_LIVE_ACCESS} AND w.state NOT IN ('deleted','deleting')
      LIMIT 101`, [workspaceId, scope.organizationId, scope.userId, fingerprint]);
    return admission(rows, started, retainPositive);
  }

  /** These proofs stay inside the current catalog request. The final read
   * catches lost revocation notices before any protected metadata is released. */
  async catalogAuthority(tx: Tx, workspaceIds: readonly string[], scope: { organizationId: string; userId: string }, fingerprint: string) {
    const started = this.now();
    type CatalogRow = WorkspaceSource & {
      workspace_id: string; state: CloudV2Workspace["state"]; access_epoch: string; login_revision: string;
      live: boolean;
    };
    const { rows } = await tx.query<CatalogRow>(`WITH requested AS MATERIALIZED (
        SELECT w.id,w.org_id,w.creator_user_id,w.repository,w.source_repositories,w.state,
          w.access_epoch::text,w.login_revision::text,${CLOUD_V2_LIVE_ACCESS} AS live
        FROM cloud_v2_workspaces w WHERE w.id=ANY($1::uuid[]) AND w.org_id=$2 AND w.creator_user_id=$3
          AND w.state NOT IN ('deleted','deleting'))
      SELECT w.id AS workspace_id,w.repository,w.state,w.access_epoch,w.login_revision,w.live,
        src.name AS source,s.repository_id::text,cardinality(w.source_repositories) AS source_count,
        v.verified_at,v.failure_code,v.failure_status,clock_timestamp() AS database_now
      FROM requested w CROSS JOIN LATERAL (SELECT name,ordinality FROM unnest(w.source_repositories)
        WITH ORDINALITY src(name,ordinality) LIMIT 101) src
      LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=w.id AND s.source_repository=lower(src.name)
      LEFT JOIN cloud_github_source_verifications v ON v.org_id=w.org_id AND v.owner_user_id=w.creator_user_id
        AND v.repository_id=s.repository_id AND v.fingerprint=$4
      ORDER BY w.id,src.ordinality`, [workspaceIds, scope.organizationId, scope.userId, fingerprint]);
    const byWorkspace = new Map<string, CatalogRow[]>();
    for (const row of rows) {
      const sources = byWorkspace.get(row.workspace_id) ?? [];
      sources.push(row); byWorkspace.set(row.workspace_id, sources);
    }
    const result = new Map<string, CloudGithubCatalogAuthority | HttpError>();
    for (const id of workspaceIds) {
      try {
        const sources = byWorkspace.get(id) ?? [], first = sources[0];
        if (!first) throw sourceReviewRequired();
        if (!first.live) throw new HttpError(404, "not_found", "Cloud workspace not found.");
        const fresh = admission(sources, started,true);
        for (const source of sources) {
          if (!source.failure_code || !source.failure_status) continue;
          const error = new HttpError(source.failure_status, source.failure_code, "GitHub repository access could not be verified.");
          if (isGithubAccessRevoked(error)) throw error;
        }
        result.set(id, { proof: { accessEpoch: first.access_epoch, loginRevision: first.login_revision },
          state: first.state, repository: first.repository,
          sources: JSON.stringify(sources.map(row => [row.source.toLowerCase(), row.repository_id])), admission: fresh });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        result.set(id, error);
      }
    }
    return result;
  }

  private observation(row: Row | undefined, started: number): GithubVerification | null {
    if (!row) return null;
    // Translate server-clock ages at the start of the read. Slow DB responses
    // can shorten a lease, never make old permission evidence young again.
    const serverNow = row.database_now.getTime();
    const age = row.verified_at ? serverNow - row.verified_at.getTime() : -1;
    const remaining = (date: Date | null) => started + Math.max(0, (date?.getTime() ?? serverNow) - serverNow);
    return {
      verifiedAt: age >= 0 ? started - age : null,
      canonicalRepository: row.canonical_repository, observedAt: row.verified_at,
      retryAt: remaining(row.retry_at), failures: row.failures,
      failure: row.failure_code && row.failure_status ? new HttpError(row.failure_status, row.failure_code,
        "GitHub repository access could not be verified. Try again shortly.") : null,
      claimId: row.claim_id, claimUntil: remaining(row.claim_until),
      claimStartedAt: started - Math.max(0, serverNow - (row.claim_started_at?.getTime() ?? serverNow)),
    };
  }

  async read(scope: GithubVerificationScope, transaction?: Tx): Promise<GithubVerification | null> {
    const started = this.now();
    const read = (tx: Tx) => tx.query<Row>(
      `SELECT ${columns} FROM cloud_github_source_verifications
       WHERE org_id=$1 AND owner_user_id=$2 AND repository_id=$3 AND fingerprint=$4`, params(scope));
    const result = await (transaction ? read(transaction) : withSystemTx(this.pool, read));
    return this.observation(result.rows[0], started);
  }

  async claim(scope: GithubVerificationScope, renewAfterMs = CLOUD_SOURCE_ADMISSION_MS): Promise<GithubVerification | null> {
    const started = this.now();
    return this.observation((await withSystemTx(this.pool, tx => this.claimIn(tx, scope, renewAfterMs))).rows[0], started);
  }

  async backoffThenClaim(scope: GithubVerificationScope, renewAfterMs = CLOUD_SOURCE_ADMISSION_MS) {
    const started = this.now();
    const { backoff, claim } = await withSystemTx(this.pool, async tx => {
      const backoff = (await this.backoffIn(tx, scope)).rows[0];
      return { backoff, claim: backoff ? undefined : (await this.claimIn(tx, scope, renewAfterMs)).rows[0] };
    });
    return { backoff: this.observation(backoff, started), ...(backoff ? {} : { claim: this.observation(claim, started) }) };
  }

  private claimIn(tx: Tx, scope: GithubVerificationScope, renewAfterMs: number) {
    return tx.query<Row>(
      `INSERT INTO cloud_github_source_verifications AS v
         (org_id,owner_user_id,repository_id,fingerprint,claim_id,claim_started_at,claim_until)
       VALUES($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+interval '60 seconds')
       ON CONFLICT(org_id,owner_user_id,repository_id) DO UPDATE SET
         verified_at=CASE WHEN v.fingerprint=EXCLUDED.fingerprint THEN v.verified_at END,
         canonical_repository=CASE WHEN v.fingerprint=EXCLUDED.fingerprint THEN v.canonical_repository END,
         failure_code=CASE WHEN v.fingerprint=EXCLUDED.fingerprint THEN v.failure_code END,
         failure_status=CASE WHEN v.fingerprint=EXCLUDED.fingerprint THEN v.failure_status END,
         failures=CASE WHEN v.fingerprint=EXCLUDED.fingerprint THEN v.failures ELSE 0 END,
         retry_at=CASE WHEN v.fingerprint=EXCLUDED.fingerprint THEN v.retry_at END,
         fingerprint=EXCLUDED.fingerprint,claim_id=EXCLUDED.claim_id,
         claim_started_at=EXCLUDED.claim_started_at,claim_until=EXCLUDED.claim_until
       WHERE v.fingerprint<>EXCLUDED.fingerprint OR
         ((v.claim_until IS NULL OR v.claim_until<=clock_timestamp()) AND (v.retry_at IS NULL OR v.retry_at<=clock_timestamp())
           AND (v.verified_at IS NULL OR v.failure_code IS NOT NULL OR v.verified_at<=clock_timestamp()-make_interval(secs=>$6::double precision/1000)))
       RETURNING ${columns}`, [...params(scope), randomUUID(), Math.min(renewAfterMs, CLOUD_SOURCE_ADMISSION_MS)]);
  }

  async release(scope: GithubVerificationScope, claimId: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_github_source_verifications SET claim_id=NULL,claim_started_at=NULL,claim_until=NULL
       WHERE org_id=$1 AND owner_user_id=$2 AND repository_id=$3 AND fingerprint=$4 AND claim_id=$5`, [...params(scope), claimId]));
  }

  async backoff(scope: GithubVerificationScope): Promise<GithubVerification | null> {
    const started = this.now();
    return this.observation((await withSystemTx(this.pool, tx => this.backoffIn(tx, scope))).rows[0], started);
  }

  private backoffIn(tx: Tx, scope: GithubVerificationScope) {
    return tx.query<Row>(
      `SELECT ${columns} FROM cloud_github_source_verifications
       WHERE org_id=$1 AND owner_user_id=$2 AND fingerprint=$3 AND retry_at>clock_timestamp()
         AND failure_code IN ('github_rate_limited','github_unavailable')
       ORDER BY retry_at DESC LIMIT 1`, [scope.organizationId, scope.userId, scope.fingerprint]);
  }

  async finish(scope: GithubVerificationScope, claimId: string, outcome: GithubVerificationResult): Promise<GithubVerification | null> {
    const started = this.now();
    const result = await withSystemTx(this.pool, async tx => {
      const result = await tx.query<Row & { previous_name: string | null }>(
      `UPDATE cloud_github_source_verifications SET
         verified_at=CASE WHEN $6 THEN claim_started_at WHEN $7 THEN verified_at END,
         canonical_repository=CASE WHEN $6 THEN $11 WHEN $7 THEN canonical_repository END,
         failure_code=$8,failure_status=$9,failures=CASE WHEN $6 THEN 0 ELSE least(failures+1,16) END,
         retry_at=CASE WHEN $6 THEN NULL ELSE clock_timestamp()+make_interval(secs=>$10::double precision/1000) END,
         claim_id=NULL,claim_started_at=NULL,claim_until=NULL
       FROM (SELECT canonical_repository AS previous_name FROM cloud_github_source_verifications
         WHERE org_id=$1 AND owner_user_id=$2 AND repository_id=$3) previous
       WHERE org_id=$1 AND owner_user_id=$2 AND repository_id=$3 AND fingerprint=$4 AND claim_id=$5
         AND claim_until>clock_timestamp()
       RETURNING ${columns},previous_name`, [...params(scope), claimId, outcome.allowed,
        !outcome.allowed && outcome.temporary, outcome.allowed ? null : outcome.error.code,
        outcome.allowed ? null : outcome.error.status, outcome.allowed ? 0 : outcome.retryAfterMs,
        outcome.allowed ? outcome.canonicalRepository ?? null : null]);
      if (result.rowCount && outcome.allowed && outcome.canonicalRepository && outcome.canonicalRepository !== result.rows[0]!.previous_name)
        await repositoryNameTaken(tx, scope.organizationId, scope.userId, scope.repositoryId, outcome.canonicalRepository);
      if (result.rowCount && !outcome.allowed && isGithubAccessRevoked(outcome.error)) {
        // Requests already read this revision with their worker/session proof.
        // A missed NOTIFY must not preserve another replica's positive cache.
        await tx.query(`UPDATE cloud_v2_workspaces w SET login_revision=login_revision+1
          WHERE w.org_id=$1 AND w.creator_user_id=$2 AND w.state NOT IN ('deleted','deleting')
            AND EXISTS (SELECT 1 FROM cloud_v2_github_sources s WHERE s.workspace_id=w.id AND s.repository_id=$3)`,
          [scope.organizationId, scope.userId, scope.repositoryId]);
        await tx.query("SELECT pg_notify('zeros_cloud_github_access',$1)", [JSON.stringify({
          organizationId: scope.organizationId, ownerUserId: scope.userId, claimId,
        })]);
      }
      return result;
    });
    return this.observation(result.rows[0], started);
  }
}
