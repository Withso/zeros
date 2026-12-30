import type pg from "pg";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { CloudGithubApi } from "./github-api.js";
import { coalescedAuthorityCheck } from "./github-authority-checks.js";
import type { CloudGithubConnections } from "./github-connections.js";
import type { CloudGithubCredentialRow, CloudGithubCredentialSnapshot } from "./github-connections-store.js";
import type { CloudGithubPrStore } from "./github-pr-store.js";
import { assertCloudGithubPrContext, type CloudGithubPrContext, type CloudGithubPrOptions } from "./github-pr-service.js";
import type { CloudGithubActions } from "./github-actions.js";
import type { PostgresGithubVerificationStore } from "./github-verification-store.js";

const expired = () => new HttpError(503, "github_verification_expired", "Repository verification took too long. Try again.");
const authorityChanged = () => new HttpError(409, "github_authorization_changed", "GitHub authorization changed. Try again.");

/** The caller's own authority (a worker session), read as the first statement of the opening read and as the first and
 * last statements of every recheck.
 * It names the workspace and person the request acts for; null on the opening read declines the one-transaction open. */
export type CloudGithubRequestFence = (tx: Tx) => Promise<{ workspaceId: string; userId: string } | null>;

/** Every boundary observes live database authority. Only the decrypted user
 * credential and its admitted source deadline belong to this one request. */
export function cloudGithubRequestContext(deps: {
  pool: pg.Pool;
  connections: CloudGithubConnections;
  metadata: CloudGithubPrStore;
  actions: CloudGithubActions;
  verifications: PostgresGithubVerificationStore;
  authorize(workspaceId: string, userId: string): Promise<void>;
  fetch: typeof fetch;
}) {
  /** `recheck`: the caller's fence, first in every recheck (the opening read is the caller's own). */
  const request = (workspaceId: string, userId: string, options: CloudGithubPrOptions, repository?: string, recheck?: (tx: Tx) => Promise<void>) => {
    /** `renewBelowMs`: an opening read declines a renewable App pair this close to expiry, which access() renews first. */
    const read = async (tx: Tx, expected?: { context: CloudGithubPrContext; generation: string; credentialRow?: CloudGithubCredentialRow | undefined },
      renewBelowMs?: number) => {
      if (expected && recheck) await recheck(tx);
      // Credential callers retain the source-retirement refusal even when a
      // deleted checkout no longer has readable PR metadata.
      const tokenAdmission = expected && !options.checkout
        ? await deps.verifications.workspaceAdmission(tx, workspaceId,
          { organizationId: expected.context.organizationId, userId: expected.context.actorUserId ?? expected.context.creatorUserId }, expected.generation) : undefined;
      const metadata = await deps.metadata.context(workspaceId, userId, tx, repository);
      const context = options.forMerge && !expected ? { ...metadata, merge: { revisionChanged: false } } : metadata;
      const scope = { organizationId: context.organizationId, userId: context.actorUserId ?? context.creatorUserId };
      let credential: CloudGithubCredentialSnapshot | null = null;
      // The credential row too: a renewal claimed since the opening read (GitHub may have retired the token) refuses it.
      if (expected) await deps.connections.store.assertCurrent(scope, expected.generation, tx, expected.credentialRow);
      else credential = renewBelowMs !== undefined ? await deps.connections.store.currentCredential(tx, scope, renewBelowMs)
        : await deps.connections.store.currentCredential(tx, scope);
      if (!expected && !credential) return { context, scope, credential, admission: null };
      const admission = tokenAdmission !== undefined ? tokenAdmission
        : await deps.verifications.workspaceAdmission(tx, workspaceId, scope, expected?.generation ?? credential!.generation);
      // The admission covers every source; it pins the first repository's identity, which another one's context does not take.
      if (admission && !context.other) {
        if (context.repositoryId && context.repositoryId !== admission.repositoryId)
          throw new HttpError(409, "github_repository_changed", "The workspace's saved repository identity changed.");
        context.repositoryId = admission.repositoryId;
      }
      if (expected) assertCloudGithubPrContext(expected.context, context, options.checkout);
      await deps.actions.assertCurrent(workspaceId, tx);
      // Read committed: a drain or revocation that committed after the first fence read is seen only by a later
      // statement, and the reads above do not compare the caller's access epoch or transition. The last statement
      // fences again, as the route's own session read after the credential did.
      if (expected && recheck) await recheck(tx);
      return { context, scope, credential, admission };
    };
    return { read, bind: (initial: Awaited<ReturnType<typeof read>>) => bind(read, workspaceId, initial) };
  };
  type Read = ReturnType<typeof request>["read"];

  const bind = (read: Read, workspaceId: string, initial: Awaited<ReturnType<Read>>) => {
    if (!initial.credential || !initial.admission || Date.now() >= initial.admission.until) throw expired();
    const { context, credential, admission } = initial;
    const authority = coalescedAuthorityCheck(async (transaction?: Tx) => {
      const check = (tx: Tx) => read(tx, { context, generation: credential.generation, credentialRow: credential.credentialRow });
      const current = await (transaction ? check(transaction) : withSystemTx(deps.pool, check));
      const until = current.admission ? Math.min(admission.until, current.admission.until) : -Infinity;
      if (Date.now() >= until) throw expired();
      // A later call this check covers is still bound by the admission it observed.
      return until;
    });
    // The admission deadline is enforced on every call, including one a recent check covers.
    const assertCurrent = async (transaction?: Tx) => {
      if (Date.now() >= admission.until) throw expired();
      await authority.assertCurrent(transaction);
    };
    const http = { apiBaseUrl: deps.connections.config?.apiBaseUrl ?? "https://api.github.com",
      token: credential.material.accessToken, exchanged: authority.exchanged, fetch: deps.fetch,
      cacheScope: JSON.stringify([context.organizationId, context.actorUserId ?? context.creatorUserId, workspaceId, context.revision, credential.generation]) };
    // Connection save/refresh verified this immutable account ID. The exact
    // fingerprint's source observation supplies permission, not another /user.
    const access = {
      ...credential,
      login: credential.identity.login,
      assertCurrent,
      api: new CloudGithubApi({ ...http, assertCurrent }),
      /** GitHub requests that only gate a release, whose responses are never released themselves (a credential's access
       * probe): no check around each exchange, then one after the last, which also covers a release right after it. */
      probe: async <T>(work: (api: CloudGithubApi) => Promise<T>): Promise<T> => {
        const result = await work(new CloudGithubApi({ ...http, assertCurrent: async () => { if (Date.now() >= admission.until) throw expired(); } }));
        await assertCurrent();
        return result;
      },
    };
    return { context, access };
  };

  /** `repository`: one of a workspace of several's repositories; the first without one. `renewBelowMs`: a held VM grant's
   * early renewal (github-token-hold-v2), best effort: the read after access() takes whatever credential it left. */
  const open = async (workspaceId: string, userId: string, options: CloudGithubPrOptions = { checkout: true }, repository?: string, renewBelowMs?: number) => {
    const { read, bind } = request(workspaceId, userId, options, repository);
    let initial = await withSystemTx(deps.pool, tx => read(tx, undefined, renewBelowMs));
    if (!initial.credential) {
      await (renewBelowMs !== undefined ? deps.connections.access(initial.scope, undefined, { renewBelowMs }) : deps.connections.access(initial.scope));
      initial = await withSystemTx(deps.pool, tx => read(tx));
    }
    if (!initial.admission) {
      await deps.authorize(workspaceId, userId);
      initial = await withSystemTx(deps.pool, tx => read(tx));
    }
    return bind(initial);
  };

  /** open() in one transaction that `fence` opens, as it opens every recheck. Null, granting nothing, when the fence
   * declines or the request needs work outside a transaction now or soon: a credential renewal, or a source
   * verification that is missing, failed or due for renewal (open() and the source lease do that work).
   * `source.due`: called when only the source verification declined it. `source.continued`: the caller consulted the
   * source lease since, which renews a due verification in the background, so (as open() does) the admission serves
   * until its deadline rather than its renewal time. */
  const current = async (fence: CloudGithubRequestFence, options = { checkout: true }, renewBelowMs?: number,
    source: { due?: () => void; continued?: boolean } = {}) => {
    let subject: { workspaceId: string; userId: string } | null = null;
    const recheck = async (tx: Tx) => {
      const again = await fence(tx);
      if (again?.workspaceId !== subject!.workspaceId || again.userId !== subject!.userId) throw authorityChanged();
    };
    const opened = await withSystemTx(deps.pool, async tx => {
      subject = await fence(tx);
      if (!subject) return null;
      const started = request(subject.workspaceId, subject.userId, options, undefined, recheck);
      return { started, initial: await started.read(tx, undefined, renewBelowMs) };
    });
    if (!opened || !opened.initial.credential) return null;
    const { admission } = opened.initial;
    if (!admission || Date.now() >= (source.continued ? admission.until : admission.refreshAt)) {
      source.due?.();
      return null;
    }
    return opened.started.bind(opened.initial);
  };
  return Object.assign(open, { current });
}
