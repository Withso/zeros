// Up to twenty of one repository's pull requests, with their checks, in one GraphQL request. The engine's own reader
// asks this way; the window keeps its richer read of the one pull request on screen (getPr and getPrChecks).

import type { Octokit } from "@octokit/rest";
import { DEPLOYMENT_CONTEXT } from "../../../shared/pr-deployments";
import { GitError } from "./errors";
import type { PrCheck, PrChecksResult } from "./github";
import { prCheckCounts } from "./pr-check-counts";
import { projectPrMergeState } from "./pr-merge-state";
import type { PR, PrState } from "./types";

export const PULL_REQUESTS_PER_REQUEST = 20;
/** A hundred checks each: GitHub's own limit for one page. */
const MAX_CHECK_PAGES = 4;

export type ObservedPullRequest = Pick<PR, "number" | "url" | "title" | "state" | "headSha" | "baseBranch" | "mergeableState" |
  "isMergeable" | "mergedAt" | "reviewDecision" | "mergeQueue" | "autoMerge" | "canEnableAutoMerge" | "canDisableAutoMerge">;

export interface HeadChecks {
  checks: PrChecksResult;
  /** When each check that didn't pass ended, by name, as far as GitHub says. */
  failedAt: ReadonlyMap<string, number>;
  /** The checks the base branch requires; absent when this read can't tell. */
  requiredNames?: readonly string[];
}

export interface PullRequestReading extends Omit<HeadChecks, "checks"> {
  pr: ObservedPullRequest;
  checks: PrChecksResult | null;
}

interface Dependencies {
  withAuth<T>(read: (octokit: Octokit) => Promise<T>): Promise<T>;
  /** The head commit's checks for a token GitHub refuses the list of checks. */
  checksWithoutRollup(owner: string, repo: string, sha: string, base: string): Promise<HeadChecks>;
}

type Fields = Record<string, unknown>;
interface GraphqlProblem { type?: unknown; path?: unknown }
interface Reply { repository: Fields | null; problems: readonly GraphqlProblem[] }

const checkPage = (number: number, after = "") => `commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100${after}){
  pageInfo{hasNextPage endCursor} nodes{__typename
    ... on CheckRun{databaseId name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber:${number}) checkSuite{app{slug}}}
    ... on StatusContext{context state targetUrl createdAt isRequired(pullRequestNumber:${number})}}}}}}}`;

function batchQuery(numbers: readonly number[], checks: boolean): string {
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
${numbers.map((number) => `p${number}: pullRequest(number:${number}){...Status${checks ? ` ${checkPage(number)}` : ""}}`).join("\n")}
}}
fragment Status on PullRequest{
  number url title state isDraft mergedAt mergeable mergeStateStatus headRefOid baseRefName
  reviewDecision mergeQueueEntry{position} autoMergeRequest{mergeMethod enabledAt} viewerCanEnableAutoMerge viewerCanDisableAutoMerge
  baseRef{branchProtectionRule{requiredStatusCheckContexts}
    rules(first:100){nodes{type parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}}
}`;
}

const fields = (value: unknown): Fields | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
const nodes = (value: unknown): Fields[] => {
  const list = fields(value)?.nodes;
  return Array.isArray(list) ? list.filter((node): node is Fields => fields(node) !== null) : [];
};
const text = (value: unknown): string | null => typeof value === "string" ? value : null;
const time = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

function pullRequestOf(raw: Fields): ObservedPullRequest | null {
  const headSha = text(raw.headRefOid);
  if (typeof raw.number !== "number" || !headSha) return null;
  const state: PrState = raw.state === "MERGED" ? "merged" : raw.state === "CLOSED" ? "closed" : raw.isDraft === true ? "draft" : "ready";
  return {
    number: raw.number, url: text(raw.url) ?? "", title: text(raw.title) ?? "", state, headSha,
    baseBranch: text(raw.baseRefName) ?? "",
    mergeableState: (text(raw.mergeStateStatus) ?? "unknown").toLowerCase(),
    isMergeable: raw.mergeable === "MERGEABLE" ? true : raw.mergeable === "CONFLICTING" ? false : null,
    mergedAt: time(raw.mergedAt),
    ...(state === "ready" ? projectPrMergeState(raw) : {}),
  };
}

/** Absent when nothing names a required check: classic protection is hidden from people who can't administer it. */
function requiredNamesOf(raw: Fields): string[] | undefined {
  const base = fields(raw.baseRef);
  const names = new Set<string>();
  const classic = fields(base?.branchProtectionRule)?.requiredStatusCheckContexts;
  if (Array.isArray(classic)) for (const name of classic) if (typeof name === "string") names.add(name);
  for (const rule of nodes(base?.rules)) {
    if (rule.type !== "REQUIRED_STATUS_CHECKS") continue;
    const required = fields(rule.parameters)?.requiredStatusChecks;
    if (Array.isArray(required)) for (const check of required) {
      const name = text(fields(check)?.context);
      if (name) names.add(name);
    }
  }
  return names.size > 0 ? [...names] : undefined;
}

function headChecksOf(contexts: readonly Fields[], requiredNames: string[] | undefined): HeadChecks {
  const checks: PrCheck[] = [];
  const failedAt = new Map<string, number>();
  for (const node of contexts) {
    if (node.__typename === "CheckRun" && typeof node.name === "string") {
      const conclusion = text(node.conclusion)?.toLowerCase() ?? null;
      const completedAt = time(node.completedAt);
      checks.push({
        name: node.name, status: (text(node.status) ?? "").toLowerCase(), conclusion,
        detailsUrl: text(node.detailsUrl), startedAt: time(node.startedAt), completedAt,
        required: node.isRequired === true,
        rerunnable: fields(fields(node.checkSuite)?.app)?.slug === "github-actions",
        ...(Number.isSafeInteger(node.databaseId) ? { checkRunId: node.databaseId as number } : {}),
      });
      if (conclusion && completedAt !== null) failedAt.set(node.name, completedAt);
    } else if (node.__typename === "StatusContext" && typeof node.context === "string") {
      const state = (text(node.state) ?? "").toLowerCase();
      const pending = state === "pending" || state === "expected";
      const required = node.isRequired === true;
      if (DEPLOYMENT_CONTEXT.test(node.context) && !required) continue;
      const createdAt = time(node.createdAt);
      checks.push({
        name: node.context, status: pending ? "in_progress" : "completed", conclusion: pending ? null : state,
        detailsUrl: text(node.targetUrl), startedAt: null, completedAt: null, required,
      });
      if (!pending && createdAt !== null) failedAt.set(node.context, createdAt);
    }
  }
  const reported = new Set(checks.map((check) => check.name));
  return {
    checks: {
      checks, deployments: [], ...prCheckCounts(checks),
      ...(requiredNames ? { expected: requiredNames.filter((name) => !reported.has(name)).map((name) => ({ name })) } : {}),
    },
    failedAt,
    ...(requiredNames ? { requiredNames } : {}),
  };
}

export function createPullRequestBatchReader(deps: Dependencies) {
  /** Repositories whose checks this credential's client was refused, so each further look costs one request less. */
  const refusedRollup = new WeakMap<Octokit, Set<string>>();

  const ask = async (oct: Octokit, query: string, variables: Record<string, string>): Promise<Reply> => {
    try {
      const data = await oct.graphql<{ repository?: Fields | null }>(query, variables);
      return { repository: fields(data?.repository), problems: [] };
    } catch (error) {
      // GitHub answers what it can and lists the fields it refused; Octokit throws both together.
      const partial = error as { data?: { repository?: unknown } | null; errors?: GraphqlProblem[] } | null;
      const problems = Array.isArray(partial?.errors) ? partial.errors : [];
      const repository = fields(partial?.data?.repository);
      if (repository) return { repository, problems };
      if (problems.some((problem) => problem.type === "NOT_FOUND" || problem.type === "FORBIDDEN")) {
        throw new GitError({
          code: "GITHUB_REPO_NOT_INSTALLED",
          message: "This repository or GitHub resource is not available to the selected connection.",
          cause: error,
        });
      }
      throw error;
    }
  };

  const contextsOf = (raw: Fields) => {
    const commit = fields(nodes(raw.commits)[0]?.commit);
    const contexts = fields(fields(commit?.statusCheckRollup)?.contexts);
    const page = fields(contexts?.pageInfo);
    return { oid: text(commit?.oid), nodes: nodes(contexts), next: page?.hasNextPage === true ? text(page.endCursor) : null };
  };

  const readChunk = async (owner: string, repo: string, numbers: readonly number[], into: Map<number, PullRequestReading>) => {
    const { repository, problems, checksAsked } = await deps.withAuth(async (oct) => {
      const repositories = refusedRollup.get(oct) ?? new Set<string>();
      const key = `${owner}/${repo}`.toLowerCase();
      const checksAsked = !repositories.has(key);
      const reply = await ask(oct, batchQuery(numbers, checksAsked), { owner, name: repo });
      if (checksAsked && reply.problems.some(refusesChecks)) {
        repositories.add(key);
        refusedRollup.set(oct, repositories);
      }
      return { ...reply, checksAsked };
    });
    for (const number of numbers) {
      const raw = fields(repository?.[`p${number}`]);
      const pr = raw && pullRequestOf(raw);
      if (!raw || !pr) continue;
      if (pr.state === "merged" || pr.state === "closed") {
        into.set(number, { pr, ...headChecksOf([], undefined) });
        continue;
      }
      const refused = !checksAsked || problems.some((problem) => refusesChecks(problem) && pathOf(problem)[1] === `p${number}`);
      if (refused) {
        into.set(number, { pr, ...await deps.checksWithoutRollup(owner, repo, pr.headSha!, pr.baseBranch) });
        continue;
      }
      const page = contextsOf(raw);
      const all = [...page.nodes];
      let next = page.next;
      for (let read = 1; next && read < MAX_CHECK_PAGES; read++) {
        const after = next;
        const more = await deps.withAuth((oct) => ask(oct, `query($owner:String!,$name:String!,$after:String!){repository(owner:$owner,name:$name){
          p${number}: pullRequest(number:${number}){${checkPage(number, ",after:$after")}}}}`, { owner, name: repo, after }));
        const rest = contextsOf(fields(more.repository?.[`p${number}`]) ?? {});
        // The branch moved between two pages: the next look reads the new commit whole.
        if (rest.oid !== page.oid) break;
        all.push(...rest.nodes);
        next = rest.next;
      }
      into.set(number, { pr, ...headChecksOf(all, requiredNamesOf(raw)) });
    }
  };

  return async (opts: { owner: string; repo: string; numbers: readonly number[] }): Promise<Map<number, PullRequestReading>> => {
    const readings = new Map<number, PullRequestReading>();
    for (let at = 0; at < opts.numbers.length; at += PULL_REQUESTS_PER_REQUEST)
      await readChunk(opts.owner, opts.repo, opts.numbers.slice(at, at + PULL_REQUESTS_PER_REQUEST), readings);
    return readings;
  };
}

const pathOf = (problem: GraphqlProblem): readonly unknown[] => Array.isArray(problem.path) ? problem.path : [];
const refusesChecks = (problem: GraphqlProblem): boolean =>
  problem.type === "FORBIDDEN" && pathOf(problem).includes("statusCheckRollup");
