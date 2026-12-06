import { z } from "zod";
import { SyncGrantReplySchema } from "./workspace-sync";

/** Direct reads: a Mac's own socket to the worker through Boat's protected route, carrying only the read requests the
 * relay also treats as reads (file, Git, chat and turn reads), so a read skips the relay. Writes, agents and terminals
 * stay where they are. Activated (team) workspaces and workspaces of several repositories keep reads on the relay.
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
  "file.read", "file.readRange", "file.tree", "file.ignored", "fs.listDir",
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
