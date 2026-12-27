import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { devConnectionsEnabled } from "../dev-connections/config.js";
import { HttpError } from "../authz.js";
import type { GithubBackendConfig } from "../config.js";
import type { Tx } from "../db.js";
import { exchangeGithubToken, revokeGithubAccessToken } from "../github.js";
import { GithubBackoff, GithubTemporaryError, isGithubTemporary } from "../github-availability.js";
import type { RepositoryRequest } from "../github-repository-authority.js";
import { CLOUD_SOURCE_PARALLEL, mapBounded } from "./source-authority.js";
import { CloudGithubApi } from "./github-api.js";
import { coalescedAuthorityCheck } from "./github-authority-checks.js";
import type { CloudGithubSourceBranches, CloudGithubSourcePullRequests } from "./github-connection-contract.js";
import { readGithubIssue, readGithubIssueList, type GithubIssue, type GithubIssueList, type GithubIssueRead } from "./github-issues.js";
import {
  CloudGithubHttp,
  githubId,
  githubName,
  githubRepositorySchema,
  resolveCloudGithubRepository,
  type CloudGithubRepositoryTarget,
  type CloudGithubRepositoryIdentity,
} from "./github-http.js";
import {
  CloudGithubConnectionStore,
  historyBot,
  type CloudGithubConnectionScope,
  type CloudGithubAccount,
  type CloudGithubCredentialSnapshot,
  type CloudGithubRotation,
  type GithubAccountSaveIntent,
  type GithubAccountSaveResult,
  GithubReconnectRequired,
  openStoredGithubApp,
  type StoredCloudGithubCredential,
  syncGithubAuthorization,
} from "./github-connections-store.js";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import {
  CloudGithubCredentialSchema,
  type CloudGithubCredential,
  type CloudGithubMethod,
} from "./github-credential-envelope.js";

const changed = () =>
  new HttpError(
    409,
    "github_authorization_changed",
    "Your cloud GitHub connection changed. Refresh before continuing.",
  );
const profile = z.object({
  id: githubId,
  login: githubName,
  name: z.unknown().optional(),
  avatar_url: z.unknown().optional(),
});
/** The account's photo for "you" in the Review tab: https, no credentials. */
function avatarUrlOf(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
const installationPage = z.object({
  installations: z.array(z.object({ id: githubId, app_id: githubId, suspended_at: z.string().nullable() })).max(100),
});
const installationRepositories = z.object({ repositories: z.array(githubRepositorySchema).max(100) });
/** Most recently pushed first; never-pushed last; then by full name so pages stay stable. */
export function byRecentPush(a: z.infer<typeof githubRepositorySchema>, b: z.infer<typeof githubRepositorySchema>): number {
  const pushed = (row: typeof a) => (row.pushed_at ? Date.parse(row.pushed_at) : NaN);
  const left = pushed(a), right = pushed(b);
  if (Number.isFinite(left) || Number.isFinite(right)) {
    if (!Number.isFinite(left)) return 1;
    if (!Number.isFinite(right)) return -1;
    if (left !== right) return right - left;
  }
  return `${a.owner.login}/${a.name}`.toLowerCase().localeCompare(`${b.owner.login}/${b.name}`.toLowerCase());
}
const repositoryOption = (row: z.infer<typeof githubRepositorySchema>) => ({
  id: String(row.id),
  owner: row.owner.login,
  name: row.name,
  defaultBranch: row.default_branch,
  private: row.private,
  canPush: row.permissions?.push === true || row.permissions?.admin === true,
});
/** GitHub's installation page takes no PKCE challenge, so an install-first
 * attempt stores this marker in place of a verifier and never sends it.
 * Base64url verifiers cannot contain ":". */
const INSTALL_ATTEMPT = "install:";
const sourceBranches = z.array(z.object({ name: z.string().min(1).max(255) })).max(100);
const sourcePullRequests = z.array(z.object({
  number: githubId, title: z.string(), html_url: z.string(), draft: z.boolean().optional(),
  head: z.object({ ref: z.string().min(1).max(255), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string().min(1).max(255) }),
})).max(50);
/** What a new workspace can begin from there: the first 100 branches by name, or the 50 newest open pull requests. */
export async function readGithubSources(http: CloudGithubHttp, { repositoryId, defaultBranch }: Pick<CloudGithubRepositoryIdentity, "repositoryId" | "defaultBranch">,
  kind: "branches" | "pulls"): Promise<CloudGithubSourceBranches | CloudGithubSourcePullRequests> {
  if (kind === "branches") {
    const rows = await http.json(`/repositories/${repositoryId}/branches?per_page=100`, sourceBranches);
    return { branches: rows.map(row => ({ name: row.name, isDefault: row.name === defaultBranch })) };
  }
  const rows = await http.json(`/repositories/${repositoryId}/pulls?state=open&sort=created&direction=desc&per_page=50`, sourcePullRequests);
  return { pullRequests: rows.flatMap(row => /^https:\/\/\S{1,292}$/.test(row.html_url) ? [{
    number: row.number, title: row.title.length > 1_000 ? row.title.slice(0, 1_000).replace(/[\uD800-\uDBFF]$/, "") : row.title,
    url: row.html_url, isDraft: row.draft === true, headBranch: row.head.ref, baseBranch: row.base.ref,
    headRepository: row.head.repo && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(row.head.repo.full_name) ? row.head.repo.full_name : null,
  }] : []) };
}
/** What of a repository's issues Create reads: the open ones, those a search finds, or one of them whole. */
export type GithubIssuesLook = { search?: string | undefined } | { number: number };
export async function readGithubIssueSource(http: CloudGithubHttp, { repositoryId, repository, issuesOff }: Pick<CloudGithubRepositoryIdentity, "repositoryId" | "repository" | "issuesOff">,
  look: GithubIssuesLook): Promise<GithubIssueList | GithubIssue> {
  const from = { path: `/repositories/${repositoryId}`, fullName: repository, hasIssues: !issuesOff };
  const read: GithubIssueRead = (path, schema) => http.json(path, schema, { mayBeGone: true }).catch((error: unknown) => {
    if (error instanceof HttpError && (error.code === "github_response_too_large" || error.code === "github_gone")) return null;
    // The repository itself was just read, so this is a connection without the right to read issues.
    if (error instanceof HttpError && error.code === "github_cloud_access_denied")
      throw new HttpError(403, "github_issues_unavailable", "Your GitHub connection can't read issues in this repository.");
    throw error;
  });
  if (!("number" in look)) {
    const list = await readGithubIssueList(read, from, look.search);
    if (!list) throw new GithubTemporaryError("github_unavailable");
    return list;
  }
  const issue = await readGithubIssue(read, from, look.number);
  if (!issue) throw new HttpError(404, "github_issue_unavailable", "This issue is no longer in this repository.");
  return issue;
}
type AppCredential = Extract<CloudGithubCredential, { method: "github-app" }>;
export type CloudGithubConnectionHealth =
  | "connected"
  | "not-connected"
  | "expired"
  | "invalid"
  | "not-installed"
  | "sso-required"
  | "rate-limited"
  | "unavailable";

/** GitHub cannot revoke a refresh token on its own, so it is spent once and both
 * access tokens are revoked. The grant itself is never revoked. */
export async function retireGithubPair(fetchImpl: typeof fetch, config: GithubBackendConfig | null,
  material: { accessToken: string; refreshToken: string }): Promise<boolean> {
  if (!config) return false;
  let minted: string | undefined;
  try {
    minted = (await exchangeGithubToken(fetchImpl, config, new URLSearchParams({
      client_id: config.clientId, client_secret: config.clientSecret, grant_type: "refresh_token", refresh_token: material.refreshToken,
    }), Date.now())).accessToken;
  } catch { /* Already spent, expired or unreachable. */ }
  const revoked = await Promise.all([material.accessToken, ...(minted ? [minted] : [])].map(async token => {
    try {
      return await revokeGithubAccessToken(fetchImpl, config, token);
    } catch {
      return false;
    }
  }));
  return !!minted && revoked.every(Boolean);
}

/** Retires an erased account's App pairs once its deletion has committed. GitHub offers an app no way
 * to revoke a PAT, so those rows are only deleted. */
export function cloudGithubCredentialRetirement(keys: CloudAgentCredentialKeys, config: GithubBackendConfig, fetchImpl: typeof fetch = fetch) {
  return async (rows: readonly StoredCloudGithubCredential[]): Promise<void> => {
    await Promise.all(rows.map(row => {
      const material = openStoredGithubApp(row, keys);
      return material ? retireGithubPair(fetchImpl, config, material) : false;
    }));
  };
}

/** The account connection's short-lived token; its refresh token never leaves the control plane. */
export type GithubAccountToken = {
  accessToken: string;
  expiresAtMs: number;
  login: string;
  githubUserId: string;
  connectionId: string;
};

/** Direct user-token requests let GitHub enforce the intersection of the human,
 * App/PAT permissions, SSO, and repository selection. Installation tokens are
 * used separately for shared Computer builds; they never author a user's PR action. */
/** How long a worker profile reuses the last /user answer for its token. */
export const GITHUB_PROFILE_REUSE_MS = 30_000;
type GithubProfile = CloudGithubAccount & { avatarUrl?: string };

/** The last /user answer per token hash. Only the worker profile reads it;
 * repository access stays with the source authority. */
export class RecentGithubProfiles {
  private readonly entries = new Map<string, { at: number; value: GithubProfile }>();
  constructor(private readonly now: () => number = Date.now, private readonly max = 1_000) {}
  private key(token: string) { return createHash("sha256").update(token).digest("hex"); }
  remember(token: string, value: GithubProfile): void {
    const key = this.key(token);
    this.entries.delete(key); this.entries.set(key, { at: this.now(), value });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }
  recent(token: string): GithubProfile | undefined {
    const entry = this.entries.get(this.key(token));
    return entry && this.now() - entry.at < GITHUB_PROFILE_REUSE_MS ? entry.value : undefined;
  }
  confirmed(token: string): GithubProfile | undefined { return this.entries.get(this.key(token))?.value; }
  clear(): void { this.entries.clear(); }
}

export class CloudGithubConnections {
  private readonly profiles = new RecentGithubProfiles();
  /** Per person and organization: until when GitHub's rate limit answers a source list without asking it again. */
  private readonly sourceBackoff = new GithubBackoff();
  /** The next worker profile reads GitHub again. */
  forgetRecentProfiles(): void { this.profiles.clear(); }
  constructor(
    readonly store: CloudGithubConnectionStore,
    readonly config: GithubBackendConfig | null,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly repositoryTarget: (
      scope: CloudGithubConnectionScope,
      repository: string,
    ) => Promise<CloudGithubRepositoryTarget> = async (_scope, repository) => ({
      repository,
    }),
  ) {
    store.retirePair ??= pair => retireGithubPair(fetchImpl, config, pair);
  }

  private http(token: string, assertCurrent: () => Promise<void>, exchanged?: () => void) {
    return new CloudGithubHttp({
      apiBaseUrl: this.config?.apiBaseUrl ?? "https://api.github.com",
      token,
      assertCurrent,
      ...(exchanged ? { exchanged } : {}),
      fetch: this.fetchImpl,
    });
  }
  private async identity(
    token: string,
    assertCurrent: () => Promise<void>,
    exchanged?: () => void,
  ): Promise<CloudGithubAccount & { avatarUrl?: string }> {
    const user = await this.http(token, assertCurrent, exchanged).json("/user", profile);
    const name = typeof user.name === "string" ? user.name.trim() : "";
    const avatarUrl = avatarUrlOf(user.avatar_url);
    const value = { id: String(user.id), login: user.login,
      ...(name && name.length <= 256 && !/[<>\p{Cc}]/u.test(name) ? { name } : {}),
      ...(avatarUrl ? { avatarUrl } : {}) };
    this.profiles.remember(token, value);
    return value;
  }
  /** The store saves the exchanged pair before it reads the new token's identity. */
  private readonly rotation: CloudGithubRotation = {
    exchange: credential => this.exchange(credential),
    identify: accessToken => this.identity(accessToken, async () => {}),
    revoke: async accessToken => {
      if (this.config) await revokeGithubAccessToken(this.fetchImpl, this.config, accessToken);
    },
  };
  private async exchange(credential: AppCredential): Promise<AppCredential> {
    const config = this.requireApp();
    const bundle = await exchangeGithubToken(
      this.fetchImpl,
      config,
      new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
      }),
      Date.now(),
    );
    return {
      method: "github-app",
      accessToken: bundle.accessToken,
      refreshToken: bundle.refreshToken,
      expiresAt: bundle.expiresAtMs,
      refreshExpiresAt: bundle.refreshTokenExpiresAtMs,
    };
  }
  /** `coalesce`: the GitHub exchanges and the returned assertCurrent share one coalescedAuthorityCheck. Only for a caller
   * that sends every GitHub request through the returned `api`: an exchange made any other way would not end a cover. */
  async access(scope: CloudGithubConnectionScope, failedTokenSha256?: string,
    options: { refresh?: false; initial?: CloudGithubCredentialSnapshot; renewBelowMs?: number; coalesce?: true } = {}) {
    const refresh = this.rotation;
    // `renewBelowMs`: a held VM grant renews its App pair early, best effort (store.credential).
    let snapshot = options.initial ?? (options.renewBelowMs !== undefined && options.refresh !== false
      ? await this.store.credential(scope, refresh, failedTokenSha256, undefined, options.renewBelowMs)
      : await this.store.credential(scope, options.refresh === false ? undefined : refresh, failedTokenSha256));
    // store.credential() returns right after its own check of the snapshot it serves: that check covers the first one.
    const fenced = (value: CloudGithubCredentialSnapshot, checked: boolean) => {
      if (!options.coalesce) return { assertCurrent: value.assertCurrent };
      const authority = coalescedAuthorityCheck(() => value.assertCurrent(), { checked });
      return { assertCurrent: () => authority.assertCurrent(), exchanged: authority.exchanged };
    };
    let fence = fenced(snapshot, !options.initial);
    let identity: CloudGithubAccount & { avatarUrl?: string };
    try {
      identity = await this.identity(snapshot.material.accessToken, fence.assertCurrent, fence.exchanged);
    } catch (error) {
      if (options.refresh === false || failedTokenSha256 || !(error instanceof HttpError) || error.code !== "github_authorization_expired") throw error;
      await fence.assertCurrent();
      snapshot = await this.store.credential(scope, refresh, createHash("sha256").update(snapshot.material.accessToken).digest("hex"));
      fence = fenced(snapshot, true);
      identity = await this.identity(snapshot.material.accessToken, fence.assertCurrent, fence.exchanged);
    }
    if (identity.id !== snapshot.identity.id) throw changed();
    return {
      ...snapshot,
      assertCurrent: fence.assertCurrent,
      identity,
      login: identity.login,
      ...(identity.avatarUrl ? { avatarUrl: identity.avatarUrl } : {}),
      api: new CloudGithubApi({
        apiBaseUrl: this.config?.apiBaseUrl ?? "https://api.github.com",
        token: snapshot.material.accessToken,
        assertCurrent: fence.assertCurrent,
        ...(fence.exchanged ? { exchanged: fence.exchanged } : {}),
        fetch: this.fetchImpl,
      }),
    };
  }
  /** Only an authenticated desktop holding the signed grant for this row can renew it. */
  async deviceAppCredential(scope: CloudGithubConnectionScope, credentialId: string, rejectedTokenHash?: string) {
    const snapshot = await this.store.deviceAppCredential(scope, credentialId, this.rotation, rejectedTokenHash);
    if (snapshot.material.method !== "github-app") throw changed();
    return snapshot.material;
  }
  async gitIdentity(
    scope: CloudGithubConnectionScope,
    pending = this.access(scope),
  ): Promise<{ name: string; email: string } | null> {
    try {
      const access = await pending;
      await access.assertCurrent();
      return {
        name: access.identity.name ?? access.identity.login,
        email: `${access.identity.id}+${access.identity.login}@users.noreply.github.com`,
      };
    } catch (error) {
      if (error instanceof HttpError &&
          ["github_connection_required", "github_authorization_expired"].includes(error.code)) return null;
      if (isGithubTemporary(error)) {
        const selected = await this.store.selectedIdentity(scope);
        if (!selected) return null;
        await selected.assertCurrent();
        return {
          name: selected.identity.login,
          email: `${selected.identity.id}+${selected.identity.login}@users.noreply.github.com`,
        };
      }
      throw error;
    }
  }
  async workerProfile(credential: CloudGithubCredentialSnapshot, assertCurrent: () => Promise<void>, options: { verifiedSource?: true } = {}) {
    // Activated material has already checked the person's repository proof.
    // Git author identity must not add a provider dependency to local work.
    if (options.verifiedSource) {
      const identity = this.profiles.confirmed(credential.material.accessToken) ?? credential.identity;
      await assertCurrent();
      if (identity.id !== credential.identity.id) throw changed();
      return identity;
    }
    // A hello's Git identity follows the create's or a verification's /user
    // read of this token by seconds. Its fence still runs, as before a request.
    const recent = this.profiles.recent(credential.material.accessToken);
    if (recent) await assertCurrent();
    const identity = recent ?? await this.identity(credential.material.accessToken, assertCurrent);
    if (identity.id !== credential.identity.id) throw changed();
    return identity;
  }
  select(scope: CloudGithubConnectionScope, expected: string, method: CloudGithubMethod) {
    return this.store.select(scope, expected, method, async (token, id) => {
      const account = await this.identity(token, () => this.store.assertCurrent(scope, expected));
      if (account.id !== id) throw changed();
    });
  }

  async connectPat(
    scope: CloudGithubConnectionScope,
    expected: string,
    token: string,
  ): Promise<void> {
    const material = CloudGithubCredentialSchema.safeParse({
      method: "pat",
      accessToken: token,
      expiresAt: null,
    });
    if (!material.success)
      throw new HttpError(
        422,
        "invalid_input",
        "Enter a valid GitHub personal access token.",
      );
    const guard = await this.store.patSaveGuard(scope, expected);
    const identity = await this.identity(token, () =>
      this.store.assertCurrent(scope, expected),
    );
    await this.store.save(scope, expected, identity, material.data, guard);
  }
  private requireApp(): GithubBackendConfig {
    if (!this.config)
      throw new HttpError(
        503,
        "github_not_configured",
        "GitHub App sign-in is unavailable. Use a personal token or try again later.",
      );
    return this.config;
  }
  /** `install` starts on GitHub's installation page, where the human picks an
   * account and repositories and signs in on the same round trip, as Local does. */
  async begin(
    scope: CloudGithubConnectionScope,
    expected: string,
    install = false,
  ): Promise<{ url: string; generation: string }> {
    const config = this.requireApp(),
      state = `zcg_${randomBytes(32).toString("base64url")}`,
      verifier = `${install ? INSTALL_ATTEMPT : ""}${randomBytes(32).toString("base64url")}`;
    const account = await this.accountIntent(scope);
    const generation = await this.store.beginOauth(
      scope,
      expected,
      state,
      verifier,
      ...(account ? [account] as const : []),
    );
    if (install) {
      const url = new URL(`/apps/${encodeURIComponent(config.appSlug)}/installations/new`, config.webBaseUrl);
      url.searchParams.set("state", state);
      return { url: url.toString(), generation };
    }
    const url = new URL("/login/oauth/authorize", config.webBaseUrl);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.oauthCallbackUrl,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "select_account",
    }).toString();
    return { url: url.toString(), generation };
  }
  async callback(
    state: string,
    code: string | undefined,
    denied: boolean,
    setupAction?: string,
  ): Promise<"connected" | "updated"> {
    const pending = await this.store.consumeOauth(state);
    const install = pending.verifier.startsWith(INSTALL_ATTEMPT);
    try {
      const config = this.requireApp();
      if (install && !denied && !code && (setupAction === "install" || setupAction === "update")) {
        // GitHub changed repository access without signing in again: nothing to exchange.
        await this.store.cancelOauth(pending.scope, pending.expected);
        return "updated";
      }
      if (denied || !code || code.length > 1024)
        throw new HttpError(
          422,
          "github_oauth_cancelled",
          "GitHub sign-in was cancelled. Return to Zeros to try again.",
        );
      const bundle = await exchangeGithubToken(
        this.fetchImpl,
        config,
        new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.oauthCallbackUrl,
          code,
          ...(install ? {} : { code_verifier: pending.verifier }),
        }),
        Date.now(),
      );
      const identity = await this.identity(bundle.accessToken, () =>
        this.store.assertCurrent(pending.scope, pending.expected),
      );
      const material: AppCredential = {
        method: "github-app",
        accessToken: bundle.accessToken,
        refreshToken: bundle.refreshToken,
        expiresAt: bundle.expiresAtMs,
        refreshExpiresAt: bundle.refreshTokenExpiresAtMs,
      };
      // Every organization's App is the account's connection. An attempt started before the flag carries no intent.
      if (config.accountConnection)
        await this.saveAccount(pending.scope.userId, { ...(pending.account ?? { intent: "legacy", startedAt: pending.startedAt }),
          organizationId: pending.scope.organizationId, expected: pending.expected, select: true }, identity, material,
          (tx, saved) => syncGithubAuthorization(tx, pending.scope.userId, identity, saved.outcome === "switched"));
      else await this.store.save(pending.scope, pending.expected, identity, material,
        tx => this.store.assertNotDisconnectedSince(tx, pending.scope.userId, pending.startedAt));
      return "connected";
    } catch (error) {
      // Consumed state cannot complete later. Retire only this attempt so the
      // desktop stops waiting, preserving a newer attempt and saved methods.
      try {
        await this.store.cancelOauth(pending.scope, pending.expected);
      } catch {
        /* A newer generation owns the connection. */
      }
      throw error;
    }
  }
  /** Every organization's App is the account connection, so its browser attempts carry an intent. */
  private async accountIntent(scope: CloudGithubConnectionScope) {
    if (!this.config?.accountConnection) return undefined;
    const account = await this.store.account(scope.userId);
    if (!account) return undefined;
    return account.row
      ? { intent: "reconnect" as const, expectedGithubUserId: account.row.githubUserId }
      : { intent: "connect" as const, expectedGithubUserId: null };
  }
  private async revokeQuietly(accessToken: string): Promise<boolean> {
    if (!this.config) return false;
    try {
      return await revokeGithubAccessToken(this.fetchImpl, this.config, accessToken);
    } catch {
      return false;
    }
  }
  /** Saves a pair GitHub has just minted into the account connection. A pair that cannot
   * be saved is revoked; a replaced access token is revoked after commit. */
  async saveAccount(
    userId: string,
    input: { intent: GithubAccountSaveIntent; expectedGithubUserId?: string | null; organizationId?: string; expected?: string; startedAt?: Date;
      select: boolean | "if-unset" },
    identity: CloudGithubAccount,
    material: AppCredential,
    inTransaction?: (tx: Tx, result: GithubAccountSaveResult) => Promise<void>,
  ): Promise<GithubAccountSaveResult> {
    let result: GithubAccountSaveResult;
    try {
      result = await this.store.saveAccount(userId, input, identity, material, inTransaction);
    } catch (error) {
      await this.revokeQuietly(material.accessToken);
      throw error;
    }
    if (result.replacedAccessToken) await this.revokeQuietly(result.replacedAccessToken);
    return result;
  }
  /** The account connection's token with at least `minRemainingMs` left. `rejected` renews
   * only when it is the SHA-256 of the current token. */
  async accountToken(userId: string, options: { minRemainingMs?: number; rejected?: string } = {}, retried = false): Promise<GithubAccountToken> {
    const account = await this.store.account(userId);
    if (!account) throw new HttpError(404, "not_found", "Organization not found.");
    if (!account.row) throw new GithubReconnectRequired(await this.store.accountMissingReason(account.scope));
    try {
      const snapshot = await this.store.accountCredential(account.scope, account.row.id, this.rotation, options);
      if (snapshot.material.method !== "github-app") throw changed();
      return {
        accessToken: snapshot.material.accessToken,
        expiresAtMs: snapshot.material.expiresAt,
        login: snapshot.identity.login,
        githubUserId: snapshot.identity.id,
        connectionId: account.row.id,
      };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      // A reconnect, switch or disconnect replaced the row while this read ran.
      if (!retried && (error.code === "github_authorization_changed" || error.code === "github_connection_required"))
        return this.accountToken(userId, options, true);
      // A lapsed lease may have spent the refresh token at GitHub; it is never replayed, so only a reconnect recovers.
      if (error.code === "github_refresh_uncertain") throw new GithubReconnectRequired("expired");
      if (!["github_authorization_changed", "github_connection_required", "github_authorization_expired"].includes(error.code)) throw error;
      const current = await this.store.account(userId);
      if (!current?.row) throw new GithubReconnectRequired(await this.store.accountMissingReason(account.scope));
      if (!current.row.material || current.row.material.refreshExpiresAt <= Date.now() + 60_000) throw new GithubReconnectRequired("expired");
      // The saved pair is still renewable, for example when only the identity read after a rotation failed.
      throw new HttpError(503, "github_unavailable", "GitHub is temporarily unavailable.");
    }
  }
  async accountConnection(userId: string) {
    const account = await this.store.account(userId);
    if (!account) throw new HttpError(404, "not_found", "Organization not found.");
    const row = account.row;
    if (row?.material && !row.leaseLapsed && row.material.refreshExpiresAt > Date.now() + 60_000)
      return { enabled: true as const, connected: true, login: row.login, githubUserId: row.githubUserId, connectionId: row.id,
        refreshExpiresAt: row.material.refreshExpiresAt };
    if (row) return { enabled: true as const, connected: false, reason: "expired" as const, login: row.login, githubUserId: row.githubUserId };
    return { enabled: true as const, connected: false, reason: await this.store.accountMissingReason(account.scope) };
  }
  /** A desktop's own legacy pair. With no connection it becomes the connection; otherwise it is
   * spent and its new access token revoked, so the account keeps one rotating token. */
  async adoptAccountPair(userId: string, refreshToken: string, known: CloudGithubAccount | null,
    /** Rechecks the pair's grant under the connection lock, so a disconnect that committed
     * during the exchange cannot be undone by this save. */
    live: (tx: Tx) => Promise<void>)
    : Promise<{ outcome: "adopted" | "discarded"; token?: GithubAccountToken }> {
    const config = this.requireApp();
    const account = await this.store.account(userId);
    if (!account) throw new HttpError(404, "not_found", "Organization not found.");
    const bundle = await exchangeGithubToken(this.fetchImpl, config, new URLSearchParams({
      client_id: config.clientId, client_secret: config.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken,
    }), Date.now());
    const material: AppCredential = { method: "github-app", accessToken: bundle.accessToken, refreshToken: bundle.refreshToken,
      expiresAt: bundle.expiresAtMs, refreshExpiresAt: bundle.refreshTokenExpiresAtMs };
    // A pair that does not become the connection is spent at GitHub, not only revoked.
    const retire = () => this.retireAtGithub(material).catch(() => false);
    const discarded = async () => {
      const token = await this.accountToken(userId).catch(() => undefined);
      return { outcome: "discarded" as const, ...(token ? { token } : {}) };
    };
    if (account.row) {
      await retire();
      return discarded();
    }
    let identity = known;
    if (!identity) {
      try {
        identity = await this.identity(bundle.accessToken, async () => {});
      } catch (error) {
        await retire();
        throw error;
      }
    }
    let saved: GithubAccountSaveResult;
    try {
      // Adopt never replaces a row, so nothing else needs revoking after commit.
      saved = await this.store.saveAccount(userId, { intent: "adopt", select: "if-unset" }, identity, material, live);
    } catch (error) {
      await retire();
      // Another desktop's adopt won.
      if (error instanceof HttpError && error.code === "github_account_connected") return discarded();
      throw error;
    }
    return { outcome: "adopted", token: { accessToken: material.accessToken, expiresAtMs: material.expiresAt,
      login: identity.login, githubUserId: identity.id, connectionId: saved.id } };
  }
  /** Commits first; GitHub is asked afterwards, and never to revoke the grant. */
  async disconnectAccount(userId: string, inTransaction: (tx: Tx) => Promise<void>) {
    const removed = await this.store.disconnectAccount(userId, inTransaction);
    const retired = await Promise.all(removed.map(material => this.retireAtGithub(material)));
    return { disconnected: true as const, remotelyRevoked: retired.length > 0 && retired.every(Boolean) };
  }
  private retireAtGithub(material: { accessToken: string; refreshToken: string }): Promise<boolean> {
    return retireGithubPair(this.fetchImpl, this.config, material);
  }
  async status(scope: CloudGithubConnectionScope) {
    const { status, credential } = await this.store.statusCredential(scope);
    let health: CloudGithubConnectionHealth | undefined;
    let login: string | undefined, githubUserId: string | undefined;
    const account = this.store.accountConnection;
    // The account's connection can be removed while an organization still selects the App.
    if (account && status.selectedMethod && !status.methods[status.selectedMethod].configured) health = "not-connected";
    else if (status.selectedMethod) {
      try {
        // Status releases nothing before its final fence below, so its GitHub reads skip the per-request
        // fences: one read and one fence instead of up to eight transactions, polled by every idle Mac.
        const access = await this.access(scope, undefined,
          credential ? { initial: { ...credential, assertCurrent: async () => {} } } : {});
        if (access.generation !== status.generation) throw changed();
        login = access.identity.login;
        githubUserId = String(access.identity.id);
        health = "connected";
        if (status.selectedMethod === "github-app") {
          const installations = await access.api.http.json(
            "/user/installations?per_page=1",
            z.object({ total_count: z.number().int().nonnegative() }),
          );
          if (!installations.total_count) health = "not-installed";
        }
      } catch (error) {
        if (
          error instanceof HttpError &&
          ["github_authorization_changed", "not_found"].includes(error.code)
        )
          throw error;
        health =
          error instanceof HttpError &&
          error.code === "github_authorization_expired"
            ? "expired"
            : error instanceof HttpError && error.code === "github_sso_required"
              ? "sso-required"
              : error instanceof HttpError &&
                  error.code === "github_rate_limited"
                ? "rate-limited"
                : error instanceof HttpError && error.status === 403
                  ? "invalid"
                  : "unavailable";
      }
    }
    await this.store.assertCurrent(scope, status.generation);
    return {
      ...status,
      methods: {
        ...status.methods,
        ...(status.selectedMethod && health
          ? {
              [status.selectedMethod]: {
                ...status.methods[status.selectedMethod],
                ...(login ? { login } : {}),
                // The immutable account a Mac's own GitHub read must match (logins can be reused).
                ...(githubUserId && /^[1-9][0-9]{0,15}$/.test(githubUserId) ? { githubUserId } : {}),
                health,
              },
            }
          : {}),
      },
      appAvailable: !!this.config,
      sharedDesktopApp: !devConnectionsEnabled(process.env),
      // The App method is the account's connection, the same in every organization.
      ...(account ? { accountConnection: true as const } : {}),
      workspaceSelection: true,
      installUrl: this.config
        ? `${this.config.webBaseUrl}/apps/${encodeURIComponent(this.config.appSlug)}/installations/new`
        : null,
    };
  }
  async repositories(scope: CloudGithubConnectionScope, page: number) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100)
      throw new HttpError(422, "invalid_input", "Invalid repository page.");
    const access = await this.access(scope);
    if (access.material.method === "github-app")
      return { generation: access.generation, ...(await this.installedRepositories(access.api.http, page)) };
    const rows = await access.api.http.json(
      `/user/repos?sort=pushed&direction=desc&per_page=100&page=${page}`,
      z.array(githubRepositorySchema).max(100),
    );
    return {
      generation: access.generation,
      repositories: rows.filter((row) => !row.archived && !row.disabled).map(repositoryOption),
      nextPage: rows.length === 100 && page < 100 ? page + 1 : null,
      complete: rows.length < 100,
    };
  }
  /** An App can clone only what one of its installations grants; /user/repos
   * also returns every public repository the human can see. */
  private async installedRepositories(http: CloudGithubHttp, page: number) {
    const installations: number[] = [];
    for (let index = 1; index <= 10; index++) {
      const rows = await http.json(`/user/installations?per_page=100&page=${index}`, installationPage);
      installations.push(...rows.installations
        .filter((row) => row.app_id === this.config?.appId && row.suspended_at === null).map((row) => row.id));
      if (rows.installations.length < 100) break;
    }
    const reachable = new Map<number, z.infer<typeof githubRepositorySchema>>();
    let truncated = false;
    for (const installation of installations) {
      for (let index = 1; ; index++) {
        const rows = await http.json(`/user/installations/${installation}/repositories?per_page=100&page=${index}`, installationRepositories);
        for (const row of rows.repositories) reachable.set(row.id, row);
        if (rows.repositories.length < 100) break;
        if (index === 10) { truncated = true; break; }
      }
    }
    const sorted = [...reachable.values()].filter((row) => !row.archived && !row.disabled).sort(byRecentPush);
    const more = sorted.length > page * 100;
    return {
      repositories: sorted.slice((page - 1) * 100, page * 100).map(repositoryOption),
      nextPage: more && page < 100 ? page + 1 : null,
      complete: !more && !truncated,
    };
  }
  /** A cloud create's source picker when the Mac cannot read as this connection: the first 100 branches by name with
   * the default marked, or the 50 newest open pull requests. The selected connection's own token reads them, so GitHub
   * decides which repositories it can see. No /user read, and no write unless the token is due for renewal. */
  sources(scope: CloudGithubConnectionScope, repository: string, kind: "branches"): Promise<CloudGithubSourceBranches>;
  sources(scope: CloudGithubConnectionScope, repository: string, kind: "pulls"): Promise<CloudGithubSourcePullRequests>;
  sources(scope: CloudGithubConnectionScope, repository: string, kind: "branches" | "pulls") {
    return this.source(scope, repository, (http, identity) => readGithubSources(http, identity, kind));
  }
  /** The same for a repository's issues. GitHub counts searches on their own, so a used-up search holds only searches back. */
  issues(scope: CloudGithubConnectionScope, repository: string, look: { number: number }): Promise<GithubIssue>;
  issues(scope: CloudGithubConnectionScope, repository: string, look: { search?: string | undefined }): Promise<GithubIssueList>;
  issues(scope: CloudGithubConnectionScope, repository: string, look: GithubIssuesLook) {
    return this.source(scope, repository, (http, identity) => readGithubIssueSource(http, identity, look),
      // Whole texts would push the smaller lists of everybody else out of the shared answers.
      { limit: "search" in look && look.search ? "search" : "core", keep: false });
  }
  private async source<T>(scope: CloudGithubConnectionScope, repository: string,
    ask: (http: CloudGithubHttp, identity: CloudGithubRepositoryIdentity) => Promise<T>, { limit = "core", keep = true }: { limit?: "core" | "search"; keep?: boolean } = {}): Promise<T> {
    const read = async (failedTokenSha256?: string): Promise<T> => {
      const snapshot = await this.store.credential(scope, this.rotation, failedTokenSha256);
      const authority = coalescedAuthorityCheck(() => snapshot.assertCurrent());
      // Conditional reads: an unchanged list answers 304, which GitHub does not count against the token's rate limit.
      const http = new CloudGithubHttp({ apiBaseUrl: this.config?.apiBaseUrl ?? "https://api.github.com",
        token: snapshot.material.accessToken, assertCurrent: () => authority.assertCurrent(), exchanged: authority.exchanged,
        fetch: this.fetchImpl, ...(keep && { cacheScope: JSON.stringify(["cloud-source", scope.organizationId, scope.userId, snapshot.generation]) }) });
      try {
        const identity = await resolveCloudGithubRepository(http, await this.repositoryTarget(scope, repository));
        return await ask(http, identity);
      } catch (error) {
        if (failedTokenSha256 || !(error instanceof HttpError) || error.code !== "github_authorization_expired") throw error;
        await snapshot.assertCurrent();
        return read(createHash("sha256").update(snapshot.material.accessToken).digest("hex"));
      }
    };
    return this.sourceBackoff.run(JSON.stringify([scope.organizationId, scope.userId, limit]), () => read());
  }
  private scope(
    input: Pick<RepositoryRequest, "organizationId" | "userId">,
  ): CloudGithubConnectionScope {
    if (!input.organizationId)
      throw new HttpError(
        403,
        "github_cloud_access_denied",
        "Choose an organization for cloud GitHub.",
      );
    return { organizationId: input.organizationId, userId: input.userId };
  }
  fingerprintFor(
    input: Pick<RepositoryRequest, "organizationId" | "userId">,
  ): Promise<string> {
    return this.store.fingerprint(this.scope(input));
  }
  async authorizeRepositoryConfiguration(
    organizationId: string,
    userId: string,
    repository: string,
  ): Promise<{ repositoryId: string; assertCurrent(tx: Tx): Promise<void>; assertReadable(): Promise<void> }> {
    const scope = { organizationId, userId },
      until = Date.now() + 30_000;
    const [owner, name, extra] = repository.split("/");
    if (!owner || !name || extra !== undefined)
      throw new HttpError(
        422,
        "github_repository_invalid",
        "Choose a GitHub repository.",
      );
    const access = await this.access(scope);
    const identity = await access.api.repository(
      await this.repositoryTarget(scope, repository),
    );
    await access.api.http.json(
      `/repositories/${identity.repositoryId}/branches?per_page=1`,
      z.array(z.unknown()).max(1),
    );
    await access.assertCurrent();
    return {
      repositoryId: identity.repositoryId,
      assertReadable: async () => {
        await access.assertCurrent();
        if (Date.now() >= until) throw new HttpError(409, "github_verification_expired", "Repository access needs to be checked again. Retry reading.");
      },
      assertCurrent: async (tx) => {
        await this.store.lockCurrent(tx, scope, access.generation);
        if (Date.now() >= until)
          throw new HttpError(
            409,
            "github_verification_expired",
            "Repository access needs to be checked again. Retry saving.",
          );
      },
    };
  }
  async check(input: RepositoryRequest): Promise<string> {
    return (await this.verify(input)).fingerprint;
  }
  async verify(input: RepositoryRequest): Promise<{ fingerprint: string; repositories: CloudGithubRepositoryIdentity[]; current: true }> {
    return this.verifySelected(input, this.scope(input));
  }

  async verifyBotHistory(bot: { id: string; organizationId: string; ownerUserId: string },
    targets: readonly Pick<CloudGithubRepositoryIdentity, "repository" | "repositoryId">[]): Promise<void> {
    const scope = { organizationId: bot.organizationId, userId: bot.ownerUserId, [historyBot]: bot.id };
    const generation = await this.store.fingerprint(scope);
    const unique = new Map(targets.map(target => [target.repositoryId + ":" + target.repository, target]));
    await mapBounded([...unique.values()], CLOUD_SOURCE_PARALLEL, async target => {
      const [owner, name] = target.repository.split("/");
      if (!owner || !name) throw changed();
      const verified = await this.verifySelected({ ...scope, owner, repositories: [name],
        repositoryIds: [target.repositoryId], access: "read" }, scope);
      if (verified.fingerprint !== generation) throw changed();
      if (verified.repositories[0]?.repository !== target.repository)
        throw new HttpError(403, "github_repository_changed", "The repository changed.");
    });
    await this.store.assertCurrent(scope, generation);
  }

  private async verifySelected(input: RepositoryRequest, scope: CloudGithubConnectionScope) {
    if (
      !githubName.safeParse(input.owner).success ||
      !input.repositories.length ||
      input.repositories.length > 10 ||
      input.repositories.some((name) => !githubName.safeParse(name).success) ||
      (input.repositoryIds &&
        (input.repositoryIds.length !== input.repositories.length ||
          input.repositoryIds.some((id) => !/^[1-9][0-9]{0,15}$/.test(id))))
    )
      throw new HttpError(
        403,
        "github_repository_invalid",
        "Repository access could not be verified.",
      );
    // Every request below goes through `access`, so back-to-back checks with no exchange between them run once.
    const access = await this.access(scope, undefined, { coalesce: true });
    const repositories: CloudGithubRepositoryIdentity[] = [];
    for (const [index, name] of input.repositories.entries()) {
      const target = await this.repositoryTarget(
        scope,
        `${input.owner}/${name}`,
      );
      const repository = await access.api.repository({
        ...target,
        ...(input.repositoryIds
          ? { repositoryId: input.repositoryIds[index]! }
          : {}),
      });
      if (input.access === "write" && !repository.canPush)
        throw new HttpError(
          403,
          "github_cloud_write_denied",
          "Your selected GitHub connection needs write access to this repository.",
        );
      // Repository metadata alone does not prove a fine-grained PAT can read
      // source. The branches endpoint requires Contents read, including for an
      // empty repository, without fetching source into the control plane.
      await access.api.http.json(
        `/repositories/${repository.repositoryId}/branches?per_page=1`,
        z.array(z.unknown()).max(1),
      );
      repositories.push(repository);
    }
    // This check (or the one it coalesces with) ran after the last exchange: the generation was current then.
    await access.assertCurrent();
    return { fingerprint: access.generation, repositories, current: true as const };
  }
}
