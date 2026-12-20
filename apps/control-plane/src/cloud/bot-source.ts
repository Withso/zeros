import { z } from "zod";
import { HttpError } from "../authz.js";
import { githubSha, resolveCloudGithubRepository, type CloudGithubHttp } from "./github-http.js";
import { redactLogSecrets } from "./bot-source-scrub.js";
import { CloudSourceTargetSchema, type CloudSourceTarget } from "./source-authority.js";

const offset = z.number().int().nonnegative().optional();
const project = { projectId: z.uuid(), repository: CloudSourceTargetSchema.shape.repository };
export const BotSourceSchema = z.strictObject({
  chatId: z.uuid(), userMessageId: z.uuid(), deliveryId: z.uuid(),
  query: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("projects"), offset }),
    z.strictObject({ kind: z.literal("files"), ...project, contains: z.string().max(256).optional(), offset }),
    z.strictObject({ kind: z.literal("read"), ...project, path: z.string().min(1).max(1024), line: z.number().int().positive().optional() }),
  ]),
});
export type BotSource = z.infer<typeof BotSourceSchema>;
export type SourceQuery = Exclude<BotSource["query"], { kind: "projects" }>;
export type SourceRead = CloudSourceTarget & { projectId: string; revision: string };
export type SourceRepository = CloudSourceTarget & { defaultBranch: string | null };
const unavailable = () => new HttpError(404, "bot_source_unavailable", "This project read is unavailable.");
const treeSchema = z.object({ truncated: z.literal(false), tree: z.array(z.object({
  mode: z.string(), path: z.string(), sha: githubSha, size: z.number().int().nonnegative().optional(),
})).max(100_000) });

function visible(path: string) {
  return path.length <= 1024 && !/[\p{Cc}]/u.test(path) &&
    !path.split("/").some(part => /^(?:\.|credentials?\b|secrets?\b|id_rsa|id_ed25519)/i.test(part)) &&
    !/\.(?:pem|key|p12|pfx|env)(?:\.[^/]*)?$/i.test(path);
}

// Resolve paths against the commit's tree. Only an object ID from a regular
// file can reach the blob endpoint, never a model-supplied path or revision.
export async function readBotSource(http: CloudGithubHttp, target: SourceRepository, query: SourceQuery, pinned?: string) {
  const identity = await resolveCloudGithubRepository(http, target);
  const repository = target.repository;
  if (identity.repository.toLowerCase() !== repository.toLowerCase() || repository !== query.repository) throw unavailable();
  const root = "/repos/" + repository + "/git";
  const branch = (target.defaultBranch ?? identity.defaultBranch).split("/");
  if (branch.some(part => !part || part === "." || part === "..")) throw unavailable();
  const revision = pinned ? githubSha.parse(pinned) : (await http.json(root + "/ref/heads/" + branch.map(encodeURIComponent).join("/"),
    z.object({ object: z.object({ type: z.literal("commit"), sha: githubSha }) }))).object.sha;
  const { tree } = await http.json(root + "/trees/" + revision + "?recursive=1", treeSchema);
  const files = tree.filter(entry => (entry.mode === "100644" || entry.mode === "100755") && visible(entry.path));
  if (query.kind === "files") {
    const start = query.offset ?? 0;
    const paths = files.map(entry => entry.path).filter(path => !query.contains || path.includes(query.contains));
    return { repository, revision, total: paths.length, paths: paths.slice(start, start + 100) };
  }
  const file = files.find(entry => entry.path === query.path);
  if (!file || file.size === undefined || file.size > 1024 * 1024) throw unavailable();
  const blob = await http.json(root + "/blobs/" + file.sha, z.object({
    sha: z.literal(file.sha), encoding: z.literal("base64"), content: z.string(),
  }));
  const bytes = Buffer.from(blob.content, "base64");
  if (bytes.length > 1024 * 1024 || bytes.includes(0)) throw unavailable();
  const lines = redactLogSecrets(bytes.toString("utf8")).split("\n"), line = query.line ?? 1;
  return { repository, revision, path: file.path, line, totalLines: lines.length,
    text: lines.slice(line - 1, line + 199).join("\n").slice(0, 32768) };
}
