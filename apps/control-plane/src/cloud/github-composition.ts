import type pg from "pg";
import { withGithubReadScope } from "./github-http.js";
import { CLOUD_SOURCE_PARALLEL, mapBounded } from "./source-authority.js";
import type { GithubBackendConfig } from "../config.js";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { HttpError } from "../authz.js";
import { CloudGithubConnections } from "./github-connections.js";
import { CloudGithubConnectionStore } from "./github-connections-store.js";
import { CloudGithubSourceIdentities } from "./github-source-identities.js";
import { CloudV2SourceAuthority, type CloudSourceProof } from "./source-authority.js";
import { PostgresGithubVerificationStore } from "./github-verification-store.js";
import { CloudGithubPrStore } from "./github-pr-store.js";
import { CloudGithubPrService, assertCloudGithubPrContext } from "./github-pr-service.js";
import { CloudGithubActions } from "./github-actions.js";
import { createSelectedCloudGithubTokens, GITHUB_HELD_TOKEN_RENEW_MS } from "./github-selected-tokens.js";
import { cloudV2WorkspaceFromRow, type CloudV2Store, type CloudV2Workspace } from "./store.js";
import { requireWorkspaceCreator } from "./workspace-access.js";
import { CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "./workspace-access.js";
import type { CloudV2ComputerSourceResolver } from "./computer-provenance.js";
import type { CloudV2Computers } from "./computer.js";
import { z } from "zod";
import { setupSelectionUnavailable, workspaceSetupBuild } from "./setup-selection.js";
import { withSystemTx } from "../db.js";
import { cloudGithubRequestContext, type CloudGithubRequestFence } from "./github-request-context.js";
import { createCloudGithubWorkerConfig } from "./github-worker-config.js";
import { createCloudGithubCatalog } from "./github-catalog.js";
import { cacheRepositoryIdentities } from "./repository-identity-cache.js";
import { EMPTY_REPOSITORY_HEAD, type RemoteBranchHead } from "./pending-create.js";
import { createDevGithubChooser } from "./dev-github-chooser.js";
import type { Config } from "../config.js";

export function createCloudGithubServices(
  pool: pg.Pool,
  config: GithubBackendConfig | null,
  keys: CloudAgentCredentialKeys,
  workspaces: Pick<CloudV2Store, "get" | "transition">,
  fetchImpl: typeof fetch = fetch,
  preview?: Pick<Config, "development" | "previewRouterProof">,
) {
  const connections = new CloudGithubConnections(
    new CloudGithubConnectionStore(pool, keys, { accountConnection: config?.accountConnection === true }),
    config,
    fetchImpl,
  );
  const identities = new CloudGithubSourceIdentities(pool),
    metadata = new CloudGithubPrStore(pool),
    actions = new CloudGithubActions(pool),
    verifications = new PostgresGithubVerificationStore(pool);
  const devGithub = preview && createDevGithubChooser(preview, connections.store, fetchImpl);
  const source = new CloudV2SourceAuthority(
    pool,
    {
      fingerprintFor: input => connections.fingerprintFor(input),
      check: input => connections.check(input),
      async verify(input) {
        const repository = `${input.owner}/${input.repositories[0]}`;
        if (!devGithub?.isFixtureRepository(repository)) return connections.verify(input);
        if (!input.organizationId || input.repositories.length !== 1 || !input.repositoryIds?.[0])
          throw new HttpError(403, "github_access_denied", "Select the assigned Dev fixture repository.");
        const scope = { organizationId: input.organizationId, userId: input.userId };
        const fingerprint = await connections.store.fingerprint(scope);
        await devGithub.run(scope, { repository, repositoryId: input.repositoryIds[0] });
        await connections.store.assertCurrent(scope, fingerprint);
        return { fingerprint, repositories: [{ repository, repositoryId: input.repositoryIds[0] }] };
      },
    },
    () => Date.now(),
    (workspace, sources, tx) => identities.targets(workspace, sources, tx),
    verifications,
  );
  const token = createSelectedCloudGithubTokens(pool, connections, fetchImpl);
  const resolveRepository: CloudV2ComputerSourceResolver = async (
    organizationId,
    userId,
    target,
    request,
  ) => {
    const fixture = target.repository.toLowerCase();
    if (devGithub?.isFixtureRepository(fixture)) {
      const scope = { organizationId, userId };
      // A preview keeps the person's GitHub grant in the broker, which reads it
      // only with their bearer. Without one (the builder, automatic refreshes)
      // only the assigned run the broker holds confirms a pinned identity.
      if (request?.authorization) {
        const identity = request.build
          ? await devGithub.prepare(scope, fixture, request.authorization)
          : await devGithub.identity(scope, fixture, request.authorization);
        return { repository: identity.repository, repositoryId: String(identity.repositoryId) };
      }
      if (!target.repositoryId) throw new HttpError(401, "unauthorized", "Sign in to GitHub from this Dev preview.");
      const run = await devGithub.run(scope, { repository: fixture, repositoryId: target.repositoryId });
      return { repository: run.repository, repositoryId: String(run.repositoryId) };
    }
    const access = await connections.access({ organizationId, userId });
    const repository = await access.api.repository(target);
    await access.api.http.json(
      `/repositories/${repository.repositoryId}/branches?per_page=1`,
      z.array(z.unknown()).max(1),
    );
    await access.assertCurrent();
    return {
      repository: repository.repository,
      repositoryId: repository.repositoryId,
    };
  };
  // Only for checks that verify access through `source` right afterwards.
  const resolveRecentRepository = cacheRepositoryIdentities(resolveRepository);
  const workspaceSetup = async (
    workspace: CloudV2Workspace,
    computers: Pick<
      CloudV2Computers,
      "buildSourceTargets" | "recipeForRepositoryId"
    >,
  ) => {
    if (!workspace.computerBuildId) return null;
    const target = await identities.primary(workspace);
    const sources = await computers.buildSourceTargets(
      workspace.organizationId,
      workspace.computerBuildId,
    );
    // Restored files keep their original ledger. A newer clean base may have
    // a different recipe; never run a reused name's setup on the old source.
    if (!sources.some((source) => source.repositoryId === target.repositoryId))
      return null;
    const original = await workspaceSetupBuild(pool, workspace);
    if (!original?.setupBuildId) return null;
    const recipe = await computers.recipeForRepositoryId(
      workspace.organizationId,
      original.setupBuildId,
      target.repositoryId,
    );
    if (recipe.setupScript && original.setupLegacy) throw setupSelectionUnavailable();
    if (recipe.setup === undefined && recipe.setupScript === undefined) return null;
    return { ...(recipe.setup !== undefined ? { setup: recipe.setup } : {}), ...(recipe.setupScript ? { setupScript: recipe.setupScript } : {}) };
  };
  const authorizeSource = async (workspace: CloudV2Workspace, options?: { renew?: boolean; requireFresh?: boolean }) => {
    await source.workspace(workspace, options?.renew, options?.requireFresh);
  };
  const observedRefreshes = new WeakSet<Promise<void>>();
  const refreshVerifiedBinding = async (workspace: CloudV2Workspace) => {
    requireWorkspaceCreator(workspace);
    const scope = { organizationId: workspace.organizationId, userId: workspace.creatorUserId };
    // One transaction: the reads take no locks, and the write still locks and checks the connection before it.
    await withSystemTx(pool, async tx => {
      const target = await identities.primary(workspace, tx);
      const fingerprint = await connections.store.fingerprint(scope, tx);
      const verified = await verifications.read({ ...scope, repositoryId: target.repositoryId, fingerprint }, tx);
      if (!verified?.canonicalRepository || !verified.observedAt || verified.failure) return;
      const saved = await metadata.context(workspace.id, workspace.creatorUserId, tx);
      await metadata.repository(saved, { repositoryId: target.repositoryId, repository: verified.canonicalRepository }, {
        at: verified.observedAt, assertCurrent: tx => connections.store.lockCurrent(tx, scope, fingerprint),
      }, tx);
    });
  };
  const continueSource = async (workspace: CloudV2Workspace, proof?: CloudSourceProof) => {
    const lease = await source.continueWorkspace(workspace, proof);
    if (lease.refresh && !observedRefreshes.has(lease.refresh)) {
      observedRefreshes.add(lease.refresh);
      void lease.refresh.then(() => refreshVerifiedBinding(workspace)).catch(() => {});
    }
    return lease;
  };
  const authorizePerson = async (id: string, userId: string, requireFresh = false) => {
    const before = await metadata.context(id, userId);
    const workspace = before.actorUserId ? await withSystemTx(pool, async tx => {
      const row = (await tx.query<Parameters<typeof cloudV2WorkspaceFromRow>[0]>(`SELECT w.* FROM cloud_v2_workspaces w
        WHERE w.id=$1 AND w.execution_mode='active' AND w.state NOT IN ('deleted','deleting')
          AND ${cloudV2ActorAccess("$2")} AND ${CLOUD_V2_LIVE_ACCESS}`, [id, userId])).rows[0];
      if (!row) throw new HttpError(404, "not_found", "Cloud workspace not found.");
      return cloudV2WorkspaceFromRow(row);
    }) : await workspaces.get(id, before.creatorUserId);
    if (before.actorUserId) {
      const scope = await withSystemTx(pool, tx => tx.query<{ source_repositories: string[] }>(
        "SELECT source_repositories FROM cloud_v2_workspaces WHERE id=$1", [id]));
      await source.viewer(workspace.organizationId, userId, await identities.targets(workspace, scope.rows[0]?.source_repositories ?? []), false,0,requireFresh);
    }
    else await authorizeSource(workspace,{ requireFresh });
    assertCloudGithubPrContext(before, await metadata.context(id, userId));
    return workspace;
  };
  const context = async (id: string, userId: string) => {
    const workspace = await authorizePerson(id, userId);
    await actions.assertCurrent(id);
    const value = await metadata.context(id, userId),
      primary = await identities.primary(workspace);
    if (value.repositoryId && value.repositoryId !== primary.repositoryId)
      throw new HttpError(
        409,
        "github_repository_changed",
        "The workspace's saved repository identity changed.",
      );
    return { ...value, repositoryId: primary.repositoryId };
  };
  const open = cloudGithubRequestContext({ pool, connections, metadata, actions, verifications,
    authorize: async (id, userId) => { await authorizePerson(id, userId,true); }, fetch: fetchImpl });
  const service = new CloudGithubPrService({
    open,
    repository: async (value, identity, access, startedAt) => {
      await withSystemTx(pool, async tx => {
        await metadata.repository(value, identity, {
          at: startedAt, generation: access.generation, assertCurrent: tx => access.assertCurrent(tx),
        }, tx);
        await access.assertCurrent(tx);
      });
    },
    recordPr: async (value, pr, access) => {
      await withSystemTx(pool, async tx => {
        await access.assertCurrent(tx);
        await metadata.recordPr(value, pr, access.generation, tx);
        await access.assertCurrent(tx);
      });
      await access.assertCurrent();
    },
    mutate: async (id, userId, action, repository) => {
      await context(id, userId);
      // A later repository of a workspace of several: its own lease, by its verified identity.
      const other = repository === undefined ? undefined : (await metadata.context(id, userId, undefined, repository)).other;
      return actions.run(id, action, other ? { repositoryId: other.repositoryId, repository: other.repository } : undefined);
    },
  });
  const documents = createCloudGithubCatalog({ pool, metadata });
  const binding = async (workspace: CloudV2Workspace, mode: "admission" | "continuation" = "admission", pending?: ReturnType<CloudGithubConnections["access"]>) => {
    requireWorkspaceCreator(workspace);
    const target = await identities.primary(workspace);
    if (mode === "continuation") {
      // Configuration refresh must still apply provider removals during an
      // outage. The canonical binding was verified on admission and cannot be
      // reconstructed from a possibly reused name; require the original ID.
      // Successful source checks already resolved the immutable ID. Reuse
      // that result to discover transfers, with no extra provider request.
      await refreshVerifiedBinding(workspace);
      const saved = await metadata.context(workspace.id, workspace.creatorUserId);
      if (saved.repositoryId && saved.repositoryId !== target.repositoryId)
        throw new HttpError(409, "github_repository_changed", "The saved GitHub repository identity changed.");
      if (saved.repositoryId) return { repositoryId: saved.repositoryId, repository: saved.repository,
        previousRepositories: await metadata.aliases(workspace) };
    }
    const grant = await (pending ?? connections.access({
        organizationId: workspace.organizationId,
        userId: workspace.creatorUserId,
      }));
    const startedAt = new Date();
    const identity = await grant.api.repository(target),
      previousRepositories = await metadata.aliases(workspace);
    await grant.assertCurrent();
    await metadata.repository(
      await metadata.context(workspace.id, workspace.creatorUserId),
      identity,
      { at: startedAt, generation: grant.generation, assertCurrent: tx => connections.store.lockCurrent(tx,
        { organizationId: workspace.organizationId, userId: workspace.creatorUserId }, grant.generation) },
    );
    await grant.assertCurrent();
    return {
      repositoryId: identity.repositoryId,
      repository: identity.repository,
      previousRepositories,
    };
  };
  const workerIdentity = async (workspace: CloudV2Workspace, mode: "admission" | "continuation") => {
    requireWorkspaceCreator(workspace);
    const scope = { organizationId: workspace.organizationId, userId: workspace.creatorUserId };
    const access = connections.access(scope);
    const [repositoryBinding, gitIdentity] = await Promise.all([binding(workspace, mode, access), connections.gitIdentity(scope, access)]);
    return { repositoryBinding, gitIdentity };
  };
  const workerConfiguration = createCloudGithubWorkerConfig({ pool, connections, metadata });
  const workspaceToken = async (
    workspace: CloudV2Workspace,
    access: "read" | "write" | "user" = "read",
    purpose: "git" | "gh" = "git",
    failedTokenSha256?: string,
    holdMs?: number,
  ) => {
    requireWorkspaceCreator(workspace);
    if (!failedTokenSha256) {
      // A held grant renews its App pair early, best effort (GITHUB_HELD_TOKEN_RENEW_MS).
      const { context: value, access: grant } = holdMs
        ? await open(workspace.id, workspace.creatorUserId, { checkout: false }, undefined, GITHUB_HELD_TOKEN_RENEW_MS)
        : await open(workspace.id, workspace.creatorUserId, { checkout: false });
      return token({ organizationId: value.organizationId, userId: value.creatorUserId },
        { repository: value.repository, repositoryId: value.repositoryId }, access, purpose, () => grant.assertCurrent(), undefined, grant, holdMs);
    }
    await authorizeSource(workspace);
    return token(
      {
        organizationId: workspace.organizationId,
        userId: workspace.creatorUserId,
      },
      await identities.primary(workspace),
      access,
      purpose,
      () => authorizeSource(workspace),
      failedTokenSha256,
      undefined,
      holdMs,
    );
  };
  /** workspaceToken's common case for a worker, in two transactions that `fence` (its session) opens: the authority
   * read and the recheck after GitHub confirmed access. When only the source verification is due, `continueSource`
   * (the caller's own source lease, false to decline) runs and the authority read is retried once, as workspaceToken
   * would have read it after the same lease. Null when a credential renewal or a source verification is still due,
   * which workspaceToken's own path performs. */
  const workerToken = async (fence: CloudGithubRequestFence, purpose: "git" | "gh", holdMs?: number, continueSource?: () => Promise<boolean>) => {
    const renewBelowMs = holdMs ? GITHUB_HELD_TOKEN_RENEW_MS : undefined;
    let due = false;
    let opened = await open.current(fence, { checkout: false }, renewBelowMs, { due: () => { due = true; } });
    if (!opened && due && continueSource && await continueSource())
      opened = await open.current(fence, { checkout: false }, renewBelowMs, { continued: true });
    if (!opened) return null;
    const { context: value, access: grant } = opened;
    return token({ organizationId: value.organizationId, userId: value.creatorUserId },
      { repository: value.repository, repositoryId: value.repositoryId }, "user", purpose, () => grant.assertCurrent(), undefined, grant, holdMs);
  };
  const checkedBranchHead = async (access: Awaited<ReturnType<CloudGithubConnections["access"]>>,
    repositoryId: string, branch: string, getDefaultBranch?: () => string | Promise<string>): Promise<RemoteBranchHead> => {
    try {
      const result = await access.api.http.json(
        `/repositories/${repositoryId}/branches/${encodeURIComponent(branch)}`,
        z.object({ commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) }),
        // A renamed branch's old name redirects for good, and Git doesn't serve it: gone, not an outage.
        { mayBeGone: true },
      );
      return result.commit.sha;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      if (!getDefaultBranch) return null;
      // A missing ref also occurs in repositories that already have commits.
      const branches = await access.api.http.json(`/repositories/${repositoryId}/branches?per_page=1`, z.array(z.unknown()).max(1));
      await access.assertCurrent();
      return branches.length === 0 && branch === await getDefaultBranch() ? EMPTY_REPOSITORY_HEAD : null;
    }
  };
  function remoteHead(organizationId: string, userId: string, repository: string, branch: string, repositoryId?: string): Promise<string | null>;
  function remoteHead(organizationId: string, userId: string, repository: string, branch: string, repositoryId: string | undefined, detectEmpty: true): Promise<RemoteBranchHead>;
  async function remoteHead(
    organizationId: string,
    userId: string,
    repository: string,
    branch: string,
    repositoryId?: string,
    detectEmpty = false,
  ): Promise<RemoteBranchHead> {
    const access = await connections.access({ organizationId, userId });
    const identity = await access.api.repository({
      repository,
      ...(repositoryId ? { repositoryId } : {}),
    });
    const head = await checkedBranchHead(access, identity.repositoryId, branch,
      detectEmpty && branch === identity.defaultBranch ? () => identity.defaultBranch : undefined);
    await access.assertCurrent();
    return head;
  }

  async function defaultBranch(organizationId: string, userId: string, target: { repository: string; repositoryId: string }): Promise<string> {
    const access = await connections.access({ organizationId, userId });
    const identity = await access.api.repository(target);
    await access.assertCurrent();
    return identity.defaultBranch;
  }
  /** A project create's GitHub checks, as its creator: every repository's
   * access through the verification cache (a check from the last ten minutes,
   * such as the Create page's warm, is reused; a denial or revocation is not),
   * a few at a time, then each base branch's head. One read scope: no GitHub
   * read is made twice in one create. A repository the creator can't read, or
   * a branch it lacks, refuses the create and names it. */
  const projectAccess = (organizationId: string, userId: string,
    repositories: readonly { repository: string; repositoryId: string; baseBranch?: string | null | undefined }[], includeBranchDetails = false) =>
    withGithubReadScope(async () => {
      await source.targets(organizationId, userId, repositories.map((entry) => ({ repository: entry.repository, repositoryId: entry.repositoryId })),
        true, { nameDenied: true, parallel: true });
      const access = await connections.access({ organizationId, userId });
      const checked = await mapBounded(repositories, CLOUD_SOURCE_PARALLEL, async (entry) => {
        let defaultBranch: string | undefined;
        const getDefaultBranch = async () => defaultBranch ??= (await access.api.repository({
          repository: entry.repository, repositoryId: entry.repositoryId,
        })).defaultBranch;
        const baseBranch = entry.baseBranch ?? await getDefaultBranch();
        const head = await checkedBranchHead(access, entry.repositoryId, baseBranch, getDefaultBranch);
        if (head === null)
          throw new HttpError(404, "repository_branch_not_found", `Branch ${baseBranch} does not exist in ${entry.repository}.`,
            includeBranchDetails ? { repository: entry.repository, branch: baseBranch } : undefined);
        return { repository: entry.repository, repositoryId: entry.repositoryId, baseBranch, baseCommit: head === EMPTY_REPOSITORY_HEAD ? null : head };
      });
      await access.assertCurrent();
      return checked;
    });
  return {
    projectAccess,
    connections,
    identities,
    metadata,
    service,
    mergedPulls: async (id: string, userId: string, repository?: string, before?: number) => {
      // Admission verifies every source. Resolve the history name under that
      // connection, including names seen only by source verification.
      const { context, access } = await open(id, userId, { checkout: true });
      return withSystemTx(pool, async tx => {
        await access.assertCurrent(tx);
        const result = await metadata.mergedPulls(tx, context, access.generation, repository, before);
        await access.assertCurrent(tx);
        return result;
      });
    },
    documents,
    source,
    authorizeSource,
    continueSource,
    binding,
    workerIdentity,
    workerConfiguration,
    token,
    workspaceToken,
    workerToken,
    resolveRepository,
    resolveRecentRepository,
    workspaceSetup,
    remoteHead,
    defaultBranch,
  };
}
