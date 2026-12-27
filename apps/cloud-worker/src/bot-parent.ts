import { execFile } from "node:child_process";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import type { PROJECT_TOOLS } from "./drivers/bot-parent";
import type { AgentToolSet } from "./mcp/agent-tools";
import type { WorkspaceToolsMcp } from "./mcp/workspace-tools";
import type { ContentBlock } from "@zeros/protocol/agent-events";
import type { WorkerConfig, WorkspaceScope } from "./workspace/scope";

export async function prepareBotHome(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory() || (await readdir(path)).length)
    throw new Error("Bot home must be an empty directory.");
}

const validText = (limit: number) => z.string().min(1).max(limit).refine(value => !value.includes("\0") && !/\p{Cs}/u.test(value));
const request = z.strictObject({ instructions: z.string().nullable(), message: z.string().trim().min(1) });
export function validBotPrompt(config: WorkerConfig, chatId: string, agentId: string, prompt: ContentBlock[],
  selection?: { permissionMode?: string; mode?: string }): boolean {
  if (config.botParent?.chatId !== chatId || selection?.permissionMode !== "plan" || selection.mode === "steer" ||
      (agentId !== "claude" && agentId !== "cursor") || !config.agents[agentId] ||
      prompt.length !== 1 || prompt[0].type !== "text") return false;
  try { return request.safeParse(JSON.parse(prompt[0].text)).success; } catch { return false; }
}

const sourceRepository = z.string().max(201).regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/)
  .refine(value => value.split("/").every(part => part !== "." && part !== ".."));
const revisionId = z.string().regex(/^[a-f0-9]{40}$/);
const reply = z.strictObject({
  text: z.string().trim().pipe(validText(32768)),
  results: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("session"), chatId: z.uuid() }),
    z.strictObject({ kind: z.literal("git"), repository: z.string().max(201).regex(/^[\w.-]+\/[\w.-]+$/), revision: revisionId }),
  ])).max(10).optional(),
  file: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,114}\.md$/), markdown: validText(65536).refine(value => !!value.trim()) }).optional(),
});
type Turn = { chatId: string; userMessageId: string; deliveryId: string };
export type BotReply = Turn & z.infer<typeof reply>;
export type BotParent = { directory: string; mcp: WorkspaceToolsMcp; send(body: BotReply, signal: AbortSignal): Promise<void> } &
  ({ scope: WorkspaceScope; source?: never } | { scope?: never; source(body: BotSource, signal: AbortSignal): Promise<unknown> });

const list = z.strictObject({ repository: z.string().optional(), contains: z.string().max(256).optional(),
  offset: z.number().int().nonnegative().optional() });
const read = z.strictObject({ repository: z.string(), path: z.string().min(1).max(1024), line: z.number().int().positive().optional() });
const projects = list.pick({ offset: true });
const projectRepository = { projectId: z.uuid(), repository: sourceRepository };
const projectFiles = list.extend(projectRepository);
const projectRead = read.extend(projectRepository);
function sourceQuery(name: string, raw: unknown) {
  switch (name) {
    case "ListProjects": return { kind: "projects" as const, ...projects.parse(raw) };
    case "ListProjectFiles": return { kind: "files" as const, ...projectFiles.parse(raw) };
    case "ReadProjectFile": return { kind: "read" as const, ...projectRead.parse(raw) };
    default: throw new Error();
  }
}
export type BotSource = Turn & { query: ReturnType<typeof sourceQuery> };

const count = z.number().int().nonnegative();
const projectPage = z.strictObject({ total: count, projects: z.array(z.strictObject({
  id: z.uuid(), name: z.string(), repositories: z.array(sourceRepository),
})) });
const filePage = z.strictObject({ repository: sourceRepository, revision: revisionId, total: count, paths: z.array(read.shape.path).max(100) });
const fileText = z.strictObject({ repository: sourceRepository, revision: revisionId, path: read.shape.path,
  line: z.number().int().positive(), totalLines: count, text: z.string().max(32768).transform(redactLogSecrets) });

function tool(name: typeof PROJECT_TOOLS[number], schema: z.ZodObject, description: string) {
  return { name, description, inputSchema: { ...z.toJSONSchema(schema, { io: "input" }), type: "object" as const } };
}
const deliver = tool("ReplyToOwner", reply, "Deliver one final answer with an optional Markdown report and verified references. Retry only with identical arguments.");
const tools = [
  tool("ListProjectFiles", list, "List committed project files. Optional repository, path substring and zero-based offset."),
  tool("ReadProjectFile", read, "Read a listed text file starting at line (one-based). Returns its revision and up to 200 lines."),
  deliver,
];
const projectTools = [
  tool("ListProjects", projects, "List accessible projects with their IDs and repository names. Optional zero-based offset."),
  tool("ListProjectFiles", projectFiles, "List committed paths in a project repository. Optional path substring and zero-based offset."),
  tool("ReadProjectFile", projectRead, "Read a listed text file from a project repository starting at line (one-based). Returns bounded text and its revision."),
  deliver,
];
const exec = promisify(execFile);

// Only regular blobs from the worker-selected commit. A model path never enters a Git
// argument, and neither checkout symlinks nor seeded/untracked files can be followed.
async function files(scope: WorkspaceScope, index: number, signal: AbortSignal) {
  const { repository, checkoutPath, baseCommit } = scope.repositories[index];
  const git = async (...args: string[]) => (await exec("git", ["--no-replace-objects", ...args], {
    cwd: checkoutPath, env: { PATH: "/usr/bin:/bin", GIT_DIR: join(checkoutPath, ".git"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 16 * 1024 * 1024, timeout: 10_000, signal,
  })).stdout;
  const revision = baseCommit ?? (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error();
  const entries = new Map<string, string>();
  for (const row of (await git("ls-tree", "-rz", "--full-tree", revision)).split("\0")) {
    const match = /^100(?:644|755) blob ([0-9a-f]{40})\t([^\p{Cc}]+)$/u.exec(row);
    if (!match || match[2].length > 1024) continue;
    const path = match[2];
    if (path.split("/").some(part => /^(?:\.|credentials?\b|secrets?\b|id_rsa|id_ed25519)/i.test(part))) continue;
    if (/\.(?:pem|key|p12|pfx|env)(?:\.[^/]*)?$/i.test(path)) continue;
    entries.set(path, match[1]);
  }
  return { repository, revision, entries, git };
}

const revisionKey = (ref: { repository: string; revision: string }) => ref.repository + "@" + ref.revision;
const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });

// Zod messages may include argument values. Describe only the field and its contract.
function replyProblem(error: z.ZodError): string {
  const issue = error.issues.find(i => i.code === "unrecognized_keys") ?? error.issues[0];
  const path = issue.path.join(".");
  const extra = issue.code === "unrecognized_keys" ? issue.keys[0] : undefined;
  const unknown = extra === undefined ? "" : /^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/.test(extra)
    ? `Unknown field ${extra}. ` : "Unknown field. ";
  if (path === "text") return "text must be nonblank Unicode text up to 32768 characters without NUL.";
  if (path === "file.name") return "file.name must end in .md and start with a letter or digit. Use only letters A-Z or a-z, digits, dots, dashes and underscores, up to 118 characters.";
  if (path === "file.markdown") return "file.markdown must be nonblank Unicode text up to 65536 characters without NUL.";
  if (path === "file") return unknown + "Use file.name and file.markdown for a Markdown attachment.";
  if (path === "results") return "results must be an array of at most 10 session or git references.";
  if (path.startsWith("results.")) {
    if (path.endsWith(".chatId")) return path + " must be a UUID.";
    if (path.endsWith(".repository")) return path + " must be an owner/repository name.";
    if (path.endsWith(".revision")) return path + " must be a 40-character lowercase hexadecimal commit ID.";
    return unknown + "Each results entry needs kind session with chatId or kind git with repository and revision.";
  }
  return unknown + "Use text for the answer, with optional file and results.";
}

export class BotParentTools implements AgentToolSet {
  readonly includesReview = false;
  private readonly seen = new Set<string>();
  private intent?: string;
  private pending?: Promise<void>;
  private delivered = false;
  private attempted = false;
  private replying = 0;
  private reminded = false;
  constructor(private readonly parent: BotParent, private readonly turn: Turn, readonly assertCurrent: () => void,
    private readonly assertRunning: () => void) {}

  listTools() { return this.parent.source ? projectTools : tools; }

  takeReminder(): string | undefined {
    if (this.reminded || this.delivered || this.replying) return;
    try { this.assertRunning(); } catch { return; }
    this.reminded = true;
    return this.intent ? "Reply not confirmed. Retry only the identical ReplyToOwner arguments."
      : "The owner hasn't received an answer. Send it now with ReplyToOwner.";
  }

  static missingReplyLog(tools?: BotParentTools): string | undefined {
    if (tools?.delivered) return;
    const reason = tools?.intent ? "delivery_unconfirmed" : tools?.attempted ? "invalid_arguments" : "no_reply_call";
    return `[bot] reply=${reason} reminder=${tools?.reminded ? "used" : "unused"}`;
  }

  async callTool(name: string, raw: unknown, signal: AbortSignal) {
    if (name === "ReplyToOwner") this.replying++;
    try {
      this.assertRunning();
      signal.throwIfAborted();
      if (name === "ReplyToOwner") {
        this.attempted = true;
        const parsed = reply.safeParse(raw);
        if (!parsed.success) return result(replyProblem(parsed.error), true);
        const answer = parsed.data;
        for (const ref of answer.results ?? []) {
          if (ref.kind !== "git") continue;
          if (this.parent.source) {
            if (!this.seen.has(revisionKey(ref))) throw new Error();
            continue;
          }
          const scope = this.parent.scope;
          const index = scope.repositories.findIndex(repo => repo.repository === ref.repository);
          if (index < 0 || (await files(scope, index, signal)).revision !== ref.revision) throw new Error();
          this.assertRunning();
        }
        const intent = JSON.stringify(answer);
        if (this.intent && this.intent !== intent) return result("A different reply was already attempted. Retry only the identical arguments.", true);
        this.intent = intent;
        if (!this.delivered) {
          this.pending ??= this.parent.send({ ...this.turn, ...answer }, signal)
            .then(() => { this.delivered = true; }).finally(() => { this.pending = undefined; });
          await this.pending;
        }
        this.assertRunning();
        return result("Delivered.");
      }
      if (this.parent.source) {
        const query = sourceQuery(name, raw);
        const response = await this.parent.source({ ...this.turn, query }, signal);
        this.assertRunning();
        signal.throwIfAborted();
        if (query.kind === "projects") return result(JSON.stringify(projectPage.parse(response)));
        const page = query.kind === "files" ? filePage.parse(response) : fileText.parse(response);
        if (page.repository !== query.repository || ("path" in page && (query.kind !== "read" || page.path !== query.path || page.line !== (query.line ?? 1))))
          throw new Error();
        this.seen.add(revisionKey(page));
        return result(JSON.stringify(page));
      }
      if (name !== "ListProjectFiles" && name !== "ReadProjectFile") throw new Error();
      const input = name === "ListProjectFiles" ? list.parse(raw) : read.parse(raw);
      const rows = [];
      const scope = this.parent.scope;
      for (const [index, repo] of scope.repositories.entries()) {
        if (input.repository !== undefined && repo.repository !== input.repository) continue;
        const { repository, revision, entries, git } = await files(scope, index, signal);
        this.assertRunning();
        if ("path" in input) {
          const blob = entries.get(input.path);
          if (!blob || Number(await git("cat-file", "-s", blob)) > 1024 * 1024) throw new Error();
          const text = await git("cat-file", "blob", blob);
          this.assertRunning();
          if (text.includes("\0")) throw new Error();
          const line = input.line ?? 1, lines = redactLogSecrets(text).split("\n");
          return result(JSON.stringify({ repository, revision, path: input.path, line, totalLines: lines.length,
            text: lines.slice(line - 1, line + 199).join("\n").slice(0, 32768) }));
        }
        const paths = [...entries.keys()].filter(path => !input.contains || path.includes(input.contains));
        const offset = input.offset ?? 0;
        rows.push({ repository, revision, total: paths.length, paths: paths.slice(offset, offset + 100) });
      }
      if (!rows.length) throw new Error();
      return result(JSON.stringify(rows));
    } catch {
      if (name !== "ReplyToOwner") return result("This project read is unavailable.", true);
      return result(this.intent ? "Reply not confirmed. Retry only the identical arguments."
        : "Use only results with a repository and revision verified in this turn.", true);
    } finally {
      if (name === "ReplyToOwner") this.replying--;
    }
  }
}
