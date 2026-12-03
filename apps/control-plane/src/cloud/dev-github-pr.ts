import { createHash } from "node:crypto";
import { CloudGithubPrRequestSchema } from "./github-pr-contract.js";
import { z } from "zod";
import { HttpError } from "../authz.js";
import type { DevGithubChooser, DevGithubRunReceipt } from "./dev-github-chooser.js";
import type { CloudGithubPrContext } from "./github-pr-service.js";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const ref = z.object({ ref: z.string(), sha, repo: z.object({ id: z.number().int().positive(), full_name: z.string(), private: z.literal(true) }) });
const pull = z.object({ number: z.number().int().positive(), html_url: z.string(), title: z.string(), body: z.string().nullable(),
  state: z.enum(["open", "closed"]), draft: z.boolean(), merged_at: z.null(), user: z.object({ login: z.string() }).nullable(),
  created_at: z.iso.datetime(), updated_at: z.iso.datetime(), head: ref, base: ref });
const changed = () => new HttpError(409, "github_authorization_changed", "The Dev fixture checkout or connection changed.");

function projectPull(raw: unknown, run: DevGithubRunReceipt) {
  const parsed = pull.safeParse(raw);
  if (!parsed.success) throw new HttpError(503, "github_unavailable", "The Dev fixture pull request could not be verified.");
  const pr = parsed.data;
  if (pr.head.ref !== run.branch || pr.base.ref !== run.baseBranch ||
      [pr.head, pr.base].some(ref => ref.repo.id !== run.repositoryId || ref.repo.full_name !== run.repository) ||
      pr.html_url !== `https://github.com/${run.repository}/pull/${pr.number}`) throw changed();
  return {
    number: pr.number, url: pr.html_url, title: pr.title, body: pr.body ?? "", authorLogin: pr.user?.login ?? "", authorAvatarUrl: null,
    baseBranch: pr.base.ref, baseRepositoryPrivate: true, headBranch: pr.head.ref, headRepository: run.repository,
    headSha: pr.head.sha, baseSha: pr.base.sha, createdAt: Date.parse(pr.created_at), updatedAt: Date.parse(pr.updated_at),
    state: pr.state === "closed" ? "closed" as const : pr.draft ? "draft" as const : "ready" as const,
    mergeableState: "unknown", isMergeable: null, mergedAt: null, mergeCommitSha: null,
  };
}

export async function executeDevFixturePr(chooser: Pick<DevGithubChooser, "pullRequests">, run: DevGithubRunReceipt, context: CloudGithubPrContext,
  value: unknown, assertCurrent: () => Promise<void>, record: (result: ReturnType<typeof projectPull> | null, generation: string) => Promise<void>) {
  const request = CloudGithubPrRequestSchema.safeParse(value);
  if (!request.success) throw new HttpError(422, "invalid_input", "Invalid Dev fixture pull request action.");
  const { op, params, expected } = request.data;
  const authority = {
    connectionGeneration: createHash("sha256").update(run.capability).digest("hex"), repositoryId: String(run.repositoryId),
    repository: run.repository, branch: run.branch, baseBranch: run.baseBranch, contextRevision: context.revision,
  };
  if (context.repositoryId !== authority.repositoryId || context.repository !== run.repository ||
      context.branch !== run.branch || context.baseBranch !== run.baseBranch ||
      (expected && !Object.entries(authority).every(([name, value]) => expected[name as keyof typeof expected] === value))) throw changed();
  const rows = async () => {
    const value = await chooser.pullRequests(run, "pr-list");
    if (!Array.isArray(value) || value.length > 20) throw changed();
    return value.map(pr => projectPull(pr, run));
  };
  await assertCurrent();
  let result: unknown, remembered: ReturnType<typeof projectPull> | null | undefined;
  const write = op === "gh.prCreate" || op === "gh.prUpdate";
  switch (op) {
    case "gh.authStatus": result = { authenticated: true, login: run.repository.split("/")[0] }; break;
    case "gh.repoAccess": result = { state: "ok", connected: true }; break;
    case "gh.prList":
      result = (await rows()).filter(pr => !params.state || params.state === "all" || (params.state === "closed") === (pr.state === "closed"));
      break;
    case "gh.prGet":
      result = remembered = (await rows()).find(pr => pr.number === params.prNumber) ?? null;
      break;
    case "gh.prSync": {
      const prs = await rows();
      result = remembered = (params.url ? prs.find(pr => pr.url === params.url) :
        prs.find(pr => pr.state !== "closed") ?? prs[0]) ?? null;
      break;
    }
    case "gh.prCreate":
      if (params.draft !== true || !context.headSha || params.body.length > 16 * 1024) throw changed();
      result = remembered = projectPull(await chooser.pullRequests(run, "pr-open",
        { title: params.title, body: params.body, headSha: context.headSha }), run);
      break;
    case "gh.prUpdate":
      if (params.state !== "closed" || params.title !== undefined || params.body !== undefined) throw changed();
      result = remembered = projectPull(await chooser.pullRequests(run, "pr-close",
        { number: params.prNumber, headSha: params.headSha, baseSha: params.baseSha }), run);
      break;
    default: throw new HttpError(403, "github_access_denied", "This Dev fixture supports opening and closing its draft pull request.");
  }
  try { await assertCurrent(); }
  catch (error) {
    if (!write) throw error;
    return { authority, authorityCurrent: false, result };
  }
  if (remembered !== undefined) {
    const saved = record(remembered, authority.connectionGeneration);
    if (write) await saved.catch(() => {});
    else await saved;
  }
  return { authority, result };
}
