import type pg from "pg";
import { z } from "zod";
import { HttpError } from "../authz.js";
import {
  GithubRepositoryAuthority,
  type GithubRepositoryActor,
} from "../github-repository-authority.js";
import { revokeGithubInstallationToken } from "../github-installation-tokens.js";
import type { CloudGithubApi } from "./github-api.js";
import type { CloudGithubConnections } from "./github-connections.js";
import type { CloudGithubConnectionScope } from "./github-connections-store.js";
import {
  githubId,
  githubName,
  type CloudGithubRepositoryTarget,
} from "./github-http.js";

const installations = z.object({
  installations: z
    .array(
      z.object({
        id: githubId,
        app_id: githubId,
        account: z.object({ login: githubName }),
        suspended_at: z.string().nullable(),
      }),
    )
    .max(100),
});

/** A VM credential's broker deadline for a worker that does not hold one (no github-token-hold-v1). */
export const GITHUB_VM_TOKEN_DEADLINE_MS = 120_000;
/** A held VM credential's (github-token-hold-v1/v2) deadline ends this long before the credential's own expiry. Git, gh
 * and Git LFS authenticate each HTTP request, and a rejected token is erased and reported, so a hand-out needs only to
 * outlive its request, not a whole clone. */
export const GITHUB_HELD_TOKEN_MARGIN_MS = 5 * 60_000;
/** The worker refreshes a grant longer than this five minutes before its deadline, a shorter one ten seconds before. */
const WORKER_LONG_GRANT_MS = 10 * 60_000, WORKER_LONG_LEAD_MS = 5 * 60_000;
/** A grant is long only with this much more than WORKER_LONG_GRANT_MS: request latency or clock skew must not make the
 * worker read it as short (handed out until ten seconds before its deadline). */
const LONG_GRANT_SKEW_MS = 60_000;
/** Every held grant's last hand-out, ten minutes before expiry: five minutes (the worker's lead) before it ends the
 * margin before expiry. The Mac's account token also stops being handed out ten minutes before expiry. */
const HELD_LAST_USE_MS = GITHUB_HELD_TOKEN_MARGIN_MS + WORKER_LONG_LEAD_MS;
/** A renewable App pair this close to expiry is renewed before it is held (best effort). GitHub retires the old access
 * token when its pair is refreshed, so renewal waits until every other holder of it (another workspace of the same
 * person, or that person's Mac, which asks for eleven minutes) has stopped handing it out, give or take a minute:
 * HELD_LAST_USE_MS plus one minute. */
export const GITHUB_HELD_TOKEN_RENEW_MS = HELD_LAST_USE_MS + 60_000;
/** A held credential's broker deadline: `holdMs` long, ending the margin before the credential's own expiry. Too close
 * to that for a grant over eleven minutes, a short one that ends when held grants stop being handed out, until renewal
 * is due. Past that (a PAT, a cooling-down pair, a failed early renewal) the two-minute one; token() also gives that to a
 * token served after a renewal whose answer was lost (renewalUncertain). */
export function heldGithubDeadline(expiresAt: number | null | undefined, holdMs: number, now = Date.now()): number {
  const ends = expiresAt ?? Infinity, held = Math.min(ends - GITHUB_HELD_TOKEN_MARGIN_MS, now + holdMs);
  if (held - now > WORKER_LONG_GRANT_MS + LONG_GRANT_SKEW_MS) return held;
  const lastUse = ends - HELD_LAST_USE_MS;
  return lastUse - now >= GITHUB_HELD_TOKEN_RENEW_MS - HELD_LAST_USE_MS ? Math.min(lastUse, now + GITHUB_VM_TOKEN_DEADLINE_MS)
    : Math.min(ends, now + GITHUB_VM_TOKEN_DEADLINE_MS);
}

const syncAccessRequired =() => new HttpError(403, "github_access_required", "Your GitHub account needs access to this repository.");

/** VM credentials keep the selected human's scope. Computer builds and Mac
 * sync use installation credentials scoped to the exact repository. */
export function createSelectedCloudGithubTokens(
  pool: pg.Pool,
  connections: CloudGithubConnections,
  fetchImpl: typeof fetch = fetch,
) {
  return async (
    scope: CloudGithubConnectionScope,
    target: CloudGithubRepositoryTarget,
    access: "read" | "write" | "user" = "read",
    purpose: "git" | "gh" | "computer" | "sync" = "git",
    beforeRelease: () => Promise<void> = async () => {},
    failedTokenSha256?: string,
    prepared?: Awaited<ReturnType<CloudGithubConnections["access"]>> & { probe?<T>(work: (api: CloudGithubApi) => Promise<T>): Promise<T> },
    /** A held VM credential's broker deadline (heldGithubDeadline), for a worker that drops it on revocation signals;
     * without it, two minutes. A `prepared` grant's caller applies GITHUB_HELD_TOKEN_RENEW_MS itself. */
    holdMs?: number,
  ) => {
    if (purpose === "sync" && (access !== "read" || !target.repositoryId)) throw syncAccessRequired();
    const grant: NonNullable<typeof prepared> = prepared ?? await (holdMs && purpose !== "sync" && purpose !== "computer"
      ? connections.access(scope, failedTokenSha256, { renewBelowMs: GITHUB_HELD_TOKEN_RENEW_MS })
      : connections.access(scope, failedTokenSha256));
    const checkAccess = async (api: CloudGithubApi) => {
      const repository = await api.repository(target);
      if (access === "write" && !repository.canPush)
        throw new HttpError(
          403,
          "github_cloud_write_denied",
          "Your GitHub account needs write access to this repository.",
        );
      await api.http.json(
        `/repositories/${repository.repositoryId}/branches?per_page=1`,
        z.array(z.unknown()).max(1),
      );
      return repository;
    };
    const userCredential = grant.material.method === "pat" || purpose !== "computer" && purpose !== "sync";
    // The user's own credential is released, never these reads: one authority check after them covers the release.
    const repository = userCredential && grant.probe ? await grant.probe(checkAccess) : await checkAccess(grant.api);
    const [owner, name] = repository.repository.split("/") as [string, string];
    if (purpose === "sync" && (grant.material.method === "pat" || !connections.config)) throw syncAccessRequired();
    if (userCredential) {
      await beforeRelease();
      await grant.assertCurrent();
      // This is a broker cache deadline, not a claimed GitHub token lifetime.
      return {
        token: grant.material.accessToken,
        // A token served after a renewal whose answer was lost may already be retired at GitHub: no hold.
        expiresAt: holdMs && !grant.renewalUncertain ? heldGithubDeadline(grant.material.expiresAt, holdMs) : Math.min(
          grant.material.expiresAt ?? Infinity,
          Date.now() + GITHUB_VM_TOKEN_DEADLINE_MS,
        ),
      };
    }
    const config = connections.config;
    if (!config)
      throw new HttpError(
        503,
        "github_not_configured",
        "GitHub App sign-in is unavailable.",
      );
    const visibleInstallation = async () => {
      const deadline = Date.now() + 30_000;
      for (let page = 1; page <= 10 && Date.now() < deadline; page++) {
        const rows = await grant.api.http.json(
          `/user/installations?per_page=100&page=${page}`,
          installations,
        );
        const installation = rows.installations.find(
          (row) =>
            row.app_id === config.appId &&
            row.account.login.toLowerCase() === owner.toLowerCase() &&
            row.suspended_at === null,
        );
        if (installation) return installation;
        if (rows.installations.length < 100) break;
      }
      throw new HttpError(
        403,
        "github_app_access_required",
        "Grant Zeros access to this repository in GitHub.",
      );
    };
    const installation = await visibleInstallation();
    const actor: GithubRepositoryActor = {
      id: String(installation.id),
      installation: String(installation.id),
      owner,
      login: grant.identity.login,
      user: grant.identity.id,
      generation: grant.generation,
      connection: grant.generation,
      account: grant.generation,
      organization: grant.generation,
      membership: grant.generation,
    };
    const authority = new GithubRepositoryAuthority(
      pool,
      config,
      fetchImpl,
      async () => {
        await grant.assertCurrent();
        // A remotely revoked OAuth grant must not be converted to a fresh App
        // credential just because its durable local row still exists.
        const human = await grant.api.http.json(
          "/user",
          z.object({ id: githubId }),
        );
        if (String(human.id) !== actor.user)
          throw new HttpError(
            403,
            "github_cloud_access_denied",
            "Your GitHub connection changed.",
          );
        const current = await grant.api.repository({
          repository: repository.repository,
          repositoryId: repository.repositoryId,
        });
        if (
          current.repository.toLowerCase() !==
          repository.repository.toLowerCase()
        )
          throw new HttpError(
            409,
            "github_repository_changed",
            "The repository moved while access was being checked. Try again.",
          );
        if ((await visibleInstallation()).id !== installation.id)
          throw new HttpError(
            409,
            "github_authorization_changed",
            "The GitHub installation changed. Try again.",
          );
        return actor;
      },
    );
    const request = {
      ...scope,
      owner,
      repositories: [name],
      repositoryIds: [repository.repositoryId],
      access,
    };
    const minted = purpose === "sync" ? await authority.mintContentsRead(request) : await authority.mint(request);
    try {
      if (purpose === "sync") {
        if (minted.expiresAtMs <= Date.now() || minted.expiresAtMs > Date.now() + 3_600_000)
          throw new HttpError(503, "github_unavailable", "GitHub returned an unexpected credential lifetime.");
        await grant.assertCurrent();
        // The caller's device/session/source snapshot is the final admission;
        // no provider call or credential cleanup may follow it.
        await beforeRelease();
        if (minted.expiresAtMs <= Date.now() || minted.expiresAtMs > Date.now() + 3_600_000)
          throw new HttpError(503, "github_unavailable", "GitHub credential expired while access was being checked.");
        return { token: minted.token, expiresAt: minted.expiresAtMs, repository: repository.repository };
      }
      await beforeRelease();
      await grant.assertCurrent();
      return {
        token: minted.token,
        expiresAt: Math.min(minted.expiresAtMs, Date.now() + 120_000),
      };
    } catch (error) {
      await revokeGithubInstallationToken(
        fetchImpl,
        config,
        minted.token,
      ).catch(() => {});
      throw error;
    }
  };
}
