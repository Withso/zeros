import type pg from "pg";
import { workspaceCheckoutPath } from "./workspace-layout.js";
import { z } from "zod";
import { withSystemTx, type Tx } from "../db.js";
import { HttpError } from "../authz.js";
import { GithubTemporaryError, isGithubAccessRevoked, isGithubTemporary } from "../github-availability.js";
import type { GithubVerification, GithubVerificationStore } from "./github-verification-store.js";
import type { GithubRepositoryAuthority, RepositoryRequest } from "../github-repository-authority.js";
import type { CloudV2Workspace } from "./store.js";
import { requireWorkspaceCreator } from "./workspace-access.js";

const repositorySchema = z.string().max(201).regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(value => value.split("/").every(part => part !== "." && part !== ".."));
const repositoryIdSchema = z.string().regex(/^[1-9][0-9]{0,15}$/).refine(value => Number.isSafeInteger(Number(value)));
export const CloudSourceTargetSchema = z.object({ repository: repositorySchema, repositoryId: repositoryIdSchema }).strict();
export type CloudSourceTarget = z.infer<typeof CloudSourceTargetSchema>;
export const CLOUD_SOURCE_ADMISSION_MS = 10 * 60_000;
export const CLOUD_SOURCE_RENEWAL_MS = 2 * 60_000;
// Worker HTTP requests allow ten seconds, including configuration after admission.
const VERIFICATION_WAIT_MS = 5_000;
export const CLOUD_SOURCE_REFRESH_MS = 10 * 60_000;
export const CLOUD_SOURCE_GRACE_MS = 60 * 60_000;
/** A source verification found the person's GitHub credential still renewing (a lease of up to 45 s, a cooldown of up
 * to 60 s). Nothing is stored, as that says nothing about the repository; for this long, this process refuses the
 * person's other verifications on that connection after their one stored read, instead of each claiming and polling. */
export const GITHUB_PENDING_BACKOFF_MS = 5_000;
const MAX_LEASES = 1024;
/** The person's GitHub credential is being renewed (github-connections-store): not an answer about any repository. */
const refreshPending = (error: unknown): boolean => error instanceof HttpError && error.code === "github_refresh_pending";
export class SourceLifetimeUnavailable extends HttpError {
  constructor() { super(503, "github_verification_expired", "Repository verification took too long. Try again."); }
}
// A revocation rejects concurrent checks with the same error. Only the original repository was denied.
// Keep its identity off the error object and out of every caller's response.
const revocationSources = new WeakMap<HttpError, { scope: RepositoryRequest; fingerprint: string }>();
export function isRepositoryAccessDenied(error: unknown, repositoryId?: string): boolean {
  if (!(error instanceof HttpError)) return false;
  const source = revocationSources.get(error);
  if (source && (source.scope.repositoryIds?.[0] ?? null) !== repositoryId) return false;
  return (error.status === 404 && error.code === "github_repository_unavailable") ||
    (error.status === 403 && error.code === "github_cloud_access_denied");
}

type SourceRevision = { id: number; invalidated?: HttpError; changed?: HttpError; pendingRevocations?: Map<string, HttpError> };
type SourceObservation = { scope: RepositoryRequest; fingerprint: string; revision: SourceRevision; until: number; recheckAt: number; refresh?: Promise<void> };
export type CloudSourceProof = { accessEpoch: string; loginRevision: string };
/** graceUntil is the earliest original verification time plus the grace across
 * every source; cached and grace continuations repeat it, never extend it. */
export type CloudSourceContinuation = { recheckAt: number; refresh?: Promise<void>; graceUntil?: number };
export type CloudViewerSourceProof = { fingerprint: string; until: number; recheckAt: number; continuation: boolean };
type SourceVerifier = Pick<GithubRepositoryAuthority, "check" | "fingerprintFor"> & {
  /** `current`: the verifier checked the connection still at `fingerprint` after its last GitHub exchange. */
  verify?(input: RepositoryRequest): Promise<{ fingerprint: string; repositories: readonly CloudSourceTarget[]; current?: boolean }>;
};
type WorkspaceLease = { proof: string; revision: SourceRevision; organizationId: string; userId: string; value: CloudSourceContinuation };

/** A confirmed positive is retained only for its exact person, connection and
 * repository identity. Temporary failures never move its one-hour deadline. */
/** Repositories one create checks at once, and verifications one person has at GitHub at once. */
export const CLOUD_SOURCE_PARALLEL = 4;

/** Runs `work` for each item, at most `limit` at a time, keeping order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0, failed: { error: unknown } | null = null;
  const runner = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await work(items[index]!, index); }
      catch (error) { failed ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  if (failed) throw (failed as { error: unknown }).error;
  return results;
}

export class CloudV2SourceAuthority {
  private readonly observations = new Map<string, GithubVerification>();
  private readonly flights = new Map<string, Promise<GithubVerification>>();
  private readonly workspaceLeases = new Map<string, WorkspaceLease>();
  private readonly workspaceFlights = new Map<string, Promise<CloudSourceContinuation>>();
  private readonly fingerprints = new Map<string, Promise<string>>();
  /** Verifications one person (and connection) has at GitHub now, and those waiting for a turn. */
  private readonly actorSlots = new Map<string, { active: number; waiting: (() => void)[] }>();
  private readonly backoffs = new Map<string, { until: number; error: HttpError }>();
  private readonly revisions = new Map<string, SourceRevision>();
  private nextRevision = 0;
  constructor(private readonly pool: pg.Pool, private readonly github: SourceVerifier,
    private readonly now = () => Date.now(),
    /** `tx`: the transaction that read the workspace's source names. */
    private readonly sourceTargets?: (workspace: CloudV2Workspace, sources: readonly string[], tx?: Tx) => Promise<readonly CloudSourceTarget[]>,
    private readonly verificationStore?: GithubVerificationStore,
    private readonly random = Math.random) {}

  private revision(scope: { organizationId?: string; userId: string }): SourceRevision {
    const key = JSON.stringify([scope.organizationId, scope.userId]);
    const current = this.revisions.get(key);
    if (current !== undefined) return current;
    if (this.revisions.size >= MAX_LEASES) this.revisions.delete(this.revisions.keys().next().value!);
    const value = { id: ++this.nextRevision };
    this.revisions.set(key, value);
    return value;
  }

  private assertRevision(scope: { organizationId?: string; userId: string }, revision: SourceRevision, fingerprint?: string): void {
    if (this.revisions.get(JSON.stringify([scope.organizationId, scope.userId])) !== revision) {
      // A replacement connection can share this revision until its login notification arrives.
      const source = revision.invalidated && revocationSources.get(revision.invalidated);
      if (revision.invalidated && (!source || source.fingerprint === fingerprint)) throw revision.invalidated;
      revision.changed ??= new HttpError(409, "github_authorization_changed", "GitHub authorization changed. Try again.");
      throw revision.changed;
    }
  }

  async repository(organizationId: string, userId: string, repository: string): Promise<void> {
    await this.observeRepository(organizationId, userId, repository);
  }
  async repositories(organizationId: string, userId: string, repositories: readonly string[]): Promise<void> {
    await this.observeSources(organizationId, userId, repositories);
  }
  /** renew is for a create's requested repository, whose lifecycle and hello
   * follow within seconds, and for the Create page's intent to create. */
  /** `parallel` (a project's create): check its repositories together, a few at a time; others keep their order. */
  async targets(organizationId: string, userId: string, targets: readonly CloudSourceTarget[], renew = false, options: { nameDenied?: boolean; parallel?: boolean } = {}): Promise<void> {
    const parsed = z.array(CloudSourceTargetSchema).min(1).max(100).safeParse(targets);
    if (!parsed.success) throw new HttpError(409, "cloud_source_review_required", "The original source identities could not be verified. Existing data has been retained.");
    await this.observeSources(organizationId, userId, parsed.data.map(target => target.repository), parsed.data.map(target => target.repositoryId), false, renew,
      0, false, options.nameDenied === true, options.parallel === true);
  }

  /** A reader uses their own connection, independently of the VM's Creator.
   * In particular, a failed refresh here must never retire the Creator's VM. */
  async viewer(organizationId: string, userId: string, targets: readonly CloudSourceTarget[], continuation: boolean, minimumRemainingMs = 0, requireFresh = false): Promise<CloudViewerSourceProof> {
    const parsed = z.array(CloudSourceTargetSchema).min(1).max(100).parse(targets);
    const observations = await this.observeSources(organizationId,userId,parsed.map(target => target.repository),
      parsed.map(target => target.repositoryId),continuation,false,minimumRemainingMs,requireFresh);
    const fingerprint = observations[0]!.fingerprint;
    if (observations.some(value => value.fingerprint !== fingerprint))
      throw new HttpError(409,"github_authorization_changed","GitHub authorization changed. Try again.");
    return { fingerprint,until: Math.min(...observations.map(value => value.until)),
      recheckAt: Math.min(...observations.map(value => value.recheckAt)),continuation };
  }

  private fingerprint(scope: RepositoryRequest): Promise<string> {
    const key = JSON.stringify([scope.organizationId, scope.userId, scope.owner]);
    const current = this.fingerprints.get(key);
    if (current) return current;
    const pending = this.github.fingerprintFor(scope).finally(() => {
      if (this.fingerprints.get(key) === pending) this.fingerprints.delete(key);
    });
    this.fingerprints.set(key, pending);
    return pending;
  }

  private fingerprintOnce(read: Map<string, Promise<string>>, scope: RepositoryRequest): Promise<string> {
    const key = JSON.stringify([scope.organizationId, scope.userId, scope.owner]);
    let pending = read.get(key);
    if (!pending) { pending = this.fingerprint(scope); pending.catch(() => {}); read.set(key, pending); }
    return pending;
  }

  private async observeSources(organizationId: string, userId: string, repositories: readonly string[], ids?: readonly string[], continuation = false, renew = false, minimumRemainingMs = 0, requireFresh = false,
    nameDenied = false, parallel = false): Promise<SourceObservation[]> {
    const sources = z.array(repositorySchema).min(1).max(100).safeParse(repositories);
    if (!sources.success || ids && (ids.length !== repositories.length || !z.array(repositoryIdSchema).safeParse(ids).success))
      throw new HttpError(403, "github_repository_invalid", "Repository access could not be verified.");
    const observations: SourceObservation[] = [];
    const deadline = this.now() + VERIFICATION_WAIT_MS;
    // Repositories of one owner share a connection: read its fingerprint once
    // before the observations and once after, not once per repository.
    const before = new Map<string, Promise<string>>(), after = new Map<string, Promise<string>>();
    // A project create's repositories are checked together, a few at a time, each denial naming its
    // repository. Every other caller keeps its exact order and timing: an earlier source that ends the
    // shared deadline, or a background renewal's denial, still decides the later ones.
    if (parallel || nameDenied) observations.push(...await mapBounded(sources.data, parallel ? CLOUD_SOURCE_PARALLEL : 1, (repository, index) =>
      this.observeRepository(organizationId, userId, repository, ids?.[index], continuation, deadline, before, renew, minimumRemainingMs, requireFresh)
        .catch(async error => {
          if (nameDenied && error instanceof HttpError && [403, 404].includes(error.status)) {
            // A parallel check may observe the denial before the denied repository's own check returns.
            const source = revocationSources.get(error);
            const deniedId = source?.scope.repositoryIds?.[0];
            const denied = !source ? repository : deniedId && ids && sources.data[ids.indexOf(deniedId)];
            if (!denied || (source && await this.waitFor(this.fingerprintOnce(after, source.scope), deadline) !== source.fingerprint))
              throw new HttpError(409, "github_authorization_changed", "GitHub authorization changed. Try again.");
            throw new HttpError(error.status, error.code, `You can't read ${denied} on GitHub, so this workspace can't be created. Ask for access or remove it from the project.`,
              { repository: denied });
          }
          throw error;
        })));
    else for (const [index, repository] of sources.data.entries()) observations.push(await this.observeRepository(organizationId, userId, repository, ids?.[index], continuation, deadline, before, renew, minimumRemainingMs,requireFresh));
    const assertLifetime = () => {
      if (observations.some(observation => observation.until - this.now() < minimumRemainingMs || observation.until <= this.now()))
        throw new SourceLifetimeUnavailable();
    };
    assertLifetime();
    for (const observation of observations) {
      if (await this.waitFor(this.fingerprintOnce(after, observation.scope), deadline) !== observation.fingerprint)
        throw new HttpError(409, "github_authorization_changed", "GitHub authorization changed. Try again.");
    }
    for (const observation of observations) this.assertRevision(observation.scope, observation.revision, observation.fingerprint);
    assertLifetime();
    return observations;
  }

  private remember(key: string, value: GithubVerification): GithubVerification {
    if (!this.observations.has(key) && this.observations.size >= MAX_LEASES) this.observations.delete(this.observations.keys().next().value!);
    this.observations.set(key, value);
    return value;
  }

  private rememberBackoff(actor: string, value: { until: number; error: HttpError }): void {
    if (!this.backoffs.has(actor) && this.backoffs.size >= MAX_LEASES) this.backoffs.delete(this.backoffs.keys().next().value!);
    this.backoffs.set(actor, value);
  }

  private waitFor<T>(pending: Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - this.now();
    if (remaining <= 0) {
      void pending.catch(() => {});
      return Promise.reject(new GithubTemporaryError("github_verification_busy"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new GithubTemporaryError("github_verification_busy")), remaining);
      pending.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  private refresh(key: string, scope: RepositoryRequest, fingerprint: string, previous: GithubVerification | undefined, revision: SourceRevision, deadline: number, renewal = false,
    renewAfter = renewal ? CLOUD_SOURCE_ADMISSION_MS - CLOUD_SOURCE_RENEWAL_MS : CLOUD_SOURCE_ADMISSION_MS): Promise<GithubVerification> {
    const flightKey = JSON.stringify([key, revision.id]);
    const pending = this.flights.get(flightKey);
    if (pending) return pending;
    if (this.flights.size >= MAX_LEASES) return Promise.reject(new GithubTemporaryError("github_verification_busy"));
    const persistent = this.verificationStore && scope.repositoryIds?.[0] ? {
      organizationId: scope.organizationId!, userId: scope.userId, repositoryId: scope.repositoryIds[0], fingerprint,
    } : undefined;
    const actor = JSON.stringify([scope.organizationId, scope.userId, fingerprint]);
    let held = false;
    const flight = (async () => {
      // A few provider verifications per actor at a time. One that waits
      // re-reads the backoff below, so a first outage response still backs off
      // the queued repositories instead of producing a request storm. A
      // background renewal never takes a turn from the actor's other checks.
      if (!renewal) { await this.actorTurn(actor, deadline); held = true; }
      this.assertRevision(scope, revision, fingerprint);
      let blocked = this.backoffs.get(actor);
      // The first claim the loop below would make, taken in the shared backoff read's transaction when that finds none.
      let first: { claim: GithubVerification | null } | undefined;
      if ((!blocked || blocked.until <= this.now()) && persistent) {
        const other = previous;
        const claimable = !!this.verificationStore!.backoffThenClaim && this.now() < deadline &&
          !(other?.verifiedAt != null && !other.failure && other.verifiedAt + renewAfter > this.now()) &&
          !(other?.failure && other.retryAt > this.now()) && (!other?.claimId || other.claimUntil <= this.now());
        const shared = claimable ? await this.verificationStore!.backoffThenClaim!(persistent, renewAfter)
          : { backoff: await this.verificationStore!.backoff(persistent) };
        if ("claim" in shared) first = { claim: shared.claim ?? null };
        if (shared.backoff?.failure && shared.backoff.retryAt > this.now()) blocked = { until: shared.backoff.retryAt, error: shared.backoff.failure };
      }
      if (blocked && blocked.until > this.now()) {
        this.assertRevision(scope, revision, fingerprint);
        this.rememberBackoff(actor, blocked);
        this.remember(key, { verifiedAt: previous?.verifiedAt ?? null, failure: blocked.error,
          retryAt: blocked.until, failures: previous?.failures ?? 0, claimId: null, claimUntil: 0, claimStartedAt: 0 });
        throw blocked.error;
      }
      let claim: GithubVerification | null = null;
      if (persistent) {
        let other = previous;
        for (let attempt = 0; ; attempt++) {
          // A first claim already taken passed these checks just before its transaction.
          if (!first) {
            this.assertRevision(scope, revision, fingerprint);
            if (this.now() >= deadline) throw new GithubTemporaryError("github_verification_busy");
            if (other?.verifiedAt != null && !other.failure && other.verifiedAt + renewAfter > this.now()) return other;
            if (other?.failure && other.retryAt > this.now()) throw other.failure;
          }
          if (first || !other?.claimId || other.claimUntil <= this.now()) {
            claim = first ? first.claim
              : await (renewAfter !== CLOUD_SOURCE_ADMISSION_MS ? this.verificationStore!.claim(persistent, renewAfter) : this.verificationStore!.claim(persistent));
            first = undefined;
            if (claim?.claimId) break;
            this.assertRevision(scope, revision, fingerprint);
          }
          // Poll the durable exact-generation claim, without holding a DB
          // connection or treating another replica's in-flight work as denial.
          if (attempt || other?.claimId) await new Promise<void>(resolve => setTimeout(resolve,
            Math.max(0, Math.min(1000, 250 * 2 ** Math.min(attempt, 2), deadline - this.now()))));
          other = await this.verificationStore!.read(persistent) ?? undefined;
          this.assertRevision(scope, revision, fingerprint);
          if (other) this.remember(key, other);
        }
      }
      const started = claim?.claimStartedAt ?? this.now();
      let verified: string;
      let canonicalRepository: string | undefined;
      let current = false;
      try {
        // Check an acquired claim inside the cleanup path, before contacting GitHub.
        this.assertRevision(scope, revision, fingerprint);
        const verify = async () => {
          if (!this.github.verify) return { fingerprint: await this.github.check(scope) };
          const result = await this.github.verify(scope);
          const identity = result.repositories.find(value => value.repositoryId === scope.repositoryIds?.[0]);
          return { fingerprint: result.fingerprint, current: result.current === true, canonicalRepository: identity?.repository };
        };
        // A renewal of the person's GitHub credential was claimed or saved after this check read it: asking again
        // waits for that renewal and reads the renewed pair (credential()). Once, within the request's own deadline.
        let result: Awaited<ReturnType<typeof verify>>;
        try { result = await verify(); }
        catch (error) {
          if (!refreshPending(error) || this.now() >= deadline) throw error;
          this.assertRevision(scope, revision, fingerprint);
          result = await verify();
        }
        verified = result.fingerprint;
        current = result.current === true;
        canonicalRepository = result.canonicalRepository;
        if (verified !== fingerprint || (!current && await this.fingerprint(scope) !== fingerprint))
          throw new HttpError(409, "github_authorization_changed", "GitHub authorization changed. Try again.");
        this.assertRevision(scope, revision, fingerprint);
      } catch (error) {
        // A sibling's invalidation is not a failure of this repository.
        const invalidated = error instanceof HttpError && (error === revision.invalidated || error === revision.changed);
        // A rejection from a superseded connection cannot revoke its successor.
        const currentError = !invalidated && await this.fingerprint(scope) !== fingerprint
          ? new HttpError(409, "github_authorization_changed", "GitHub authorization changed. Try again.") : error;
        const failure = currentError instanceof HttpError ? currentError : new HttpError(503, "github_verification_failed", "Repository verification could not complete. Try again.");
        // A credential renewal still in progress says nothing about this repository: recorded, its backoff would refuse
        // every workspace of this person on this repository for a minute or more after the renewal finished.
        if (refreshPending(failure) || invalidated) {
          if (persistent && claim?.claimId) await this.verificationStore!.release(persistent, claim.claimId).catch(() => {});
          this.assertRevision(scope, revision, fingerprint);
          this.rememberBackoff(actor, { until: this.now() + GITHUB_PENDING_BACKOFF_MS, error: failure });
          throw failure;
        }
        const temporary = isGithubTemporary(failure);
        const prior = claim ?? previous;
        const backoff = Math.min(15 * 60_000, 60_000 * 2 ** Math.min(prior?.failures ?? 0, 4));
        const retryAfterMs = Math.max(backoff, currentError instanceof GithubTemporaryError ? currentError.retryAfterMs : 0) + Math.floor(backoff * 0.2 * this.random());
        // LISTEN may deliver this claim's committed denial before finish resolves.
        // Only that exact claim can supply a local reason for the invalidation.
        if (isGithubAccessRevoked(failure)) {
          revocationSources.set(failure, { scope, fingerprint });
          if (claim?.claimId) (revision.pendingRevocations ??= new Map()).set(claim.claimId, failure);
        }
        const value = persistent ? await this.verificationStore!.finish(persistent, claim!.claimId!, { allowed: false, temporary, error: failure, retryAfterMs })
          .finally(() => revision.pendingRevocations?.delete(claim!.claimId!)) : {
          verifiedAt: temporary ? prior?.verifiedAt ?? null : null,
          failure, failures: Math.min((prior?.failures ?? 0) + 1, 16), retryAt: this.now() + retryAfterMs,
          claimId: null, claimUntil: 0, claimStartedAt: started,
        };
        this.assertRevision(scope, revision, fingerprint);
        if (value && isGithubAccessRevoked(failure)) {
          this.invalidate({ ...(scope.organizationId ? { organizationId: scope.organizationId } : {}), userId: scope.userId }, failure);
        }
        if (value) this.remember(key, value);
        if (value && ["github_unavailable", "github_rate_limited"].includes(failure.code)) {
          this.rememberBackoff(actor, { until: value.retryAt, error: failure });
        }
        throw failure;
      }
      const value = persistent ? await this.verificationStore!.finish(persistent, claim!.claimId!, { allowed: true, ...(canonicalRepository ? { canonicalRepository } : {}) }) : {
        verifiedAt: started, failure: null, failures: 0, retryAt: 0, claimId: null, claimUntil: 0, claimStartedAt: started,
      };
      this.assertRevision(scope, revision, fingerprint);
      if (!value) throw new GithubTemporaryError("github_verification_busy");
      return this.remember(key, value);
    })().finally(() => {
      if (this.flights.get(flightKey) === flight) this.flights.delete(flightKey);
      if (held) this.actorDone(actor);
    });
    // A continuation returns immediately while the observation refreshes. The
    // caller also receives this promise so confirmed revocation can retire it.
    void flight.catch(() => {});
    this.flights.set(flightKey, flight);
    return flight;
  }

  private async actorTurn(actor: string, deadline: number): Promise<void> {
    let slots = this.actorSlots.get(actor);
    if (!slots) {
      if (this.actorSlots.size >= MAX_LEASES) throw new GithubTemporaryError("github_verification_busy");
      this.actorSlots.set(actor, slots = { active: 0, waiting: [] });
    }
    if (slots.active < CLOUD_SOURCE_PARALLEL) { slots.active++; return; }
    let turn!: () => void;
    const granted = new Promise<void>(resolve => { turn = resolve; });
    slots.waiting.push(turn);
    try { await this.waitFor(granted, deadline); }
    catch (error) {
      // Timed out: leave the queue, or hand on a turn granted meanwhile.
      const index = slots.waiting.indexOf(turn);
      if (index >= 0) slots.waiting.splice(index, 1);
      else this.actorDone(actor);
      throw error;
    }
  }

  private actorDone(actor: string): void {
    const slots = this.actorSlots.get(actor);
    if (!slots) return;
    const next = slots.waiting.shift();
    if (next) { next(); return; }
    if (--slots.active <= 0) this.actorSlots.delete(actor);
  }

  private async observeRepository(organizationId: string, userId: string, repository: string, repositoryId?: string, continuation = false, deadline = this.now() + VERIFICATION_WAIT_MS,
    fingerprints?: Map<string, Promise<string>>, renew = false, minimumRemainingMs = 0, requireFresh = false): Promise<SourceObservation> {
    const parsed = repositorySchema.safeParse(repository);
    if (!parsed.success) throw new HttpError(403, "github_repository_invalid", "Repository access could not be verified.");
    const [owner, name] = parsed.data.toLowerCase().split("/") as [string, string];
    const scope = { organizationId, userId, owner, repositories: [name], access: "read" as const, ...(repositoryId ? { repositoryIds: [repositoryId] } : {}) };
    const revision = this.revision(scope);
    const fingerprint = await this.waitFor(fingerprints ? this.fingerprintOnce(fingerprints, scope) : this.fingerprint(scope), deadline);
    this.assertRevision(scope, revision, fingerprint);
    const key = JSON.stringify([organizationId, userId, owner, name, repositoryId ?? null, fingerprint]);
    const freshness = continuation ? CLOUD_SOURCE_REFRESH_MS : CLOUD_SOURCE_ADMISSION_MS;
    const retainPositive = !requireFresh && (continuation || repositoryId !== undefined);
    const lifetime = retainPositive ? CLOUD_SOURCE_GRACE_MS : CLOUD_SOURCE_ADMISSION_MS;
    const refreshAge = freshness - (renew || retainPositive ? CLOUD_SOURCE_RENEWAL_MS : 0);
    let value = this.observations.get(key);
    const fresh = () => value?.verifiedAt !== null && value?.verifiedAt !== undefined && !value.failure &&
      value.verifiedAt + refreshAge > this.now() && value.verifiedAt + lifetime - minimumRemainingMs > this.now();
    // The workspace proof fast path above this layer avoids these reads.
    // Without that proof, also observe a denial recorded by another replica
    // whose notification may have been lost; a local positive is not enough.
    if (this.verificationStore && repositoryId) {
      const stored = await this.waitFor(this.verificationStore.read({ organizationId, userId, repositoryId, fingerprint }), deadline);
      this.assertRevision(scope, revision, fingerprint);
      if (stored) value = this.remember(key, stored);
      else { this.observations.delete(key); value = undefined; }
    }
    const observation = (record: GithubVerification, recheckAt: number, refresh?: Promise<GithubVerification>): SourceObservation => ({
      scope, fingerprint, revision, until: record.verifiedAt! + lifetime,
      recheckAt: Math.min(recheckAt, record.verifiedAt! + CLOUD_SOURCE_GRACE_MS),
      ...(refresh ? { refresh: refresh.then(() => {}) } : {}),
    });
    if (fresh()) return observation(value!, value!.verifiedAt! + refreshAge);
    const grace = retainPositive && value?.verifiedAt !== null && value?.verifiedAt !== undefined &&
      value.verifiedAt + CLOUD_SOURCE_GRACE_MS - minimumRemainingMs > this.now() && (!value.failure || isGithubTemporary(value.failure));
    if (value?.failure && value.retryAt > this.now()) {
      if (grace) return observation(value, value.retryAt);
      throw value.failure;
    }
    const blocked = this.backoffs.get(JSON.stringify([organizationId, userId, fingerprint]));
    if (blocked && blocked.until > this.now()) {
      if (grace) return observation(value!, blocked.until);
      throw blocked.error;
    }
    if (value?.claimId && value.claimUntil > this.now()) {
      if (grace) return observation(value, value.claimUntil);
    }
    const refresh = this.refresh(key, scope, fingerprint, value, revision, deadline, !!grace, Math.max(0, refreshAge - minimumRemainingMs));
    if (grace) {
      const result = observation(value!, this.now() + 60_000, refresh);
      void result.refresh!.catch(() => {});
      return result;
    }
    value = await this.waitFor(refresh, deadline);
    if (value.verifiedAt === null || value.verifiedAt + freshness <= this.now() || value.verifiedAt + lifetime - this.now() < minimumRemainingMs)
      throw new SourceLifetimeUnavailable();
    return observation(value, value.verifiedAt + refreshAge);
  }

  private async sources(workspace: CloudV2Workspace): Promise<{ names: string[]; ids?: string[] }> {
    // The names and their recorded identities are read in one transaction; a refusal is raised after it commits.
    const { pending, parsed, targets } = await withSystemTx(this.pool, async tx => {
      const { rows } = await tx.query<{ source_repositories: unknown; source_pending: boolean }>(
        `SELECT source_repositories,source_pending FROM cloud_v2_workspaces
         WHERE id=$1 AND org_id=$2 AND creator_user_id=$3 AND state NOT IN ('deleted','deleting')`,
        [workspace.id, workspace.organizationId, workspace.creatorUserId]);
      const parsed = z.array(repositorySchema).min(1).max(100).safeParse(rows[0]?.source_repositories);
      const pending = rows[0]?.source_pending === true;
      const named = parsed.success && parsed.data.some(repo => repo.toLowerCase() === workspace.repository.toLowerCase());
      return { pending, parsed, targets: !pending && named && this.sourceTargets ? await this.sourceTargets(workspace, parsed.data, tx) : undefined };
    });
    // Nothing a source check protects exists before the lifecycle's own
    // checks end a pending create; callers that may skip it do so first.
    if (pending) throw new HttpError(409, "cloud_source_pending", "This workspace is still being prepared.");
    if (!parsed.success || !parsed.data.some(repo => repo.toLowerCase() === workspace.repository.toLowerCase()))
      throw new HttpError(409, "cloud_source_review_required", "This older workspace needs its source access verified. Its files have been retained.");
    const sources = parsed.data;
    if (!targets) return { names: sources };
    if (targets.length !== sources.length || targets.some((target, index) => target.repository.toLowerCase() !== sources[index]!.toLowerCase() || !CloudSourceTargetSchema.safeParse(target).success))
      throw new HttpError(409, "cloud_source_review_required", "This workspace needs its original source identities verified. Its files have been retained.");
    return { names: sources, ids: targets.map(target => target.repositoryId) };
  }

  async workspace(workspace: CloudV2Workspace, renew = false, requireFresh = false): Promise<void> {
    requireWorkspaceCreator(workspace);
    const sources = await this.sources(workspace);
    await this.observeSources(workspace.organizationId, workspace.creatorUserId, sources.names, sources.ids, false,
      renew && (workspace.state === "creating" || workspace.state === "starting"),0,requireFresh);
  }

  /** proof comes only from a live creator, worker token or room/session database
   * read. Never accept these revisions from request bodies or a cached client. */
  async continueWorkspace(workspace: CloudV2Workspace, proof?: CloudSourceProof): Promise<CloudSourceContinuation> {
    requireWorkspaceCreator(workspace);
    if (workspace.state !== "running") {
      await this.workspace(workspace);
      return { recheckAt: this.now() + CLOUD_SOURCE_ADMISSION_MS };
    }
    const key = JSON.stringify([workspace.id, workspace.organizationId, workspace.creatorUserId, workspace.repository]);
    const scope = { organizationId: workspace.organizationId, userId: workspace.creatorUserId };
    const revision = proof ? JSON.stringify([proof.accessEpoch, proof.loginRevision]) : "";
    const cached = this.workspaceLeases.get(key);
    if (proof && cached?.proof && cached.proof !== revision) {
      const [epoch, login] = JSON.parse(cached.proof) as [string, string];
      if (BigInt(proof.accessEpoch) < BigInt(epoch) || (proof.accessEpoch === epoch && BigInt(proof.loginRevision) < BigInt(login)))
        throw new HttpError(409, "github_authorization_changed", "GitHub authorization changed. Try again.");
      this.invalidate(scope);
    }
    const sourceRevision = this.revision(scope);
    if (revision && cached?.proof === revision && cached.revision === sourceRevision && cached.value.recheckAt > this.now()) return cached.value;
    const flightKey = JSON.stringify([key, revision, sourceRevision.id]);
    const pending = this.workspaceFlights.get(flightKey);
    if (pending) return pending;
    if (this.workspaceFlights.size >= MAX_LEASES) throw new GithubTemporaryError("github_verification_busy");
    const flight = (async () => {
      const sources = await this.sources(workspace);
      this.assertRevision(scope, sourceRevision);
      if (!sources.ids) throw new HttpError(409, "cloud_source_review_required", "This workspace needs its original source identities verified. Its files have been retained.");
      const observations = await this.observeSources(workspace.organizationId, workspace.creatorUserId, sources.names, sources.ids, true);
      this.assertRevision(scope, sourceRevision);
      const refreshes = observations.flatMap(value => value.refresh ? [value.refresh] : []);
      const value: CloudSourceContinuation = { recheckAt: Math.min(...observations.map(value => value.recheckAt)),
        graceUntil: Math.min(...observations.map(value => value.until)) };
      const lease = { proof: revision, revision: sourceRevision, organizationId: workspace.organizationId, userId: workspace.creatorUserId, value };
      if (this.workspaceLeases.size >= MAX_LEASES) this.workspaceLeases.delete(this.workspaceLeases.keys().next().value!);
      this.workspaceLeases.set(key, lease);
      if (refreshes.length) {
        value.refresh = Promise.all(refreshes).then(() => {}).finally(() => {
          if (this.workspaceLeases.get(key) === lease) this.workspaceLeases.delete(key);
        });
        void value.refresh.catch(() => {});
      }
      return value;
    })().finally(() => { if (this.workspaceFlights.get(flightKey) === flight) this.workspaceFlights.delete(flightKey); });
    this.workspaceFlights.set(flightKey, flight);
    return flight;
  }

  /** Notifications are hints: dropping local observations makes the next use
   * re-read the durable exact-generation result, never trust a payload grant. */
  invalidate(scope?: { organizationId?: string; userId?: string; claimId?: string }, reason?: HttpError): void {
    if (scope?.claimId && scope.organizationId && scope.userId)
      reason ??= this.revisions.get(JSON.stringify([scope.organizationId, scope.userId]))?.pendingRevocations?.get(scope.claimId);
    if (reason) for (const [key, revision] of this.revisions) {
      const [organizationId, userId] = JSON.parse(key) as string[];
      if ((!scope?.organizationId || organizationId === scope.organizationId) && (!scope?.userId || userId === scope.userId)) revision.invalidated = reason;
    }
    for (const collection of [this.revisions, this.fingerprints]) for (const key of collection.keys()) {
      const [organizationId, userId] = JSON.parse(key) as string[];
      if ((!scope?.organizationId || organizationId === scope.organizationId) && (!scope?.userId || userId === scope.userId)) collection.delete(key);
    }
    for (const key of this.observations.keys()) {
      const [organizationId, userId] = JSON.parse(key) as string[];
      if ((!scope?.organizationId || organizationId === scope.organizationId) && (!scope?.userId || userId === scope.userId)) this.observations.delete(key);
    }
    for (const [key, lease] of this.workspaceLeases) {
      if ((!scope?.organizationId || lease.organizationId === scope.organizationId) && (!scope?.userId || lease.userId === scope.userId)) this.workspaceLeases.delete(key);
    }
  }
}

/** Removes the other recipe checkouts a v3 image starts with, before the
 * worker or any agent can reach them. Idempotent across create retries; a
 * parent owner directory goes only when nothing else is left in it.
 *
 * Each checkout's Git data goes first, so nothing left behind can be used
 * for Git, and then the tree leaves its path in one rename. Deleting the
 * files took 16.6 s for Withso/zeros on a restored disk, so that finishes in
 * the background, off the create. The creator can read every repository of
 * such an image, so the files gain no reader while they are deleted. */
export function pruneCloudRepositories(repositories: readonly string[]): string {
  const q = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const steps = repositories.map(repository => {
    if (!repositorySchema.safeParse(repository).success || repository.split("/").some(part => part === "." || part === ".."))
      throw new Error("Invalid repository");
    const directory = `/home/user/${repository}`;
    return `if [ -L ${q(directory)} ]; then rm -f -- ${q(directory)}; elif [ -e ${q(directory)} ]; then `
      // Each step its own command: under set -e, bash goes on past a failure partway through a `&&` list.
      + `rm -rf -- ${q(`${directory}/.git`)}; mv -T -- ${q(directory)} "$trash/$((n += 1))"; fi`
      + `; { rmdir -- ${q(directory.slice(0, directory.lastIndexOf("/")))} 2>/dev/null || true; }`;
  });
  return `bash -lc ${q(["set -eu", "trash=$(mktemp -d /home/user/.zeros-pruned.XXXXXXXX)", "n=0", ...steps,
    // Detached with its own output, so the command returns at once.
    'setsid nohup nice -n 19 rm -rf -- "$trash" >/dev/null 2>&1 </dev/null &'].join("\n"))}`;
}

/** New clean images contain no checkout. Retries never reset an existing
 * worktree. Credentials are a one-command header, never a remote URL. */
export function hydrateCloudRepository(workspace: CloudV2Workspace, canonicalRepository = workspace.repository, fixtureUrl?: string): string {
  if (!repositorySchema.safeParse(workspace.repository).success || !repositorySchema.safeParse(canonicalRepository).success) throw new Error("Invalid repository");
  const q = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const directory = workspaceCheckoutPath(workspace), url = `https://github.com/${canonicalRepository}.git`;
  return `bash -lc ${q([
    "set -eu",
    "IFS= read -r ZEROS_GITHUB_AUTH_HEADER",
    "export ZEROS_GITHUB_AUTH_HEADER",
    `if [ ! -e ${q(directory)} ]; then`,
    `  mkdir -p -- ${q(directory.slice(0, directory.lastIndexOf("/")))}`,
    `  clone_tmp=$(mktemp -d ${q(`${directory.slice(0, directory.lastIndexOf("/"))}/.zeros-clone.XXXXXXXX`)})`,
    `  trap 'rm -rf -- "$clone_tmp"' EXIT`,
    fixtureUrl
      ? `  git -c http.followRedirects=false --config-env=${q(`http.${fixtureUrl}/.extraHeader=ZEROS_GITHUB_AUTH_HEADER`)} clone -- ${q(fixtureUrl)} "$clone_tmp" && git -C "$clone_tmp" remote set-url origin ${q(url)}`
      : `  git --config-env=http.extraHeader=ZEROS_GITHUB_AUTH_HEADER clone -- ${q(url)} "$clone_tmp"`,
    // A clean restore can recreate the branch before boot, so the clone itself requests setup.
    '  touch -- "$clone_tmp/.git/zeros-setup-required"',
    // Same filesystem, atomic publication. A retry or another creator must
    // never replace an existing checkout, including a partially edited one.
    `  mv -T -n -- "$clone_tmp" ${q(directory)}`,
    "fi",
    // A previous interrupted clone is not permission to delete someone's work.
    `test -d ${q(`${directory}/.git`)}`,
    // Existing remotes belong to the user. The worker reconciles an eligible
    // old name under Git's lock, preserving forks, refspecs, and URL rewrites.
  ].join("\n"))}`;
}
