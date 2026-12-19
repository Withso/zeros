import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import { BOT_TOOLS } from "./drivers/bot-parent";
import type { AgentToolSet } from "./mcp/agent-tools";
import type { WorkspaceToolsMcp } from "./mcp/workspace-tools";
import type { ContentBlock } from "@zeros/protocol/agent-events";
import type { WorkerConfig, WorkspaceScope } from "./workspace/scope";

const validText = (limit: number) => z.string().min(1).max(limit).refine(value => !value.includes("\0") && !/\p{Cs}/u.test(value));
const request = z.strictObject({ instructions: z.string().nullable(), message: z.string().trim().min(1) });
export function validBotPrompt(config: WorkerConfig, chatId: string, agentId: string, prompt: ContentBlock[],
  selection?: { permissionMode?: string; mode?: string }): boolean {
  if (config.botParent?.chatId !== chatId || selection?.permissionMode !== "plan" || selection.mode === "steer" ||
      (agentId !== "claude" && agentId !== "cursor") || !config.agents[agentId] ||
      prompt.length !== 1 || prompt[0].type !== "text") return false;
  try { return request.safeParse(JSON.parse(prompt[0].text)).success; } catch { return false; }
}

const reply = z.strictObject({
  text: z.string().trim().pipe(validText(32768)),
  results: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("session"), chatId: z.uuid() }),
    z.strictObject({ kind: z.literal("git"), repository: z.string().max(201).regex(/^[\w.-]+\/[\w.-]+$/), revision: z.string().regex(/^[a-f0-9]{40}$/) }),
  ])).max(10).optional(),
  file: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,114}\.md$/), markdown: validText(65536) }).optional(),
});
type Turn = { chatId: string; userMessageId: string; deliveryId: string };
export type BotReply = Turn & z.infer<typeof reply>;
export type BotParent = { directory: string; scope: WorkspaceScope; mcp: WorkspaceToolsMcp; send(body: BotReply, signal: AbortSignal): Promise<void> };

const list = z.strictObject({ repository: z.string().optional(), contains: z.string().max(256).optional(),
  offset: z.number().int().nonnegative().optional() });
const read = z.strictObject({ repository: z.string(), path: z.string().min(1).max(1024), line: z.number().int().positive().optional() });
const descriptions = [
  "List committed project files. Optional repository, path substring and zero-based offset.",
  "Read a listed text file starting at line (one-based). Returns its revision and up to 200 lines.",
  "Deliver one final answer with an optional Markdown report and verified references. Retry only with identical arguments.",
];
const tools = [list, read, reply].map((schema, index) => ({
  name: BOT_TOOLS[index], description: descriptions[index],
  inputSchema: { ...z.toJSONSchema(schema, { io: "input" }), type: "object" as const },
}));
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

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });

export class BotParentTools implements AgentToolSet {
  readonly includesReview = false;
  private intent?: string;
  private pending?: Promise<void>;
  private delivered = false;
  constructor(private readonly parent: BotParent, private readonly turn: Turn, readonly assertCurrent: () => void,
    private readonly assertRunning: () => void) {}

  listTools() { return tools; }

  async callTool(name: string, raw: unknown, signal: AbortSignal) {
    try {
      this.assertRunning();
      signal.throwIfAborted();
      if (name === "ReplyToOwner") {
        const answer = reply.parse(raw);
        for (const ref of answer.results ?? []) {
          if (ref.kind !== "git") continue;
          const scope = this.parent.scope;
          const index = scope.repositories.findIndex(repo => repo.repository === ref.repository);
          if (index < 0 || (await files(scope, index, signal)).revision !== ref.revision) throw new Error();
          this.assertRunning();
        }
        const intent = JSON.stringify(answer);
        if (this.intent && this.intent !== intent) return result("A different reply was already attempted.", true);
        this.intent = intent;
        if (!this.delivered) {
          this.pending ??= this.parent.send({ ...this.turn, ...answer }, signal)
            .then(() => { this.delivered = true; }).finally(() => { this.pending = undefined; });
          await this.pending;
        }
        this.assertRunning();
        return result("Delivered.");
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
      return result(name === "ReplyToOwner" ? "Reply not confirmed. Check arguments. Retry only the same valid reply."
        : "This project read is unavailable.", true);
    }
  }
}
