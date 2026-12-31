import { HttpError } from "../authz.js";
import { CloudGithubApi, type CloudGithubPullRequest } from "./github-api.js";
import { CloudGithubReviewApi } from "./github-review-api.js";
import {
  CLOUD_GITHUB_PR_WRITES,
  CloudGithubPrRequestSchema,
  type CloudGithubPrAuthority,
  type CloudGithubPrRequest,
} from "./github-pr-contract.js";
import { GITHUB_DIFF_UNAVAILABLE, type CloudGithubRepositoryIdentity } from "./github-http.js";
import type { Tx } from "../db.js";

export interface CloudGithubPrContext {
  workspaceId: string;
  /** A repository after the first of a workspace of several: its state is keyed by (workspace, repository id). */
  other?: { repository: string; repositoryId: string };
  organizationId: string;
  creatorUserId: string;
  actorUserId?: string;
  authorityRevision?: string;
  repository: string;
  repositoryId: string | null;
  repositoryBound?: boolean;
  branch: string | null;
  baseBranch: string;
  headSha: string | null;
  revision: string;
  /** Request-local. Merge acts on the published commits even if the VM restarts. */
  merge?: { revisionChanged: boolean };
}
export interface CloudGithubPrAccess {
  api: CloudGithubApi;
  login?: string;
  avatarUrl?: string;
  generation: string;
  assertCurrent(tx?: Tx): Promise<void>;
}
export type CloudGithubPrOptions = { checkout: boolean; forMerge?: true };
export interface CloudGithubPrDependencies {
  /** Reads and verifies creator, membership, source access and current metadata. */
  /** `repository`: one of a workspace of several's repositories; the first without one. */
  open(workspaceId: string, userId: string, options?: CloudGithubPrOptions, repository?: string): Promise<{ context: CloudGithubPrContext; access: CloudGithubPrAccess }>;
  /** Reconciles canonical metadata only; original checkout and source scope stay fixed. */
  repository(
    context: CloudGithubPrContext,
    identity: CloudGithubRepositoryIdentity,
    access: CloudGithubPrAccess,
    startedAt: Date,
  ): Promise<void>;
  recordPr(
    context: CloudGithubPrContext,
    pr: CloudGithubPullRequest | null,
    access: CloudGithubPrAccess,
  ): Promise<void>;
  /** `repository`: one after the first of a workspace of several, by name; its writes hold its own lease. */
  mutate<T>(
    workspaceId: string,
    userId: string,
    action: () => Promise<T>,
    repository?: string,
  ): Promise<T>;
}
const changed = () =>
  new HttpError(
    409,
    "github_authorization_changed",
    "Your GitHub connection or workspace changed. Refresh before continuing.",
  );

export function githubCheckoutChanged(expected: CloudGithubPrContext, current: CloudGithubPrContext): boolean {
  return (!expected.merge && current.revision !== expected.revision) ||
    current.branch !== expected.branch || current.baseBranch !== expected.baseBranch;
}

export function assertCloudGithubPrContext(expected: CloudGithubPrContext, current: CloudGithubPrContext, checkout = true): void {
  if (current.workspaceId !== expected.workspaceId || current.organizationId !== expected.organizationId ||
    current.creatorUserId !== expected.creatorUserId || current.actorUserId !== expected.actorUserId ||
    current.authorityRevision !== expected.authorityRevision || (checkout && githubCheckoutChanged(expected, current)) ||
    (current.repositoryId && current.repositoryId !== expected.repositoryId)) throw changed();
  if (expected.merge && current.revision !== expected.revision) expected.merge.revisionChanged = true;
}

/** What the requesting app understands beyond the first contract (X-Zeros-Client-Features). */
export type CloudGithubPrClient = { partialChecks: boolean; mergedPulls?: boolean };

/** All published PR data uses HTTPS and the creator's selected user credential.
 * Neither reads nor GitHub API writes start a worker or touch its checkout. */
export class CloudGithubPrService {
  constructor(private readonly deps: CloudGithubPrDependencies) {}

  async execute(workspaceId: string, userId: string, value: unknown, client: CloudGithubPrClient = { partialChecks: false }) {
    // A workspace of several repositories names the repository a request is for.
    const named = value && typeof value === "object" && "repository" in value ? (value as { repository: unknown }).repository : undefined;
    if (named !== undefined && (typeof named !== "string" || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(named)))
      throw new HttpError(422, "invalid_input", "Invalid cloud pull request action.");
    const { repository: _named, ...rest } = (named === undefined ? value : value) as Record<string, unknown>;
    const parsed = CloudGithubPrRequestSchema.safeParse(named === undefined ? value : rest);
    if (!parsed.success)
      throw new HttpError(
        422,
        "invalid_input",
        "Invalid cloud pull request action.",
      );
    const request = parsed.data;
    return CLOUD_GITHUB_PR_WRITES.has(request.op)
      ? this.deps.mutate(workspaceId, userId, () =>
          this.run(workspaceId, userId, request, client, named),
        named)
      : this.run(workspaceId, userId, request, client, named);
  }

  private async run(
    workspaceId: string,
    userId: string,
    request: CloudGithubPrRequest,
    client: CloudGithubPrClient,
    repository?: string,
  ) {
    const open = () => this.deps.open(workspaceId, userId,
      request.op === "gh.prMerge" ? { checkout: true, forMerge: true } : { checkout: true }, repository);
    const initial = await open();
    try {
      return await this.perform(workspaceId, userId, request, client, initial);
    } catch (error) {
      if (CLOUD_GITHUB_PR_WRITES.has(request.op) || !(error instanceof HttpError) ||
        error.status !== 503 || error.code !== "github_verification_expired") throw error;
      // A new admission can restart a read, never extend the failed attempt's
      // deadline or publish its bytes under a different checkout or credential.
      const current = await open();
      assertCloudGithubPrContext(initial.context, current.context);
      if (current.access.generation !== initial.access.generation ||
        current.context.repositoryId !== initial.context.repositoryId) throw changed();
      return this.perform(workspaceId, userId, request, client, current);
    }
  }

  private async perform(
    workspaceId: string,
    userId: string,
    request: CloudGithubPrRequest,
    client: CloudGithubPrClient,
    { context, access }: Awaited<ReturnType<CloudGithubPrDependencies["open"]>>,
  ) {
    if (context.workspaceId !== workspaceId || (context.actorUserId ?? context.creatorUserId) !== userId)
      throw new HttpError(404, "not_found", "Cloud workspace not found.");
    if (!context.branch)
      throw new HttpError(
        409,
        "github_checkout_unavailable",
        "Open this workspace on a branch to enable pull requests.",
      );
    const target = {
      repository: context.repository,
      repositoryId: context.repositoryId,
      branch: context.branch,
      baseBranch: context.baseBranch,
    };
    const startedAt = new Date();
    const identity = await access.api.repository(target);
    const authority: CloudGithubPrAuthority = {
      connectionGeneration: access.generation,
      repositoryId: identity.repositoryId,
      repository: identity.repository,
      branch: context.branch,
      baseBranch: context.baseBranch,
      // Older clients compare the entire receipt with the authority sent before wake.
      contextRevision: request.op === "gh.prMerge" ? request.expected.contextRevision : context.revision,
    };
    if (
      request.expected &&
      Object.keys(authority).some(
        (key) =>
          authority[key as keyof CloudGithubPrAuthority] !==
          request.expected![key as keyof CloudGithubPrAuthority],
      )
    )
      throw changed();
    await this.deps.repository(context, identity, access, startedAt);
    const assertCurrent = () => access.assertCurrent();
    const canonical = {
      ...target,
      repository: identity.repository,
      repositoryId: identity.repositoryId,
    };
    const api = access.api.withRepository(identity);
    const review = new CloudGithubReviewApi(api);
    await assertCurrent();
    // Exact revisions are mandatory for every mutation of an existing PR.
    if (
      CLOUD_GITHUB_PR_WRITES.has(request.op) &&
      "prNumber" in request.params &&
      "headSha" in request.params
    ) {
      const current = await api.get(canonical, request.params.prNumber);
      if (
        current.headSha !== request.params.headSha ||
        current.baseSha !== request.params.baseSha
      )
        throw new HttpError(
          409,
          "github_pr_changed",
          "The pull request changed. Refresh before applying this action.",
        );
      await assertCurrent();
    }
    let result: unknown;
    let remembered: CloudGithubPullRequest | null | undefined;
    switch (request.op) {
      case "gh.authStatus":
        result = {
          authenticated: true,
          ...(access.login ? { login: access.login } : {}),
          ...(access.login && access.avatarUrl ? { avatarUrl: access.avatarUrl } : {}),
        };
        break;
      case "gh.repoAccess":
        result = identity.canPush
          ? { state: "ok", connected: true }
          : {
              state: "blocked",
              connected: true,
              code: "GITHUB_FORBIDDEN_SCOPE",
              message: "This GitHub connection cannot push to this repository.",
              remediation:
                "Ask for write access on GitHub, or select a connection that has it.",
            };
        break;
      case "gh.prSync":
        remembered = await api.find(canonical);
        result = remembered;
        break;
      case "gh.prGet":
        remembered = await api.get(canonical, request.params.prNumber);
        result = remembered;
        break;
      case "gh.prList":
        result = await api.list(canonical, request.params.state);
        break;
      case "gh.prChecks":
        result = await api.checks(canonical, request.params.prNumber, { partial: client.partialChecks });
        break;
      case "gh.prCheckAnnotations":
        result = await api.checkAnnotations(canonical, request.params.prNumber, request.params.checkRunId);
        break;
      case "gh.prCheckLog":
        result = await api.checkLog(canonical, request.params.prNumber, request.params.checkRunId);
        break;
      case "gh.prCommits":
        result = await api.commits(canonical, request.params.prNumber);
        break;
      case "gh.prReviews":
        result = await api.reviews(canonical, request.params.prNumber);
        break;
      case "gh.prInlineReview":
        result = await review.get(canonical, request.params.prNumber);
        break;
      case "gh.prReviewDiff":
        result = await api.diff(canonical, request.params.prNumber).catch(async (error: unknown) => {
          // A permanent refusal names the PR's revision: it is answered only under authority that is still current.
          if (error instanceof HttpError && error.code === GITHUB_DIFF_UNAVAILABLE) await assertCurrent();
          throw error;
        });
        break;
      case "gh.prCreate": {
        if (!context.headSha)
          throw new HttpError(
            409,
            "github_checkout_unavailable",
            "Confirm and push the workspace branch before creating its pull request.",
          );
        remembered = await api.create(
          canonical,
          request.params,
          context.headSha,
        );
        result = remembered;
        break;
      }
      case "gh.prUpdate": {
        const { prNumber, baseSha: _baseSha, ...input } = request.params;
        remembered = await api.update(canonical, prNumber, input);
        result = remembered;
        break;
      }
      case "gh.prMarkReady":
        remembered = await api.ready(
          canonical,
          request.params.prNumber,
          request.params.headSha,
        );
        result = remembered;
        break;
      case "gh.prRerunFailed":
        result = await api.rerunFailed(
          canonical,
          request.params.prNumber,
          request.params.headSha,
        );
        break;
      case "gh.prAutoMerge":
        result = await api.autoMerge(canonical, request.params.prNumber, request.params);
        break;
      case "gh.prMerge":
        result = await api.merge(
          canonical,
          request.params.prNumber,
          request.params,
        );
        // The merge reply only names the resulting commit. A later sync can repair a missing observation.
        if (client.mergedPulls) {
          const merged = await api.get(canonical, request.params.prNumber).catch(() => null);
          if (merged?.state === "merged" && merged.headSha === request.params.headSha) remembered = merged;
        }
        break;
      case "gh.prComment": {
        const p = request.params;
        if (p.kind === "line") {
          if (p.startLine !== undefined && p.startLine > p.line)
            throw new HttpError(
              422,
              "invalid_input",
              "The comment range must end after it starts.",
            );
          result = await api.lineComment(canonical, p.prNumber, {
            ...p,
            commitSha: p.headSha,
          });
        } else if (p.kind === "reply")
          result = await review.reply(canonical, p.prNumber, p);
        else if (p.kind === "resolve")
          result = await review.resolve(canonical, p.prNumber, p);
        else if (p.kind === "approve")
          result = await api.approve(canonical, p.prNumber, p);
        else result = await api.comment(canonical, p.prNumber, p.body);
        break;
      }
    }
    const write = CLOUD_GITHUB_PR_WRITES.has(request.op);
    try {
      await assertCurrent();
    } catch (error) {
      if (!write) throw error;
      return { authority, authorityCurrent: false, result };
    }
    if (remembered !== undefined) {
      if (CLOUD_GITHUB_PR_WRITES.has(request.op)) {
        // GitHub already confirmed the public mutation. The next status read
        // repairs metadata if this optional catalog update is unavailable.
        await this.deps.recordPr(context, remembered, access).catch(() => {});
      } else await this.deps.recordPr(context, remembered, access);
    }
    // Older apps may already hold a newer checkout snapshot. Accept the write without republishing the old one.
    if (request.op === "gh.prMerge" && (authority.contextRevision !== context.revision || context.merge?.revisionChanged))
      return { authority, authorityCurrent: false, result };
    return { authority, result };
  }
}
