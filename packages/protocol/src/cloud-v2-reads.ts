import { z } from "zod";
import { CloudGithubPrAuthoritySchema } from "./cloud-github-pr";
import { SyncGrantReplySchema } from "./workspace-sync";

/** Direct reads: a Mac's own socket to the worker through Boat's protected route, carrying only the read requests the
 * relay also treats as reads (file, Git, chat and turn reads), so a read skips the relay. Writes, agents and terminals
 * stay where they are. Activated (team) workspaces keep reads on the relay. In a workspace of several repositories each
 * file or Git read names its repository; one that names none belongs on the relay, where the first answers it.
 *
 * The Mac (direct-reads-v1):
 * - POST /v1/cloud-v2/workspaces/:id/read/grant, then dial READ_BRIDGE_PATH with READ_BRIDGE_PROTOCOL, the reply's
 *   portAuth and its grant in `x-zeros-worker-auth`.
 * - Any refusal, a 429 included, means "use the relay": nothing is shown to the person.
 * - While the socket dials, or after it closes, reads go over the relay as today.
 * - Renews only while reading: at most once per renewEveryMs, and only when it sent a request since its last grant.
 *   An idle socket is left to close at its deadline (4001, a normal close) and is dialled again on the next read.
 * - A request answered WORKSPACE_ERROR with DIRECT_READ_REFUSED_CODE goes over the relay instead. */
export const DIRECT_READS_FEATURE = "direct-reads-v1";
export const READ_BRIDGE_PATH = "/v2/worker/read";
export const READ_BRIDGE_PROTOCOL = "zeros.worker.read.v1";
export const DIRECT_READ_REFUSED_CODE = "DIRECT_READ_REFUSED";
export const READ_LIMITS = {
  /** The worker closes a read socket this long after its newest grant was signed (or accepted, if its clock is
   * earlier): with no revocation push, the longest a revoked person can keep reading, plus clock skew. */
  renewMs: 60_000,
  /** The earliest a client may renew; it renews only if it sent a request since its last grant. */
  renewEveryMs: 30_000,
  /** Open read sockets per worker. */
  sockets: 8,
} as const;

/** The operations a read socket answers: the control plane's own read list (execution/clients.ts READ_OPERATIONS),
 * held to this one by a parity test. */
export const READ_OPERATIONS: readonly string[] = [
  "workspace.list", "workspace.get", "workspace.resources", "skills.list",
  "file.read", "file.readRange", "file.tree", "file.ignored", "file.search", "fs.listDir",
  "chats.list", "chats.changes", "chats.titleSeeds", "chats.summariesForFolder", "messages.window", "messages.changes", "messages.windowOlder", "messages.windowPart", "messages.rowPart", "messages.search",
  "turns.get", "turns.list", "turns.diff", "turns.commits",
  "git.status", "git.changeCounts", "git.changeLineCounts", "git.hasChanges", "git.diff", "git.show", "git.blame", "git.log",
  "git.branches", "git.remoteBranches", "git.listAllBranches", "git.stashList", "git.tagList", "git.repoBranchCatalog",
];
const READS: ReadonlySet<string> = new Set(READ_OPERATIONS);
const params = (frame: Record<string, unknown>) => (frame.params && typeof frame.params === "object" ? frame.params : {}) as Record<string, unknown>;

/** Whether a read socket answers this request: a read-list operation, less the variants that write or subscribe (an
 * archive check, a first-push status, a branch catalog that fetches, a resource watch). */
export function isDirectReadFrame(frame: unknown): boolean {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return false;
  const value = frame as Record<string, unknown>;
  if (value.type !== "WORKSPACE_REQUEST" || typeof value.id !== "string" || !value.id || typeof value.op !== "string" || !READS.has(value.op)) return false;
  const p = params(value);
  if (value.op === "workspace.get") return p.archiveCheck !== true;
  if (value.op === "git.status") return p.includeFirstPush !== true;
  if (value.op === "git.repoBranchCatalog") return p.fetch !== true;
  if (value.op === "workspace.resources") return p.watch !== true;
  return true;
}

/** The read grant route's reply: the sync grant's shape, with a grant whose scope is "read". */
export const ReadGrantReplySchema = SyncGrantReplySchema;
export type ReadGrantReply = z.infer<typeof ReadGrantReplySchema>;
/** The only frame on the read socket that is not a bridge message: a fresh read grant for the same person and device. */
export const ReadRenewFrameSchema = z.object({ t: z.literal("renew"), grant: ReadGrantReplySchema.shape.grant }).strict();

/** Direct GitHub reads (direct-github-v1): a cloud workspace PR's status and Review, read by the worker with the
 * workspace's own repository token and answered over the read socket, so a PR read costs the control plane nothing.
 * The control-plane PR route (POST /v1/cloud-v2/workspaces/:id/github) stays the fallback for every part.
 *
 * - The worker lists DIRECT_GITHUB_CAPABILITY in the read socket's ENGINE_READY capabilities only while the control
 *   plane's configuration turns it on. A client sends DIRECT_GITHUB_PR_OPERATION only on a socket that listed it.
 * - The request names the repository the client expects (`expected`); a worker whose checkout has another repository
 *   or branch refuses the whole request with DIRECT_READ_REFUSED_CODE, as it refuses any read it will not answer.
 * - The PR must be the workspace branch's own, as the control-plane route requires (github-api.ts validatePull): its
 *   number, its base and head repository the checkout's repository, and its head branch the checkout's branch. The
 *   worker answers no part of another PR (a fork's, or one left by a branch change) and names the PR it read in `pull`;
 *   the client checks that too before using any part.
 * - In a workspace of several repositories the worker refuses this read, so a request names no repository folder; a
 *   later capability adds one.
 * - A part the worker cannot show exactly as the control-plane route would is listed in `declined` and read through
 *   that route; the other parts are still answered.
 * - Each answered part is the value the control-plane route returns for the same PR: `status` carries `pr`
 *   (gh.prGet) and `checks` (gh.prChecks), `commits` is gh.prCommits, `timeline` is gh.prReviews and `inline` is
 *   gh.prInlineReview. */
export const DIRECT_GITHUB_FEATURE = "direct-github-v1";
export const DIRECT_GITHUB_CAPABILITY = DIRECT_GITHUB_FEATURE;
export const DIRECT_GITHUB_PR_OPERATION = "github.prRead";
/** The parts one read can answer, as the Mac's own PR reader names them. */
export const DIRECT_GITHUB_PR_PARTS = ["status", "commits", "timeline", "inline"] as const;
export type DirectGithubPrPart = (typeof DIRECT_GITHUB_PR_PARTS)[number];

const { repositoryId: githubId, repository, branch } = CloudGithubPrAuthoritySchema.shape;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const parts = z.array(z.enum(DIRECT_GITHUB_PR_PARTS)).min(1).max(DIRECT_GITHUB_PR_PARTS.length)
  .refine(value => new Set(value).size === value.length);

/** WORKSPACE_REQUEST `github.prRead` params. */
export const DirectGithubPrReadParamsSchema = z.object({
  prNumber: z.number().int().positive().max(2_147_483_647),
  parts,
  /** The client's pin for the repository. It never selects one: the worker reads only its own checkout's. */
  expected: z.object({ repositoryId: githubId, branch }).strict(),
}).strict();
export type DirectGithubPrReadParams = z.infer<typeof DirectGithubPrReadParamsSchema>;

/** WORKSPACE_RESPONSE `github.prRead` result. Unknown top-level fields are refused, so a later field is negotiated
 * with a new capability. */
export const DirectGithubPrReadResultSchema = z.object({
  /** What the worker read: its checkout's repository and branch when it answered. */
  target: z.object({ repository, repositoryId: githubId, branch, baseBranch: branch, headSha: sha.nullable() }).strict(),
  /** The PR the parts describe, as GitHub reported it; null when every asked part is declined. */
  pull: z.object({ number: z.number().int().positive().max(2_147_483_647), baseRepositoryId: githubId, headRepositoryId: githubId,
    headBranch: branch }).strict().nullable(),
  pr: z.unknown().optional(),
  checks: z.unknown().optional(),
  commits: z.unknown().optional(),
  timeline: z.unknown().optional(),
  inline: z.unknown().optional(),
  /** Asked parts the worker did not answer; the client reads them through the control plane. */
  declined: z.array(z.enum(DIRECT_GITHUB_PR_PARTS)).max(DIRECT_GITHUB_PR_PARTS.length),
}).strict();
export type DirectGithubPrReadResult = z.infer<typeof DirectGithubPrReadResultSchema>;

/** Whether a read socket that listed DIRECT_GITHUB_CAPABILITY answers this request. It is not in READ_OPERATIONS:
 * the relay never carries it, and a socket without the capability refuses it. */
export function isDirectGithubFrame(frame: unknown): boolean {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return false;
  const value = frame as Record<string, unknown>;
  return value.type === "WORKSPACE_REQUEST" && typeof value.id === "string" && !!value.id && value.op === DIRECT_GITHUB_PR_OPERATION
    && DirectGithubPrReadParamsSchema.safeParse(value.params).success;
}

/** The parts a reply leaves to the control plane: the declined ones, any asked part it did not answer (`status`
 * needs both `pr` and `checks`), and every part when the reply does not parse, names another repository or branch, or
 * describes a PR that is not this number on the pinned branch of the pinned repository (validatePull's rule). */
export function directGithubPrUnanswered(params: DirectGithubPrReadParams, result: unknown): DirectGithubPrPart[] {
  const parsed = DirectGithubPrReadResultSchema.safeParse(result);
  if (!parsed.success) return [...params.parts];
  const { target, pull } = parsed.data, { repositoryId, branch: pinned } = params.expected;
  if (target.repositoryId !== repositoryId || target.branch !== pinned || !pull || pull.number !== params.prNumber
    || pull.baseRepositoryId !== repositoryId || pull.headRepositoryId !== repositoryId || pull.headBranch !== pinned)
    return [...params.parts];
  const reply = parsed.data, declined = new Set(reply.declined);
  return params.parts.filter(part => declined.has(part)
    || (part === "status" ? reply.pr === undefined || reply.checks === undefined : reply[part] === undefined));
}
