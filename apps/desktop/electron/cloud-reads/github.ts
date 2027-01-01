import { directGithubPrUnanswered, type DirectGithubPrPart, type DirectGithubPrReadParams } from "@zeros/protocol/cloud-v2-reads";
import { CloudPrStatusRequestSchema, type CloudPrPart } from "../cloud-pr-reader";
import type { CloudPrHop } from "./direct";

/** What `github.prRead` needs from main's read sockets (DirectReads.github). */
export interface DirectGithubSource {
  github(workspaceId: string, params: DirectGithubPrReadParams): Promise<{ result: unknown } | null>;
  /** The read sockets' census of PR read hops (DirectReads.hop). */
  hop?(name: CloudPrHop, ms: number): void;
}
/** A `cloud_pr_status` reply: the parts answered, those the renderer reads through the control plane, and those this
 * Mac's read failed for beside the VM's answer (`failed`: their error's fixed code and copy). */
export type CloudPrStatusReply = { declined: CloudPrPart[]; failed?: { parts: CloudPrPart[]; code: string; message: string } }
  & Partial<Record<"pr" | "checks" | "commits" | "timeline" | "inline", unknown>>;

let source: DirectGithubSource | null = null;
/** installDirectReads provides its sockets; the returned function withdraws them. */
export function provideDirectGithub(next: DirectGithubSource): () => void {
  source = next;
  return () => { if (source === next) source = null; };
}
/** This Mac's own hops of a PR read (the control-plane document read, the GitHub query), for the `[cloud-reads]` census. */
export function recordCloudPrHop(name: "document" | "github", ms: number): void {
  source?.hop?.(name, ms);
}

const object = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
/** The value shape the renderer reads for each part; anything else is left to the way it read before. */
const shaped: Record<DirectGithubPrPart, (result: Record<string, unknown>) => boolean> = {
  status: result => object(result.pr) && object(result.checks),
  commits: result => Array.isArray(result.commits),
  timeline: result => Array.isArray(result.timeline),
  inline: result => object(result.inline),
};
const fields = (part: CloudPrPart): Array<keyof Omit<CloudPrStatusReply, "declined" | "failed">> => part === "status" ? ["pr", "checks"] : [part];

/** A cloud workspace PR's parts (`cloud_pr_status`), read first by the workspace's VM over this Mac's open read socket
 * when it offers direct-github-v1. That reads GitHub with the workspace's own connection and costs the control plane
 * nothing. Every part it does not answer (no socket, refused, silent, declined, another repository, branch or PR) is
 * read by `before`, the path every part took without it: this Mac's own GitHub read, whose declined parts the renderer
 * reads through the control plane. The renderer keys and checks the reply by workspace, PR and lifetime as before. */
export async function readCloudPrStatus(args: unknown, before: (args: unknown) => Promise<CloudPrStatusReply>): Promise<CloudPrStatusReply> {
  const request = CloudPrStatusRequestSchema.safeParse(args);
  // The VM reads only its own checkout's repository: the renderer's pin is what its answer must match. It refuses this
  // read in a workspace of several repositories (a folder).
  if (!source || !request.success || !request.data.expected || request.data.folder) return before(args);
  const { workspaceId, prNumber, expected } = request.data;
  const parts = request.data.parts ?? ["status"];
  // Inline reviews stay on the earlier path: their resolve and reply writes apply only under the connection
  // generation that path verifies and attaches, and a VM reply carries none.
  const asked = parts.filter(part => part !== "inline");
  if (!asked.length) return before(args);
  const params: DirectGithubPrReadParams = { prNumber, parts: asked, expected };
  const answer = await source.github(workspaceId, params).catch(() => null);
  if (!answer) return before(args);
  const result = answer.result as Record<string, unknown>;
  const unanswered = new Set<CloudPrPart>(directGithubPrUnanswered(params, result));
  for (const part of asked) if (!unanswered.has(part) && !shaped[part](result)) unanswered.add(part);
  if (unanswered.size === asked.length) return before(args);
  const reply: CloudPrStatusReply = { declined: [] };
  for (const part of asked) if (!unanswered.has(part)) for (const field of fields(part)) reply[field] = result[field];
  const rest = parts.filter(part => part === "inline" || unanswered.has(part));
  if (!rest.length) return reply;
  // The rest reads as it did before. Its coded error (a rate limit, GitHub unreachable) fails only those parts: the
  // VM's answer is kept.
  let other: CloudPrStatusReply;
  try { other = await before({ ...request.data, parts: rest }); } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (!(error instanceof Error) || typeof code !== "string") throw error;
    return { ...reply, failed: { parts: rest, code, message: error.message } };
  }
  const declined = new Set(Array.isArray(other.declined) ? other.declined : rest);
  for (const part of rest) {
    if (declined.has(part) || fields(part).some(field => other[field] === undefined)) { reply.declined.push(part); continue; }
    for (const field of fields(part)) reply[field] = other[field];
  }
  return reply;
}
