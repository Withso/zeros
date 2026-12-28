// GENERATED from apps/control-plane/src/cloud/github-api.ts by apps/cloud-worker/scripts/sync-github-reads.mjs. Do not edit: change the source and
// run `node apps/cloud-worker/scripts/sync-github-reads.mjs`.
import { z } from "zod";
import { HttpError } from "./http-error.js";
import {
  CloudGithubHttp,
  GITHUB_DIFF_UNAVAILABLE,
  GithubTemporaryError,
  githubDate,
  githubActorLogin,
  githubId,
  githubName,
  githubSha,
  resolveCloudGithubRepository,
  type CloudGithubHttpOptions,
  type CloudGithubRepositoryIdentity,
  type CloudGithubRepositoryTarget,
} from "./github-http.js";

export type CloudGithubPrTarget = CloudGithubRepositoryTarget & {
  branch: string;
  baseBranch: string;
};
const repository = z.object({
  id: githubId,
  name: githubName,
  private: z.boolean().optional(),
  owner: z.object({ login: githubName }),
});
const ref = z.object({
  ref: z.string().min(1).max(255),
  sha: githubSha,
  repo: repository.nullable(),
});
const person = z.object({
  login: githubActorLogin,
  avatar_url: z.string().url().max(512).nullable().optional(),
});
const pullSchema = z.object({
  number: githubId,
  node_id: z.string().min(1).max(256),
  html_url: z.string().url(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().nullable().optional(),
  title: z.string().max(1024),
  body: z.string().max(100_000).nullable(),
  user: z.object({ login: githubActorLogin, avatar_url: z.string().url().max(512).nullable().optional() }).nullable(),
  base: ref,
  head: ref,
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().max(64).optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changed_files: z.number().int().nonnegative().optional(),
  requested_reviewers: z.array(person).max(100).optional(),
  assignees: z.array(person).max(100).optional(),
  labels: z
    .array(z.object({ name: z.string().min(1).max(100), color: z.string().max(16).nullable().optional() }))
    .max(100)
    .optional(),
  created_at: githubDate,
  updated_at: githubDate,
  merged_at: githubDate.nullable().optional(),
  merge_commit_sha: githubSha.nullable().optional(),
});
type Pull = z.infer<typeof pullSchema>;
const prChanged = () =>
  new HttpError(
    409,
    "github_pr_changed",
    "The pull request changed. Refresh before trying again.",
  );
const identityChanged = () =>
  new HttpError(
    409,
    "github_pr_identity_changed",
    "This pull request does not match the workspace repository and branch.",
  );
// Keep the final operation bound to the verified ID even if a transfer reuses
// its previous owner/name between repository resolution and the request.
const repoPath = (repository: CloudGithubRepositoryIdentity) =>
  `/repositories/${repository.repositoryId}`;

// Keep in sync with apps/desktop/shared/check-run-reason.ts: the control plane imports no workspace package.
/** Conclusions whose check-run output can say why the run failed or never started. */
const EXPLAINED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);
const CHECK_REASON_MAX_LENGTH = 500;
/** Output summaries can be 64 KiB; only the start can reach the reason. */
const SCANNED_LENGTH = 8_000;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const codePoint = (value: number) => value > 0 && value <= 0x10ffff && (value < 0xd800 || value > 0xdfff) ? String.fromCodePoint(value) : "";

/** Markdown or HTML from a check run's output as one line of plain text. */
function plainText(value: string | null | undefined): string {
  if (!value) return "";
  // Entities decode first so decoded angle brackets go with the rest; no `<` or `>` survives, so no tag can.
  return value.slice(0, SCANNED_LENGTH)
    .replace(/&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g,
      (_, decimal?: string, hex?: string, name?: string) =>
        decimal ? codePoint(Number(decimal)) : hex ? codePoint(parseInt(hex, 16)) : ENTITIES[name ?? ""] ?? "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<\/?[A-Za-z][^<>]*(?:>|$)/g, " ")
    .replace(/[<>]/g, "")
    .split("\n")
    .filter(line => !(/^[\s|:-]+$/.test(line) && line.includes("---")) && !/^\s*(?:[-*_]\s*){3,}$/.test(line)
      && !/^\s*```/.test(line) && !/^\s*\[[^\]]+\]:\s/.test(line))
    .map(line => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d{1,9}[.)]\s+)?/, ""))
    .join(" ")
    .replace(/!?\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, "$1")
    .replace(/\[([^\]]{0,300})\]\[[^\]]{0,300}\]/g, "$1")
    .replace(/~~|`/g, "")
    .replace(/(^|\s)(\*\*?|__)(\S(?:.{0,300}?\S)?)\2(?=\s|$|[,;:!?)]|\.(?:\s|$))/g, "$1$3")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Why a check run failed, cancelled, timed out or failed to start, from its output title and summary as plain
 * text (title, then summary on its own line); undefined for any other run or one without output. */
function checkRunReason(
  conclusion: string | null | undefined,
  output: { title?: string | null | undefined; summary?: string | null | undefined } | null | undefined,
): string | undefined {
  if (!EXPLAINED_CONCLUSIONS.has(conclusion ?? "")) return undefined;
  const title = plainText(output?.title), summary = plainText(output?.summary);
  return bounded([title, summary === title ? "" : summary].filter(Boolean).join("\n"));
}

function bounded(reason: string): string | undefined {
  if (!reason) return undefined;
  if (reason.length <= CHECK_REASON_MAX_LENGTH) return reason;
  const cut = reason.slice(0, CHECK_REASON_MAX_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, ""), space = cut.lastIndexOf(" ");
  return `${(space > CHECK_REASON_MAX_LENGTH - 60 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** How many annotations one read asks GitHub for: its first page. */
const CHECK_ANNOTATIONS_PAGE = 50;
const ANNOTATION_LEVELS = ["failure", "warning", "notice"];

/** Why a check run failed, from its annotations (where GitHub Actions puts a job's failure): failures first, then
 * warnings and notices, each message once as plain text on its own line; undefined when none has text. */
function checkRunAnnotationsReason(
  annotations: ReadonlyArray<{
    annotation_level?: string | null | undefined; title?: string | null | undefined; message?: string | null | undefined;
  }>,
): string | undefined {
  const rank = (level: string | null | undefined) => {
    const index = ANNOTATION_LEVELS.indexOf(level ?? "");
    return index < 0 ? ANNOTATION_LEVELS.length : index;
  };
  const lines = new Set<string>();
  for (const annotation of [...annotations].sort((a, b) => rank(a.annotation_level) - rank(b.annotation_level))) {
    const line = plainText(annotation.message) || plainText(annotation.title);
    if (line) lines.add(line);
  }
  return bounded([...lines].join("\n"));
}

/** The head commit's GitHub deployments, newest first, in the pull request's own query. */
const DEPLOYMENTS_SELECTION = `deployments(first:20,orderBy:{field:CREATED_AT,direction:DESC}){nodes{
  environment state description latestStatus{state environmentUrl description}}}`;
const DEPLOYMENTS_SHOWN = 10;
const DEPLOYMENT_TEXT_MAX = 512;
/** Commit status contexts shown as deployments rather than checks. */
const DEPLOYMENT_CONTEXT = /deploy|pages|vercel|netlify|cloudflare|preview/i;

type DeploymentCard = { environment: string; state: string; description: string | null; url: string | null };
type GithubDeploymentNode = {
  environment?: unknown; state?: unknown; description?: unknown;
  latestStatus?: { state?: unknown; environmentUrl?: unknown; description?: unknown } | null | undefined;
} | null;

const deploymentText = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, DEPLOYMENT_TEXT_MAX) : null;
/** Only a web address opens from a card. */
const deploymentUrl = (value: unknown) =>
  typeof value === "string" && value.length <= 2048 && /^https?:\/\/[^\s]+$/i.test(value) ? value : null;

/** GitHub deployments (GraphQL, newest first) as deployment cards: the newest per environment, with its latest status's
 * state and address. A deployment's own state stands in until it has a status. */
function githubDeploymentCards(nodes: readonly GithubDeploymentNode[]): DeploymentCard[] {
  const cards = new Map<string, DeploymentCard>();
  for (const node of nodes) {
    const environment = deploymentText(node?.environment);
    if (!environment || cards.has(environment)) continue;
    const status = node?.latestStatus ?? null;
    const raw = (typeof status?.state === "string" ? status.state : typeof node?.state === "string" ? node.state : "pending")
      .toLowerCase().slice(0, 32);
    const state = raw === "active" ? "success" : raw === "abandoned" || raw === "destroyed" ? "inactive" : raw;
    cards.set(environment, { environment, state, description: deploymentText(status?.description) ?? deploymentText(node?.description),
      url: deploymentUrl(status?.environmentUrl) });
    if (cards.size === DEPLOYMENTS_SHOWN) break;
  }
  return [...cards.values()];
}

/** Deployment cards from commit statuses, then the GitHub deployments that repeat none of them by name or address. */
function mergeDeploymentCards(fromStatuses: DeploymentCard[], githubNodes: readonly GithubDeploymentNode[]): DeploymentCard[] {
  const address = (url: string | null) => url?.toLowerCase().replace(/\/+$/, "") ?? null;
  const names = new Set(fromStatuses.map(card => card.environment.toLowerCase()));
  const urls = new Set(fromStatuses.map(card => address(card.url)).filter(Boolean));
  return [...fromStatuses, ...githubDeploymentCards(githubNodes)
    .filter(card => !names.has(card.environment.toLowerCase()) && !(card.url && urls.has(address(card.url))))];
}

function projection(p: Pull) {
  return {
    number: p.number,
    url: p.html_url,
    state: p.merged_at
      ? ("merged" as const)
      : p.state === "closed"
        ? ("closed" as const)
        : p.draft
          ? ("draft" as const)
          : ("ready" as const),
    title: p.title,
    body: p.body ?? "",
    authorLogin: p.user?.login ?? "",
    baseBranch: p.base.ref,
    ...(p.base.repo?.private !== undefined ? { baseRepositoryPrivate: p.base.repo.private } : {}),
    headBranch: p.head.ref,
    headSha: p.head.sha,
    baseSha: p.base.sha,
    headRepository: p.head.repo
      ? `${p.head.repo.owner.login}/${p.head.repo.name}`
      : null,
    mergeableState: p.mergeable_state ?? "unknown",
    isMergeable: p.mergeable ?? null,
    createdAt: Date.parse(p.created_at),
    updatedAt: Date.parse(p.updated_at),
    mergedAt: p.merged_at ? Date.parse(p.merged_at) : null,
    mergeCommitSha: p.merge_commit_sha ?? null,
    ...(p.additions !== undefined ? { additions: p.additions } : {}),
    ...(p.deletions !== undefined ? { deletions: p.deletions } : {}),
    ...(p.changed_files !== undefined ? { changedFiles: p.changed_files } : {}),
    authorAvatarUrl: p.user?.avatar_url ?? null,
    ...(p.requested_reviewers
      ? { requestedReviewers: p.requested_reviewers.map((r) => ({ login: r.login, avatarUrl: r.avatar_url ?? null })) }
      : {}),
    ...(p.assignees
      ? { assignees: p.assignees.map((a) => ({ login: a.login, avatarUrl: a.avatar_url ?? null })) }
      : {}),
    ...(p.labels
      ? {
          labels: p.labels.map((l) => ({
            name: l.name,
            color: l.color && /^[0-9a-f]{6}$/i.test(l.color) ? l.color : null,
          })),
        }
      : {}),
  };
}
export type CloudGithubPullRequest = ReturnType<typeof projection>;

// Keep in sync with apps/desktop/src/engine/git/pr-merge-state.ts.
const autoMergeRequestSchema = z.object({ mergeMethod: z.string().max(32).nullable().optional(), enabledAt: z.string().max(64).nullable().optional() });
const mergeStateSchema = z.object({
  data: z.object({
    node: z
      .object({
        id: z.string().max(256),
        reviewDecision: z.string().max(64).nullable().optional(),
        mergeQueueEntry: z.object({ position: z.number().int().nullable().optional() }).nullable().optional(),
        autoMergeRequest: autoMergeRequestSchema.nullable().optional(),
        viewerCanEnableAutoMerge: z.boolean().optional(),
        viewerCanDisableAutoMerge: z.boolean().optional(),
      })
      .nullable(),
  }),
});
/** What deleting a merged PR's head branch did; mirrors PrBranchDeletion in the desktop engine's types. */
type BranchDeletion = { status: "deleted" | "skipped" | "failed"; branch: string; reason?: string };
type AutoMerge = { method: "squash" | "merge" | "rebase" | null; enabledAt: number | null };
type MergeState = {
  reviewDecision?: "approved" | "changes_requested" | "review_required" | null;
  mergeQueue?: { position: number | null } | null;
  autoMerge?: AutoMerge | null;
  canEnableAutoMerge?: boolean;
  canDisableAutoMerge?: boolean;
};
function projectAutoMerge(request: z.infer<typeof autoMergeRequestSchema> | null | undefined): AutoMerge | null {
  if (!request) return null;
  const method = request.mergeMethod?.toLowerCase();
  const enabledAt = request.enabledAt ? Date.parse(request.enabledAt) : NaN;
  return {
    method: method === "squash" || method === "merge" || method === "rebase" ? method : null,
    enabledAt: Number.isFinite(enabledAt) ? enabledAt : null,
  };
}
function projectMergeState(node: NonNullable<z.infer<typeof mergeStateSchema>["data"]["node"]>): MergeState {
  const decision = node.reviewDecision?.toLowerCase() ?? null;
  const position = node.mergeQueueEntry?.position;
  return {
    reviewDecision:
      decision === "approved" || decision === "changes_requested" || decision === "review_required" ? decision : null,
    mergeQueue: node.mergeQueueEntry
      ? { position: position != null && Number.isSafeInteger(position) && position > 0 ? position : null }
      : null,
    ...(node.autoMergeRequest !== undefined ? { autoMerge: projectAutoMerge(node.autoMergeRequest) } : {}),
    ...(node.viewerCanEnableAutoMerge !== undefined ? { canEnableAutoMerge: node.viewerCanEnableAutoMerge } : {}),
    ...(node.viewerCanDisableAutoMerge !== undefined ? { canDisableAutoMerge: node.viewerCanDisableAutoMerge } : {}),
  };
}

/** GitHub's refusal to arm auto-merge, in plain words. Keep in sync with autoMergeRefusal in
 *  apps/desktop/src/engine/git/github.ts. */
function autoMergeRefusal(message: string | undefined): string {
  const lower = (message ?? "").toLowerCase();
  if (/auto.?merge.*(not allowed|disabled|not enabled)|allow auto.?merge/.test(lower))
    return "Auto-merge is turned off for this repository.";
  if (/clean status|is in (a )?clean/.test(lower)) return "This pull request can be merged now.";
  if (/permission|not authorized|forbidden|resource not accessible/.test(lower))
    return "Your GitHub connection can't turn on auto-merge here.";
  if (/head (sha|oid|ref).*(changed|expected|not match)|expected head/.test(lower))
    return "The pull request changed. Refresh and try again.";
  return "GitHub couldn't turn on auto-merge for this pull request.";
}

type PrCheck = {
  name: string;
  checkRunId?: number;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
  startedAt: number | null;
  completedAt: number | null;
  rerunnable?: boolean;
  required?: boolean;
  reason?: string;
};
// Bounds on reading a commit's checks as GitHub Actions jobs. Keep in sync with apps/desktop/src/engine/git/github.ts.
const MAX_JOB_RUNS = 30;
const MAX_JOB_PAGES = 3;
const JOB_READ_CONCURRENCY = 6;

const MAX_RULE_PAGES = 5;
// Missing lists are allowed. A malformed list must not discard the other list.
const classicCheckList = z.array(z.unknown()).max(200).nullable().catch(null).optional();
const checkContext = z.object({ context: z.string().min(1).max(512) });

/** Keep each confirmed name even if another definition in the same list is incomplete. */
function collectRequirements(names: Set<string>, entries: unknown[]): boolean {
  let complete = true;
  for (const entry of entries) {
    const check = checkContext.safeParse(entry);
    if (check.success) names.add(check.data.context);
    else complete = false;
  }
  return complete;
}

/** Stateless GitHub operations. The caller owns the connection generation,
 * workspace authorization and confirmed branch; this service never wakes a VM. */
export class CloudGithubApi {
  readonly http: CloudGithubHttp;
  constructor(private readonly options: CloudGithubHttpOptions, private readonly resolvedRepository?: CloudGithubRepositoryIdentity) {
    this.http = new CloudGithubHttp(options);
  }

  withFence(assertCurrent: () => Promise<void>) {
    return new CloudGithubApi({
      ...this.options,
      assertCurrent: async () => {
        await this.options.assertCurrent();
        await assertCurrent();
      },
    });
  }

  withRepository(repository: CloudGithubRepositoryIdentity) {
    return new CloudGithubApi(this.options, repository);
  }

  repository(target: CloudGithubRepositoryTarget) {
    if (this.resolvedRepository && target.repositoryId === this.resolvedRepository.repositoryId)
      return Promise.resolve(this.resolvedRepository);
    return resolveCloudGithubRepository(this.http, target);
  }

  private writeAccess(repo: CloudGithubRepositoryIdentity): void {
    if (!repo.canPush)
      throw new HttpError(
        403,
        "github_cloud_write_denied",
        "Your selected GitHub connection needs write access to this repository.",
      );
  }

  private validatePull(
    target: CloudGithubPrTarget,
    repo: CloudGithubRepositoryIdentity,
    p: Pull,
    number?: number,
  ): Pull {
    if (
      String(p.base.repo?.id) !== repo.repositoryId ||
      String(p.head.repo?.id) !== repo.repositoryId ||
      p.head.ref !== target.branch ||
      (number !== undefined && p.number !== number) ||
      p.html_url.toLowerCase() !==
        `https://github.com/${repo.repository}/pull/${p.number}`.toLowerCase()
    )
      throw identityChanged();
    return p;
  }

  async readPull(
    target: CloudGithubPrTarget,
    number: number,
    resolved?: CloudGithubRepositoryIdentity,
  ): Promise<{ repo: CloudGithubRepositoryIdentity; pull: Pull }> {
    if (!githubId.safeParse(number).success)
      throw new HttpError(422, "invalid_input", "Invalid pull request number.");
    const repo = resolved ?? (await this.repository(target));
    const pull = this.validatePull(
      target,
      repo,
      await this.http.json(`${repoPath(repo)}/pulls/${number}`, pullSchema),
      number,
    );
    return { repo, pull };
  }

  async get(target: CloudGithubPrTarget, number: number) {
    const { repo, pull } = await this.readPull(target, number);
    const mergeState = pull.state === "open" && !pull.merged_at && !pull.draft ? await this.mergeState(pull.node_id) : {};
    return {
      ...projection(pull),
      canMerge: repo.canPush,
      baseRepositoryPrivate: repo.private,
      ...(repo.allowedMergeMethods === undefined ? {} : { allowedMergeMethods: repo.allowedMergeMethods }),
      ...mergeState,
    };
  }

  /** The review decision and merge queue entry, which REST does not report. A field GitHub refuses (a token without
   *  merge queue access) reads as null; a failed read leaves both unknown rather than failing the PR read. */
  private async mergeState(nodeId: string): Promise<MergeState> {
    const query = `query ($id: ID!) { node(id: $id) { ... on PullRequest { id reviewDecision mergeQueueEntry { position }
      autoMergeRequest { mergeMethod enabledAt } viewerCanEnableAutoMerge viewerCanDisableAutoMerge } } }`;
    try {
      const result = await this.http.json("/graphql", mergeStateSchema, {
        method: "POST",
        body: { query, variables: { id: nodeId } },
      });
      return result.data.node?.id === nodeId ? projectMergeState(result.data.node) : {};
    } catch {
      return {};
    }
  }

  async list(
    target: CloudGithubPrTarget,
    state: "open" | "closed" | "all" = "all",
  ) {
    const repo = await this.repository(target);
    const head = `${repo.repository.split("/")[0]}:${target.branch}`;
    const rows = await this.http.pages(
      `${repoPath(repo)}/pulls?head=${encodeURIComponent(head)}&state=${state}&sort=updated&direction=desc`,
      pullSchema,
    );
    return rows
      .filter(
        (p) =>
          p.head.ref === target.branch &&
          String(p.head.repo?.id) === repo.repositoryId &&
          String(p.base.repo?.id) === repo.repositoryId,
      )
      .map((p) => projection(this.validatePull(target, repo, p)));
  }

  async find(
    target: CloudGithubPrTarget,
    state: "open" | "all" = "all",
    resolved?: CloudGithubRepositoryIdentity,
    exactBase = false,
  ) {
    const repo = resolved ?? (await this.repository(target));
    const head = `${repo.repository.split("/")[0]}:${target.branch}`;
    const rows = await this.http.pages(
      `${repoPath(repo)}/pulls?head=${encodeURIComponent(head)}&state=${state}&sort=updated&direction=desc`,
      pullSchema,
    );
    const matching = rows.filter(
      (p) =>
        p.head.ref === target.branch &&
        String(p.head.repo?.id) === repo.repositoryId &&
        String(p.base.repo?.id) === repo.repositoryId &&
        (!exactBase || p.base.ref === target.baseBranch),
    );
    const selected =
      matching.find(
        (p) => p.state === "open" && p.base.ref === target.baseBranch,
      ) ??
      matching.find((p) => p.state === "open") ??
      matching[0];
    return selected
      ? projection(this.validatePull(target, repo, selected))
      : null;
  }

  async create(
    target: CloudGithubPrTarget,
    input: { title: string; body: string; draft?: boolean | undefined },
    expectedHead?: string,
  ) {
    const repo = await this.repository(target);
    this.writeAccess(repo);
    if (
      !target.branch ||
      target.branch === "HEAD" ||
      target.branch === target.baseBranch
    )
      throw new HttpError(
        409,
        "github_branch_required",
        "Create a branch with changes before opening a pull request.",
      );
    const existing = await this.find(target, "open", repo, true);
    if (existing) return existing;
    if (expectedHead) {
      const remote = await this.http.json(
        `${repoPath(repo)}/commits/${encodeURIComponent(target.branch)}`,
        z.object({ sha: githubSha }),
      );
      if (remote.sha !== expectedHead)
        throw new HttpError(
          409,
          "github_branch_unpublished",
          "Push this workspace's current commit before creating the pull request.",
        );
    }
    try {
      const p = await this.http.json(`${repoPath(repo)}/pulls`, pullSchema, {
        method: "POST",
        body: {
          title: input.title,
          body: input.body,
          draft: input.draft ?? false,
          head: target.branch,
          base: target.baseBranch,
        },
      });
      if (p.base.ref !== target.baseBranch) throw identityChanged();
      return projection(this.validatePull(target, repo, p));
    } catch (error) {
      // A lost response or GitHub's duplicate-PR validation may follow success.
      // Reconcile the exact branch once; never replay the write automatically.
      if (
        error instanceof HttpError &&
        ["github_unavailable", "github_invalid_operation"].includes(error.code)
      ) {
        const created = await this.find(target, "open", repo, true).catch(
          () => null,
        );
        if (created) return created;
      }
      throw error;
    }
  }

  async update(
    target: CloudGithubPrTarget,
    number: number,
    input: {
      title?: string | undefined;
      body?: string | undefined;
      state?: "open" | "closed" | undefined;
      headSha?: string | undefined;
    },
  ) {
    const { repo, pull } = await this.readPull(target, number);
    this.writeAccess(repo);
    if (input.headSha && input.headSha !== pull.head.sha) throw prChanged();
    const { headSha: _headSha, ...body } = input;
    return projection(
      this.validatePull(
        target,
        repo,
        await this.http.json(`${repoPath(repo)}/pulls/${number}`, pullSchema, {
          method: "PATCH",
          body,
        }),
        number,
      ),
    );
  }

  async ready(target: CloudGithubPrTarget, number: number, headSha?: string) {
    const { repo, pull } = await this.readPull(target, number);
    this.writeAccess(repo);
    if ((headSha && headSha !== pull.head.sha) || pull.state !== "open")
      throw prChanged();
    if (!pull.draft) return projection(pull);
    const result = await this.http.request("/graphql", {
      method: "POST",
      mutation: true,
      body: {
        query:
          "mutation($id: ID!) { markPullRequestReadyForReview(input:{pullRequestId:$id}) { pullRequest { id isDraft } } }",
        variables: { id: pull.node_id },
      },
    });
    const parsed = z
      .object({
        data: z.object({
          markPullRequestReadyForReview: z.object({
            pullRequest: z.object({
              id: z.literal(pull.node_id),
              isDraft: z.literal(false),
            }),
          }),
        }),
      })
      .safeParse(result);
    if (!parsed.success)
      throw new HttpError(
        403,
        "github_cloud_write_denied",
        "GitHub did not permit marking this pull request ready.",
      );
    // The mutation is confirmed; an optional refresh must not report it failed.
    return projection({ ...pull, draft: false });
  }

  async merge(
    target: CloudGithubPrTarget,
    number: number,
    input: {
      method: "squash" | "merge" | "rebase";
      headSha?: string | undefined;
      commitTitle?: string | undefined;
      commitMessage?: string | undefined;
      deleteBranch?: boolean | undefined;
    },
  ) {
    const { repo, pull } = await this.readPull(target, number);
    this.writeAccess(repo);
    if (input.headSha && input.headSha !== pull.head.sha) throw prChanged();
    if (pull.state !== "open" || pull.draft || pull.mergeable === false)
      throw new HttpError(
        409,
        "github_merge_blocked",
        "This pull request is not ready to merge. Check its reviews, checks and conflicts.",
      );
    const result = await this.http.json(
      `${repoPath(repo)}/pulls/${number}/merge`,
      z.object({ merged: z.boolean(), sha: githubSha }),
      {
        method: "PUT",
        body: {
          merge_method: input.method,
          sha: pull.head.sha,
          ...(input.commitTitle === undefined
            ? {}
            : { commit_title: input.commitTitle }),
          ...(input.commitMessage === undefined
            ? {}
            : { commit_message: input.commitMessage }),
        },
      },
    );
    if (!result.merged)
      throw new HttpError(
        409,
        "github_merge_blocked",
        "GitHub did not merge this pull request. Check its required checks and reviews.",
      );
    if (!input.deleteBranch) return { sha: result.sha };
    // The merge is done: a refused deletion is reported beside it, never as its failure.
    const branchDeletion = await this.deleteMergedBranch(repo, pull).catch(
      (error: unknown): BranchDeletion => ({
        status: "failed",
        branch: pull.head.ref,
        reason: error instanceof HttpError ? error.message : "GitHub didn't delete the branch.",
      }),
    );
    return { sha: result.sha, branchDeletion };
  }

  /** Deletes a merged PR's head branch, as GitHub's Delete branch button does. Leaves it when the repository deletes
   *  head branches itself, it is the default or a protected branch, has moved since the merge, or is still the head or
   *  base of another open PR. Fork heads never reach here: `validatePull` admits only same-repository PRs. */
  private async deleteMergedBranch(repo: CloudGithubRepositoryIdentity, pull: Pull): Promise<BranchDeletion> {
    const branch = pull.head.ref;
    const skipped = (reason: string): BranchDeletion => ({ status: "skipped", branch, reason });
    if (repo.deleteBranchOnMerge === true) return skipped("repository");
    if (branch === repo.defaultBranch) return skipped("default");
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    let head: { protected: boolean; commit: { sha: string } };
    try {
      head = await this.http.json(`${repoPath(repo)}/branches/${ref}`,
        z.object({ protected: z.boolean(), commit: z.object({ sha: githubSha }) }));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return skipped("gone");
      throw error;
    }
    if (head.protected) return skipped("protected");
    if (head.commit.sha !== pull.head.sha) return skipped("moved");
    const owner = repo.repository.split("/")[0];
    for (const filter of [`head=${encodeURIComponent(`${owner}:${branch}`)}`, `base=${encodeURIComponent(branch)}`]) {
      const open = await this.http.json(`${repoPath(repo)}/pulls?state=open&per_page=1&${filter}`, z.array(z.unknown()).max(100));
      if (open.length > 0) return skipped("open-pull-requests");
    }
    try {
      await this.http.request(`${repoPath(repo)}/git/refs/heads/${ref}`, { method: "DELETE" });
    } catch (error) {
      // GitHub deleted it first (the repository's own setting, or another client).
      if (!(error instanceof HttpError) || (error.status !== 422 && error.status !== 404)) throw error;
    }
    return { status: "deleted", branch };
  }

  /** Turns GitHub auto-merge on (with a method) or off for exactly the reviewed head. GitHub's refusal (auto-merge off
   *  for the repository, no permission, a PR that can merge now) is reported in plain words. */
  async autoMerge(
    target: CloudGithubPrTarget,
    number: number,
    input: { enable: boolean; method?: "squash" | "merge" | "rebase" | undefined; headSha?: string | undefined },
  ) {
    const { repo, pull } = await this.readPull(target, number);
    this.writeAccess(repo);
    if ((input.headSha && input.headSha !== pull.head.sha) || pull.state !== "open") throw prChanged();
    if (input.enable && !input.method) throw new HttpError(422, "invalid_input", "Choose a merge method for auto-merge.");
    const field = input.enable ? "enablePullRequestAutoMerge" : "disablePullRequestAutoMerge";
    const query = input.enable
      ? `mutation($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID) { ${field}(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $head }) { pullRequest { id autoMergeRequest { mergeMethod enabledAt } } } }`
      : `mutation($id: ID!) { ${field}(input: { pullRequestId: $id }) { pullRequest { id autoMergeRequest { mergeMethod enabledAt } } } }`;
    const result = await this.http.request("/graphql", {
      method: "POST",
      mutation: true,
      body: {
        query,
        variables: { id: pull.node_id, ...(input.enable ? { method: input.method!.toUpperCase(), head: pull.head.sha } : {}) },
      },
    });
    const parsed = z.object({
      data: z.record(z.string(), z.object({
        pullRequest: z.object({ id: z.literal(pull.node_id), autoMergeRequest: autoMergeRequestSchema.nullable() }),
      }).nullable()),
    }).safeParse(result);
    const confirmed = parsed.success ? parsed.data.data[field] : null;
    if (!confirmed) {
      const errors = (result as { errors?: Array<{ message?: unknown }> } | null)?.errors;
      const message = typeof errors?.[0]?.message === "string" ? errors[0].message : undefined;
      throw new HttpError(409, "github_auto_merge_refused",
        input.enable ? autoMergeRefusal(message) : "GitHub couldn't turn off auto-merge for this pull request.");
    }
    return { autoMerge: projectAutoMerge(confirmed.pullRequest.autoMergeRequest) };
  }

  private async sameRevision(
    target: CloudGithubPrTarget,
    repo: CloudGithubRepositoryIdentity,
    original: Pull,
  ) {
    const current = (await this.readPull(target, original.number, repo)).pull;
    if (
      current.head.sha !== original.head.sha ||
      current.base.sha !== original.base.sha
    )
      throw prChanged();
  }

  async diff(target: CloudGithubPrTarget, number: number) {
    const { repo, pull } = await this.readPull(target, number);
    const patch = (await this.http.request(
      `${repoPath(repo)}/pulls/${number}`,
      { text: true },
    ).catch(async (error: unknown) => {
      if (!(error instanceof HttpError) || error.code !== GITHUB_DIFF_UNAVAILABLE) throw error;
      // The diff is read by PR number: a head or base that moved meanwhile may be the revision GitHub refused, so the
      // refusal names a revision only while both are unchanged; otherwise it is GitHub's ordinary temporary error.
      const current = (await this.readPull(target, number, repo)).pull;
      if (current.head.sha !== pull.head.sha || current.base.sha !== pull.base.sha)
        throw new GithubTemporaryError("github_unavailable");
      throw new HttpError(422, error.code, error.message, { ...error.details, headSha: pull.head.sha, baseSha: pull.base.sha });
    })) as string;
    await this.sameRevision(target, repo, pull);
    return { headSha: pull.head.sha, baseSha: pull.base.sha, patch };
  }

  async lineComment(
    target: CloudGithubPrTarget,
    number: number,
    input: {
      body: string;
      path: string;
      side: "LEFT" | "RIGHT";
      line: number;
      startLine?: number | undefined;
      commitSha: string;
      baseSha: string;
    },
  ) {
    const { repo, pull } = await this.readPull(target, number);
    if (
      pull.head.sha !== input.commitSha ||
      pull.base.sha !== input.baseSha ||
      pull.state !== "open"
    )
      throw prChanged();
    return this.http
      .json(
        `${repoPath(repo)}/pulls/${number}/comments`,
        z.object({ id: githubId, html_url: z.string().url() }),
        {
          method: "POST",
          body: {
            body: input.body,
            path: input.path,
            side: input.side,
            line: input.line,
            commit_id: input.commitSha,
            ...(input.startLine !== undefined && input.startLine !== input.line
              ? { start_line: input.startLine, start_side: input.side }
              : {}),
          },
        },
      )
      .then((row) => ({ id: row.id, url: row.html_url }));
  }

  /** Submits an approving review of exactly the head the person reviewed. */
  async approve(
    target: CloudGithubPrTarget,
    number: number,
    input: { headSha: string; baseSha: string },
  ) {
    const { repo, pull } = await this.readPull(target, number);
    if (
      pull.head.sha !== input.headSha ||
      pull.base.sha !== input.baseSha ||
      pull.state !== "open" ||
      pull.draft
    )
      throw prChanged();
    const row = await this.http.json(
      `${repoPath(repo)}/pulls/${number}/reviews`,
      z.object({ id: githubId, html_url: z.string().url() }),
      { method: "POST", body: { event: "APPROVE", commit_id: input.headSha } },
    );
    return { id: row.id, url: row.html_url };
  }

  async comment(target: CloudGithubPrTarget, number: number, body: string) {
    const { repo } = await this.readPull(target, number);
    const row = await this.http.json(
      `${repoPath(repo)}/issues/${number}/comments`,
      z.object({ id: githubId, html_url: z.string().url() }),
      { method: "POST", body: { body } },
    );
    return { id: row.id, url: row.html_url };
  }

  /** Each of the newest commits' combined check state, by SHA. Cosmetic: a
   *  failed read returns no states rather than failing the commit list. */
  private async commitChecks(nodeId: string): Promise<Map<string, "passed" | "failed" | "pending">> {
    const schema = z.object({
      data: z.object({
        node: z
          .object({
            id: z.string().max(256),
            commits: z.object({
              nodes: z
                .array(
                  z.object({
                    commit: z.object({
                      oid: githubSha,
                      statusCheckRollup: z.object({ state: z.string().max(32) }).nullable(),
                    }),
                  }),
                )
                .max(100),
            }),
          })
          .nullable(),
      }),
    });
    const query = `query ($id: ID!) { node(id: $id) { ... on PullRequest { id
      commits(last: 100) { nodes { commit { oid statusCheckRollup { state } } } } } } }`;
    const states = new Map<string, "passed" | "failed" | "pending">();
    try {
      const result = await this.http.json("/graphql", schema, {
        method: "POST",
        body: { query, variables: { id: nodeId } },
      });
      if (result.data.node?.id !== nodeId) return states;
      for (const { commit } of result.data.node.commits.nodes) {
        const state = commit.statusCheckRollup?.state;
        const checks = state === "SUCCESS" ? "passed"
          : state === "FAILURE" || state === "ERROR" ? "failed"
          : state === "PENDING" || state === "EXPECTED" ? "pending" : null;
        if (checks) states.set(commit.oid, checks);
      }
    } catch {
      // Commit rows stay useful without their check glyphs.
    }
    return states;
  }

  async commits(target: CloudGithubPrTarget, number: number) {
    const { repo, pull } = await this.readPull(target, number);
    const checks = this.commitChecks(pull.node_id);
    const rows = await this.http.pages(
      `${repoPath(repo)}/pulls/${number}/commits`,
      z.object({
        sha: githubSha,
        author: z
          .object({ login: githubActorLogin, avatar_url: z.string().nullable() })
          .nullable(),
        commit: z.object({
          message: z.string().max(100_000),
          author: z
            .object({ name: z.string().max(512), date: githubDate })
            .nullable(),
          committer: z.object({ date: githubDate }).nullable(),
        }),
      }),
    );
    await this.sameRevision(target, repo, pull);
    const states = await checks;
    return rows.map((row) => ({
      sha: row.sha,
      abbreviatedSha: row.sha.slice(0, 7),
      message: row.commit.message,
      authorName:
        row.commit.author?.name ?? row.author?.login ?? "Deleted account",
      authorLogin: row.author?.login ?? null,
      authorAvatarUrl: row.author?.avatar_url ?? null,
      date: Date.parse(
        row.commit.author?.date ??
          row.commit.committer?.date ??
          pull.created_at,
      ),
      coAuthors: [],
      additions: null,
      deletions: null,
      changedFiles: null,
      checks: states.get(row.sha) ?? null,
    }));
  }

  async reviews(target: CloudGithubPrTarget, number: number) {
    const { repo, pull } = await this.readPull(target, number),
      path = repoPath(repo);
    const common = {
      id: githubId,
      user: z
        .object({ login: githubActorLogin, avatar_url: z.string().nullable() })
        .nullable(),
      body: z.string().max(100_000).nullable(),
      html_url: z.string().url(),
    };
    const [reviews, comments] = await Promise.all([
      this.http.pages(
        `${path}/pulls/${number}/reviews`,
        z.object({
          ...common,
          state: z.string().max(64),
          submitted_at: githubDate.nullable().optional(),
        }),
      ),
      this.http.pages(
        `${path}/issues/${number}/comments`,
        z.object({ ...common, created_at: githubDate, updated_at: githubDate.optional() }),
      ),
    ]);
    await this.sameRevision(target, repo, pull);
    return [
      ...reviews
        .filter((row) => row.submitted_at && row.state !== "PENDING")
        .map((row) => ({
          kind: "review" as const,
          id: row.id,
          author: row.user?.login ?? "Deleted account",
          authorAvatarUrl: row.user?.avatar_url ?? null,
          state: row.state.toLowerCase(),
          body: row.body ?? "",
          url: row.html_url,
          createdAt: Date.parse(row.submitted_at!),
          // REST reports no edit time for a review.
          editedAt: null,
        })),
      ...comments.map((row) => ({
        kind: "comment" as const,
        id: row.id,
        author: row.user?.login ?? "Deleted account",
        authorAvatarUrl: row.user?.avatar_url ?? null,
        state: "commented",
        body: row.body ?? "",
        url: row.html_url,
        createdAt: Date.parse(row.created_at),
        // `updated_at` moves only when the comment is edited.
        editedAt:
          row.updated_at && Date.parse(row.updated_at) > Date.parse(row.created_at)
            ? Date.parse(row.updated_at)
            : null,
      })),
    ].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  }

  /** Retain positive evidence even if a later page or a neighboring rule is unreadable. */
  private async requiredRules(path: string) {
    const rule = z.object({
      type: z.string().min(1).max(100),
      parameters: z.object({ required_status_checks: z.array(z.unknown()).max(200).optional() }).nullable().optional(),
    });
    const names = new Set<string>();
    let complete = true;
    for (let page = 1; page <= MAX_RULE_PAGES; page++) {
      const rows = await this.http.json(`${path}?per_page=100&page=${page}`, z.array(z.unknown()).max(100)).catch(() => null);
      if (!rows) return page === 1 ? null : { names, complete: false };
      for (const row of rows) {
        const parsed = rule.safeParse(row);
        if (!parsed.success) { complete = false; continue; }
        if (parsed.data.type !== "required_status_checks") continue;
        const checks = parsed.data.parameters?.required_status_checks;
        if (!checks?.length || !collectRequirements(names, checks)) complete = false;
      }
      if (rows.length < 100) return { names, complete };
    }
    return { names, complete: false };
  }

  /** Either source can confirm a requirement. GitHub also identifies unprotected branches explicitly. */
  private async requiredCheckNames(path: string, branch: string) {
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    const [classic, rules] = await Promise.all([
      this.http.json(
        `${path}/branches/${ref}`,
        z.object({
          protected: z.boolean().optional(),
          protection: z.object({
            required_status_checks: z.object({
              contexts: classicCheckList,
              checks: classicCheckList,
            }).nullish(),
          }).nullish(),
        }),
      ).catch(() => null),
      this.requiredRules(`${path}/rules/branches/${ref}`),
    ]);
    if (!classic && !rules) return null;
    const required = classic?.protection?.required_status_checks;
    const names = new Set<string>();
    const unprotected = classic?.protected === false;
    const valid = collectRequirements(names, [
      ...(required?.contexts ?? []).map(context => ({ context })),
      ...(required?.checks ?? []),
    ]);
    const classicComplete = valid && required?.contexts !== null && required?.checks !== null &&
      (unprotected || required === null || required?.contexts !== undefined || required?.checks !== undefined);
    for (const name of rules?.names ?? []) names.add(name);
    // An explicit unprotected branch can cover a refused rules read. A partial
    // rule list is evidence of active rules and must still be treated as incomplete.
    return { names, complete: classicComplete && (rules?.complete ?? unprotected) };
  }

  /** Start the failed jobs of the head commit's failed Actions runs again. */
  async rerunFailed(target: CloudGithubPrTarget, number: number, headSha: string) {
    const { repo, pull } = await this.readPull(target, number);
    this.writeAccess(repo);
    if (pull.head.sha !== headSha) throw prChanged();
    const path = repoPath(repo);
    const runs = await this.http.json(
      `${path}/actions/runs?head_sha=${headSha}&per_page=100`,
      z.object({
        workflow_runs: z
          .array(
            z.object({
              id: githubId,
              head_sha: githubSha,
              status: z.string().max(64).nullable(),
              conclusion: z.string().max(64).nullable(),
            }),
          )
          .max(100),
      }),
    );
    const failed = runs.workflow_runs.filter(
      (run) =>
        run.head_sha === headSha &&
        run.status === "completed" &&
        ["failure", "timed_out", "cancelled", "startup_failure"].includes(run.conclusion ?? ""),
    );
    // One refused run (too old to re-run, or already restarted) must not hide
    // the ones that did restart; only a total refusal is an error.
    const results = await Promise.allSettled(
      failed.map((run) =>
        this.http.request(`${path}/actions/runs/${run.id}/rerun-failed-jobs`, {
          method: "POST",
          body: {},
        }),
      ),
    );
    const rerun = results.filter((result) => result.status === "fulfilled").length;
    const refused = results.find((result) => result.status === "rejected");
    if (rerun === 0 && refused) throw refused.reason;
    return { rerun };
  }

  /** A failed check run's first page of annotations as one plain-text reason, read only while the PR is the workspace
   * branch's own. */
  async checkAnnotations(target: CloudGithubPrTarget, number: number, checkRunId: number) {
    if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0)
      throw new HttpError(422, "invalid_input", "Invalid check run.");
    const { repo } = await this.readPull(target, number);
    const text = z.string().max(65_536).nullable().optional().catch(null);
    const rows = await this.http.json(
      `${repoPath(repo)}/check-runs/${checkRunId}/annotations?per_page=${CHECK_ANNOTATIONS_PAGE}`,
      z.array(z.object({ annotation_level: text, title: text, message: text })).max(100),
    );
    return { reason: checkRunAnnotationsReason(rows) ?? null };
  }

  /** A GitHub Actions job's log (its check run ID is the job's): its end, or null when too large to read. Read only
   * while the PR is the workspace branch's own. */
  async checkLog(target: CloudGithubPrTarget, number: number, checkRunId: number) {
    if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0)
      throw new HttpError(422, "invalid_input", "Invalid check run.");
    const { repo } = await this.readPull(target, number);
    return this.http.log(`${repoPath(repo)}/actions/jobs/${checkRunId}/logs`);
  }

  /** The head commit's GitHub deployments, read with the PR's GraphQL ID. Empty when they cannot be read (a token
   * without deployment access, say): they never fail the checks. */
  private async headDeployments(nodeId: string, sha: string): Promise<GithubDeploymentNode[]> {
    const text = z.unknown();
    const result = await this.http.json("/graphql", z.object({
      data: z.object({
        node: z.object({
          commits: z.object({
            nodes: z.array(z.object({
              commit: z.object({
                oid: z.string().max(64),
                deployments: z.object({
                  nodes: z.array(z.object({
                    environment: text, state: text, description: text,
                    latestStatus: z.object({ state: text, environmentUrl: text, description: text }).nullable().optional(),
                  }).nullable()).max(20),
                }).nullable().optional(),
              }),
            })).max(1),
          }),
        }).nullable(),
      }),
    }), {
      method: "POST",
      body: {
        query: `query($id:ID!){node(id:$id){... on PullRequest{commits(last:1){nodes{commit{oid ${DEPLOYMENTS_SELECTION}}}}}}}`,
        variables: { id: nodeId },
      },
    });
    const commit = result.data.node?.commits.nodes[0]?.commit;
    return commit?.oid === sha ? commit.deployments?.nodes ?? [] : [];
  }

  private async checkRuns(path: string, sha: string): Promise<PrCheck[]> {
    const check = z.object({
      id: z.number().int().positive().safe().optional().catch(undefined),
      name: z.string().max(512),
      status: z.string().max(64),
      conclusion: z.string().max(64).nullable(),
      details_url: z.string().nullable().optional(),
      html_url: z.string().nullable().optional(),
      started_at: githubDate.nullable().optional(),
      completed_at: githubDate.nullable().optional(),
      app: z.object({ slug: z.string().max(100) }).nullable().optional(),
      output: z
        .object({
          title: z.string().nullable().optional().catch(null),
          summary: z.string().nullable().optional().catch(null),
        })
        .nullable()
        .optional()
        .catch(null),
    });
    const runs: z.infer<typeof check>[] = [];
    for (let page = 1; page <= 10; page++) {
      const data = await this.http.json(
        `${path}/commits/${sha}/check-runs?per_page=100&page=${page}`,
        z.object({
          total_count: z.number().int().nonnegative(),
          check_runs: z.array(check).max(100),
        }),
      );
      runs.push(...data.check_runs);
      if (runs.length >= data.total_count) break;
      if (data.check_runs.length < 100 || page === 10)
        throw new HttpError(
          413,
          "github_results_truncated",
          "The check list is incomplete. Open it in GitHub.",
        );
    }
    return runs.map((row) => {
      const reason = checkRunReason(row.conclusion, row.output);
      return {
        name: row.name,
        ...(row.id !== undefined ? { checkRunId: row.id } : {}),
        status: row.status,
        conclusion: row.conclusion,
        detailsUrl: row.details_url ?? row.html_url ?? null,
        startedAt: row.started_at ? Date.parse(row.started_at) : null,
        completedAt: row.completed_at ? Date.parse(row.completed_at) : null,
        rerunnable: row.app?.slug === "github-actions",
        ...(reason ? { reason } : {}),
      };
    });
  }

  /** The commit's GitHub Actions jobs as checks, newest first. A job and its check run share their ID, name, status and
   * conclusion, and jobs need only the Actions permission. */
  private async workflowJobs(path: string, sha: string): Promise<PrCheck[]> {
    const { workflow_runs: runs } = await this.http.json(
      `${path}/actions/runs?head_sha=${sha}&per_page=${MAX_JOB_RUNS}`,
      z.object({
        workflow_runs: z.array(z.object({ id: githubId })).max(MAX_JOB_RUNS),
      }),
    );
    const job = z.object({
      id: githubId,
      name: z.string().max(512),
      status: z.string().max(64),
      conclusion: z.string().max(64).nullable(),
      html_url: z.string().nullable(),
      started_at: githubDate.nullable().optional(),
      completed_at: githubDate.nullable().optional(),
    });
    const jobs: z.infer<typeof job>[] = [];
    const queue = runs.map((run) => run.id);
    const read = async () => {
      try {
        for (let id = queue.shift(); id !== undefined; id = queue.shift())
          for (let page = 1; page <= MAX_JOB_PAGES; page++) {
            const data = await this.http.json(
              `${path}/actions/runs/${id}/jobs?filter=latest&per_page=100&page=${page}`,
              z.object({ jobs: z.array(job).max(100) }),
            );
            jobs.push(...data.jobs);
            if (data.jobs.length < 100) break;
          }
      } catch (error) {
        queue.length = 0;
        throw error;
      }
    };
    await Promise.all(Array.from({ length: JOB_READ_CONCURRENCY }, read));
    return jobs.sort((a, b) => b.id - a.id).map((row) => ({
      name: row.name,
      checkRunId: row.id,
      status: row.status,
      conclusion: row.conclusion,
      detailsUrl: row.html_url,
      startedAt: row.started_at ? Date.parse(row.started_at) : null,
      completedAt: row.completed_at ? Date.parse(row.completed_at) : null,
      rerunnable: true,
    }));
  }

  /** `partial`: the reader knows a partial list from a whole one. Released apps don't, and would take it as every check
   * having passed, so they keep the refusal. */
  async checks(target: CloudGithubPrTarget, number: number, options: { partial?: boolean } = {}) {
    const { repo, pull } = await this.readPull(target, number),
      path = repoPath(repo),
      sha = pull.head.sha;
    const requiredNames = this.requiredCheckNames(path, pull.base.ref).catch(() => null);
    const refused = { checks: false, actions: false, statuses: false };
    const allowRefusal = (read: keyof typeof refused) => (error: unknown): null => {
      if (!options.partial || !this.http.refusedToFineGrainedToken(error)) throw error;
      refused[read] = true;
      return null;
    };
    const checks: PrCheck[] = await this.checkRuns(path, sha).catch(allowRefusal("checks")) ??
      await this.workflowJobs(path, sha).catch(allowRefusal("actions")) ?? [];
    const githubDeployments = this.headDeployments(pull.node_id, sha).catch(() => []);
    const statuses = await this.http.pages(
      `${path}/commits/${sha}/statuses`,
      z.object({
        context: z.string().max(512),
        state: z.string().max(64),
        target_url: z.string().nullable(),
        description: z.string().nullable(),
      }),
    ).catch(allowRefusal("statuses")) ?? [];
    const statusDeployments: DeploymentCard[] = [],
      seen = new Set<string>();
    const required = await requiredNames;
    for (const row of statuses) {
      if (seen.has(row.context)) continue;
      seen.add(row.context);
      const isDeployment = DEPLOYMENT_CONTEXT.test(row.context);
      if (isDeployment)
        statusDeployments.push({
          environment: row.context,
          state: row.state,
          description: row.description,
          url: row.target_url,
        });
      if (!isDeployment || required?.names.has(row.context))
        checks.push({
          name: row.context,
          status: row.state === "pending" ? "in_progress" : "completed",
          conclusion: row.state === "pending" ? null : row.state,
          detailsUrl: row.target_url,
          startedAt: null,
          completedAt: null,
        });
    }
    let missing: string[] | undefined;
    if (required) {
      for (const row of checks) {
        if (required.names.has(row.name)) row.required = true;
        else if (required.complete) row.required = false;
      }
      const reported = new Set(checks.map((row) => row.name));
      missing = [...required.names].filter((name) => !reported.has(name));
    }
    // Without every check, "not on the list" no longer means "has not reported".
    const partial = refused.checks || refused.statuses
      ? { refused: (["actions", "statuses"] as const).filter((read) => refused[read]), unseen: missing ?? [] }
      : undefined;
    const deployments = mergeDeploymentCards(statusDeployments, await githubDeployments);
    await this.sameRevision(target, repo, pull);
    const passed = checks.filter((row) =>
      ["success", "neutral", "skipped"].includes(row.conclusion ?? ""),
    ).length;
    const failed = checks.filter((row) =>
      [
        "failure",
        "cancelled",
        "timed_out",
        "error",
        "action_required",
        "startup_failure",
        "stale",
      ].includes(row.conclusion ?? ""),
    ).length;
    return {
      checks,
      deployments,
      total: checks.length,
      passed,
      failed,
      pending: checks.length - passed - failed,
      ...(partial ? { partial } : missing ? { expected: missing.map((name) => ({ name })) } : {}),
    };
  }
}
