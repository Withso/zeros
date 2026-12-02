import { HttpError } from "../authz.js";
import { CloudGithubApi, type CloudGithubPullRequest } from "./github-api.js";
import { CloudGithubReviewApi } from "./github-review-api.js";
import {
  CLOUD_GITHUB_PR_WRITES,
  CloudGithubPrRequestSchema,
  type CloudGithubPrAuthority,
  type CloudGithubPrRequest,
} from "./github-pr-contract.js";
import type { CloudGithubRepositoryIdentity } from "./github-http.js";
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
}
export interface CloudGithubPrAccess {
  api: CloudGithubApi;
  login?: string;
  avatarUrl?: string;
  generation: string;
  assertCurrent(tx?: Tx): Promise<void>;
}
export interface CloudGithubPrDependencies {
  /** Reads and verifies creator, membership, source access and current metadata. */
  /** `repository`: one of a workspace of several's repositories; the first without one. */
  open(workspaceId: string, userId: string, options?: { checkout: boolean }, repository?: string): Promise<{ context: CloudGithubPrContext; access: CloudGithubPrAccess }>;
  /** Reconciles canonical metadata only; original checkout and source scope stay fixed. */
  repository(
    context: CloudGithubPrContext,
    identity: CloudGithubRepositoryIdentity,
    access: CloudGithubPrAccess,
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

export function assertCloudGithubPrContext(expected: CloudGithubPrContext, current: CloudGithubPrContext, checkout = true): void {
  if (current.workspaceId !== expected.workspaceId || current.organizationId !== expected.organizationId ||
    current.creatorUserId !== expected.creatorUserId || current.actorUserId !== expected.actorUserId || current.authorityRevision !== expected.authorityRevision || (checkout && (current.revision !== expected.revision ||
    current.branch !== expected.branch || current.baseBranch !== expected.baseBranch)) ||
    (current.repositoryId && current.repositoryId !== expected.repositoryId)) throw changed();
}

/** All published PR data uses HTTPS and the creator's selected user credential.
 * Neither reads nor GitHub API writes start a worker or touch its checkout. */
/** Reads every Mac polls for the same PR (status bar, summary, Review). The same person's identical read shares one
 * GitHub call for a short window. Each request still opens its own authority and runs its own release check before a
 * shared answer is returned, so access is checked per request as before; only the GitHub data may be up to this old. */
const SHARED_READS = new Set(["gh.prGet", "gh.prChecks", "gh.prCommits", "gh.prReviews"]);
const SHARED_READ_MS = 15_000;
const SHARED_ENTRIES = 256, SHARED_BYTES = 8 * 1024 * 1024;
type SharedRead = { at: number; workspaceId: string; bytes: number; value: unknown };

export class CloudGithubPrService {
  constructor(private readonly deps: CloudGithubPrDependencies) {}
  private readonly sharedReads = new Map<string, SharedRead>();
  private readonly sharedFlights = new Map<string, { workspaceId: string; promise: Promise<unknown> }>();
  private sharedBytes = 0;
  private forgetShared(workspaceId: string): void {
    for (const [key, entry] of this.sharedReads) if (entry.workspaceId === workspaceId) this.dropShared(key);
    for (const [key, flight] of this.sharedFlights) if (flight.workspaceId === workspaceId) this.sharedFlights.delete(key);
  }
  private dropShared(key: string): void {
    const entry = this.sharedReads.get(key);
    if (entry) { this.sharedBytes -= entry.bytes; this.sharedReads.delete(key); }
  }
  private rememberShared(key: string, workspaceId: string, value: unknown): void {
    const bytes = JSON.stringify(value)?.length ?? 0;
    if (bytes > SHARED_BYTES / 8) return;
    this.dropShared(key);
    this.sharedReads.set(key, { at: Date.now(), workspaceId, bytes, value });
    this.sharedBytes += bytes;
    for (const oldest of this.sharedReads.keys()) {
      if (this.sharedReads.size <= SHARED_ENTRIES && this.sharedBytes <= SHARED_BYTES) break;
      this.dropShared(oldest);
    }
  }

  async execute(workspaceId: string, userId: string, value: unknown) {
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
    if (!CLOUD_GITHUB_PR_WRITES.has(request.op)) return this.run(workspaceId, userId, request, named);
    // A write changes what every shared read would show: forget them before and after it.
    this.forgetShared(workspaceId);
    try {
      return await this.deps.mutate(workspaceId, userId, () => this.run(workspaceId, userId, request, named), named);
    } finally { this.forgetShared(workspaceId); }
  }

  private async run(
    workspaceId: string,
    userId: string,
    request: CloudGithubPrRequest,
    repository?: string,
  ) {
    const open = () => repository ? this.deps.open(workspaceId, userId, { checkout: true }, repository) : this.deps.open(workspaceId, userId);
    const initial = await open();
    // Keyed by everything this request's own authority read established: the same person, credential generation,
    // checkout context and repository, and the exact operation.
    const sharedKey = SHARED_READS.has(request.op) ? JSON.stringify([workspaceId, userId, repository ?? null,
      initial.access.generation, initial.context.actorUserId ?? initial.context.creatorUserId, initial.context.authorityRevision ?? null,
      initial.context.revision, initial.context.repositoryId ?? null, initial.context.branch, initial.context.baseBranch,
      request.op, request.params]) : undefined;
    if (sharedKey) {
      const settled = this.sharedReads.get(sharedKey);
      if (settled && Date.now() - settled.at < SHARED_READ_MS) {
        // Every shared answer is released only after this request's own authority check, as an unshared read is.
        await initial.access.assertCurrent();
        return structuredClone(settled.value);
      }
      if (settled) this.dropShared(sharedKey);
      const flight = this.sharedFlights.get(sharedKey);
      if (flight) {
        const value = await flight.promise;
        // This request's authority was read before the shared data arrived: check it again before answering.
        await initial.access.assertCurrent();
        return structuredClone(value);
      }
    }
    const reading = this.read(workspaceId, userId, request, initial, open);
    if (!sharedKey) return reading;
    const flight = { workspaceId, promise: reading };
    this.sharedFlights.set(sharedKey, flight);
    try {
      const value = await reading;
      if (this.sharedFlights.get(sharedKey) === flight) this.rememberShared(sharedKey, workspaceId, value);
      return value;
    } finally { if (this.sharedFlights.get(sharedKey) === flight) this.sharedFlights.delete(sharedKey); }
  }

  private async read(workspaceId: string, userId: string, request: CloudGithubPrRequest,
    initial: Awaited<ReturnType<CloudGithubPrDependencies["open"]>>,
    open: () => ReturnType<CloudGithubPrDependencies["open"]>) {
    try {
      return await this.perform(workspaceId, userId, request, initial);
    } catch (error) {
      if (CLOUD_GITHUB_PR_WRITES.has(request.op) || !(error instanceof HttpError) ||
        error.status !== 503 || error.code !== "github_verification_expired") throw error;
      // A new admission can restart a read, never extend the failed attempt's
      // deadline or publish its bytes under a different checkout or credential.
      const current = await open();
      assertCloudGithubPrContext(initial.context, current.context);
      if (current.access.generation !== initial.access.generation ||
        current.context.repositoryId !== initial.context.repositoryId) throw changed();
      return this.perform(workspaceId, userId, request, current);
    }
  }

  private async perform(
    workspaceId: string,
    userId: string,
    request: CloudGithubPrRequest,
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
    const identity = await access.api.repository(target);
    const authority: CloudGithubPrAuthority = {
      connectionGeneration: access.generation,
      repositoryId: identity.repositoryId,
      repository: identity.repository,
      branch: context.branch,
      baseBranch: context.baseBranch,
      contextRevision: context.revision,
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
    await this.deps.repository(context, identity, access);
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
      case "gh.prSync": {
        if (request.params.url) {
          const url = new URL(request.params.url),
            match = /^\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]*)$/.exec(
              url.pathname,
            );
          if (
            !match ||
            match[1]!.toLowerCase() !== identity.repository.toLowerCase()
          )
            throw new HttpError(
              409,
              "github_pr_identity_changed",
              "The pull request URL does not match this workspace repository.",
            );
          remembered = await api.get(canonical, Number(match[2]));
        } else remembered = await api.find(canonical);
        result = remembered;
        break;
      }
      case "gh.prGet":
        remembered = await api.get(canonical, request.params.prNumber);
        result = remembered;
        break;
      case "gh.prList":
        result = await api.list(canonical, request.params.state);
        break;
      case "gh.prChecks":
        result = await api.checks(canonical, request.params.prNumber);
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
        result = await api.diff(canonical, request.params.prNumber);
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
      case "gh.prMerge":
        result = await api.merge(
          canonical,
          request.params.prNumber,
          request.params,
        );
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
    return { authority, result };
  }
}
