import { execFile } from "node:child_process";
import fs from "node:fs";
import { mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { CursorToolApprovalDecision } from "@zeros/protocol/cursor-tool-approval";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import { openBoundedFileSync, readBoundedBufferDescriptorSync } from "../../../files/bounded-read-sync";
import { AgentFailureError } from "../../types";
import type { PreparedBoundary } from "../../containment/types";
import { openCodeCheckoutInstructions } from "../opencode/checkout-instructions";
import { outsideInstructionRefusal } from "../opencode/instruction-links";
import { stripEngineAuthorityEnv } from "../shared/config-isolation";
import { insideCheckout } from "../shared/inside-checkout";
import { spawnStdioAgent } from "../shared/stdio-process";

/** Set in a host session's environment: a person on another device answers for it, before each change and each command. */
export const CURSOR_HOST_QUESTIONS_ENV = "ZEROS_CURSOR_HOST_QUESTIONS";

/**
 * What Cursor's model is offered on a host. Left out, since nobody would be
 * asked: its web and image tools, its own way out of planning, and helpers,
 * whose tools Cursor chooses itself. "mcp" stands for a family, of which only
 * calling a tool stays.
 */
export const CURSOR_HOST_TOOLS = ["read", "edit", "delete", "ls", "grep", "glob", "updateTodos", "readTodos", "createPlan", "mcp"] as const;
const CURSOR_HOST_TOOLS_LEFT_OUT = ["listMcpResources", "readMcpResource", "mcpAuth"] as const;

/**
 * What Cursor's model calls those tools in what Cursor saves of a chat. Its
 * server runs some tools itself and says so nowhere else, and the names are
 * its own: one that isn't here may have done something nobody was asked about.
 * A tool called through another counts by its own name.
 */
const CURSOR_HOST_TOOL_NAMES = new Set(["Read", "Write", "StrReplace", "EditNotebook", "Delete", "LS", "Grep", "Glob", "TodoWrite", "TodoRead", "ReadTodos", "CreatePlan",
  "GetDynamicTools", "GetMcpTools", "run_command", "open_pull_request", "ListWorkspaceTools", "CallWorkspaceTool"]);

/** Ends a host session's turn in which the model called a tool that this computer doesn't offer. */
export function checkCursorHostTools(saved: unknown): void {
  if (!Array.isArray(saved) || saved.every(name => CURSOR_HOST_TOOL_NAMES.has(name))) return;
  throw new AgentFailureError({ kind: "protocol-error", agentId: "cursor", stage: "prompt",
    message: "Cursor used something this computer doesn't offer, so Zeros stopped this turn." });
}

export const CURSOR_HOST_COMMAND = {
  name: "run_command",
  description: "Run a shell command in the checkout, as the only way to run one here. A person is asked before each command. It gets no input, and whatever it leaves running ends with it.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["command"],
    properties: { command: { type: "string" }, timeout_ms: { type: "integer", minimum: 1_000, maximum: 600_000 } },
  },
} as const;

export const onCursorHost = (env: Readonly<Record<string, string>> | undefined) => env?.[CURSOR_HOST_QUESTIONS_ENV] === "1";

/** What cursor-host.cjs attaches to a host session's agent and runs. */
export type CursorHostTools = { workspace: string; command: typeof CURSOR_HOST_COMMAND };
export const cursorHostTools = (cwd: string): CursorHostTools => ({ workspace: fs.realpathSync(cwd), command: CURSOR_HOST_COMMAND });
/** What a host session's agent is created and resumed with, beyond Local's options. */
export const cursorHostAgentOptions = (cwd: string, env: Readonly<Record<string, string>> | undefined) =>
  onCursorHost(env) ? { tools: [...CURSOR_HOST_TOOLS], disallowedTools: [...CURSOR_HOST_TOOLS_LEFT_OUT], zerosHostTools: cursorHostTools(cwd) } : {};

/** Refuses a checkout whose instruction files lead out of it, as OpenCode's and Antigravity's sessions on a host do. */
export async function checkCursorHostCheckout(cwd: string): Promise<void> {
  const message = await outsideInstructionRefusal("Cursor", cwd);
  if (message) throw new AgentFailureError({ kind: "protocol-error", agentId: "cursor", stage: "newSession", message });
}

/** Said before a session's first message: Cursor loads nothing from the checkout itself there. */
export function cursorHostInstructions(cwd: string): string {
  return ["<system_instruction>", `Your file tools work in the checkout only. Run every shell command with the ${CURSOR_HOST_COMMAND.name} tool.`,
    openCodeCheckoutInstructions(cwd), "</system_instruction>"].filter(Boolean).join("\n\n");
}

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const MAX_SEARCH_BYTES = 32 * 1024 * 1024;
const MAX_LINE = 4_096;
const MAX_OUTPUT = 64 * 1024;
const CHANGED = "The file changed while the question was open. Read it again.";

const name = z.string().min(1).max(4_096).refine(value => !value.includes("\0"));
const globs = z.array(z.string().max(4_096)).max(1_000).optional();
const limit = z.number().int().min(0).optional();
const calls = {
  stat: z.object({ path: name }),
  read: z.object({ path: name }),
  write: z.object({ path: name, text: z.string().optional(), base64: z.string().optional() }),
  delete: z.object({ path: name }),
  list: z.object({ path: name, excludes: globs, limit, maxDepth: z.number().int().optional() }),
  glob: z.object({ path: name, pattern: z.string().max(4_096), limit }),
  grep: z.object({ path: name, pattern: z.string().max(16_384), glob: z.string().max(4_096).optional(), excludes: globs, caseInsensitive: z.boolean().optional(), maxResults: limit }),
  command: z.object({ command: z.string().trim().min(1), timeout_ms: z.number().int().min(1_000).max(600_000).optional() }),
};
type Call = keyof typeof calls;

export interface CursorHostCallContext {
  signal: AbortSignal;
  toolCallId?: string;
  /** Resolves with the person's answer to this one action. */
  ask(request: Record<string, unknown>): Promise<CursorToolApprovalDecision>;
}
export type CursorHostCalls = (call: string, args: unknown, context: CursorHostCallContext) => Promise<unknown>;

/**
 * The file and command tools of Cursor's sessions on a host. Cursor 1.6.1
 * asks nobody before it changes a file in the checkout or reads one outside
 * it, so its own tools run on these instead: reading and searching stay
 * inside the checkout, and a person answers each change and each command.
 */
export function cursorHostCalls({ cwd, ripgrep, env, executionBoundary, planning }: {
  cwd: string; ripgrep: string; env: Record<string, string>; executionBoundary?: PreparedBoundary; planning: () => boolean;
}): CursorHostCalls {
  const outside = (file: string) => new Error(`${file} is outside the checkout. Only ${CURSOR_HOST_COMMAND.name} reaches it, which asks first.`);
  /** Where a name in the checkout really is, once every link is followed. */
  async function within(file: string): Promise<string> {
    if (!insideCheckout(fs, path, cwd, file)) throw outside(file);
    let at = path.resolve(cwd, file), rest = "";
    for (;;) {
      try {
        return path.join(await realpath(at), rest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || at === path.dirname(at)) throw error;
        rest = path.join(path.basename(at), rest);
        at = path.dirname(at);
      }
    }
  }
  function bytesOf(file: string): Buffer | null {
    let fd: number;
    try {
      fd = openBoundedFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      return readBoundedBufferDescriptorSync(fd, MAX_FILE_BYTES);
    } finally { fs.closeSync(fd); }
  }
  async function agreed(context: CursorHostCallContext, request: Record<string, unknown>) {
    const decision = await context.ask({ ...request, ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}) });
    if (decision.kind !== "approved") throw new Error(decision.reason);
    if (context.signal.aborted) throw new Error("The turn ended first.");
  }
  const unplanned = () => { if (planning()) throw new Error("Nothing is changed while planning."); };

  /** Ripgrep in one folder of the checkout. It follows no links and reads no settings of its own. */
  async function search(folder: string, args: string[], signal: AbortSignal): Promise<string[]> {
    return new Promise((resolve, reject) => {
      execFile(ripgrep, ["--no-config", "--no-messages", "--hidden", "--sort", "path", ...args], {
        cwd: folder, env: { PATH: env.PATH ?? "" }, maxBuffer: MAX_SEARCH_BYTES, timeout: 60_000, killSignal: "SIGKILL", signal, encoding: "utf8", windowsHide: true,
      }, (error, stdout) => {
        const lines = stdout.split("\n");
        const code = error && (error as { code?: unknown }).code;
        // 1: nothing found. A cut list keeps its whole lines.
        if (!error || code === 1) return resolve(lines.filter(Boolean));
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve(lines.slice(0, -1).filter(Boolean));
        // 2 with something found: a folder this account can't read.
        if (code === 2 && lines.length > 1) return resolve(lines.filter(Boolean));
        reject(error);
      });
    });
  }
  // The last glob that fits decides, so these come after any that includes.
  const excluded = (excludes: string[] = []) => [...excludes, ".git"].flatMap(glob => ["--glob", `!${glob}`]);
  const named = (folder: string, found: string) => path.posix.join(folder, found.replace(/^\.\//, ""));
  const sorted = <T extends { path: string }>(rows: T[]) => rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  async function files(folder: string, args: string[], signal: AbortSignal): Promise<string[]> {
    const at = await within(folder);
    if (!(await stat(at).catch(() => null))?.isDirectory()) return [];
    return (await search(at, ["--files", ...args], signal)).slice(0, MAX_ENTRIES);
  }

  const run: { [K in Call]: (args: z.infer<(typeof calls)[K]>, context: CursorHostCallContext) => Promise<unknown> } = {
    async stat({ path: file }) {
      const info = await stat(await within(file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      });
      return { kind: !info ? "missing" : info.isDirectory() ? "directory" : "file" };
    },
    async read({ path: file }) {
      const bytes = bytesOf(await within(file));
      if (!bytes) throw new Error(`not found: ${file}`);
      const text = bytes.toString("utf8");
      return Buffer.from(text).equals(bytes) ? { text } : { base64: bytes.toString("base64") };
    },
    async write({ path: file, text, base64 }, context) {
      unplanned();
      const target = await within(file), before = bytesOf(target);
      const after = base64 === undefined ? Buffer.from(text ?? "") : Buffer.from(base64, "base64");
      if (before?.equals(after)) return null;
      const readable = !before?.includes(0) && !after.includes(0);
      await agreed(context, {
        kind: "write", path: target, isNewFile: !before,
        diff: readable ? shownChange(file, before?.toString("utf8"), after.toString("utf8")) : `${after.length} bytes, not text`,
      });
      const now = bytesOf(await within(file));
      if (await within(file) !== target || (before ? !now?.equals(before) : now)) throw new Error(CHANGED);
      await mkdir(path.dirname(target), { recursive: true });
      const handle = await open(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | (before ? 0 : fs.constants.O_EXCL) | (fs.constants.O_NOFOLLOW ?? 0), 0o666);
      try {
        await handle.truncate(0);
        await handle.writeFile(after);
      } finally { await handle.close(); }
      return null;
    },
    async delete({ path: file }, context) {
      unplanned();
      // A link is deleted itself, not the file it leads to.
      const named = async () => path.join(await within(path.dirname(path.resolve(cwd, file))), path.basename(file));
      const target = await within(file), at = await named(), before = bytesOf(target);
      if (!before) throw new Error(`not found: ${file}`);
      await agreed(context, { kind: "delete", path: at });
      if (await within(file) !== target || await named() !== at || !bytesOf(target)?.equals(before)) throw new Error(CHANGED);
      await unlink(at);
      return null;
    },
    async list({ path: folder, excludes, limit: most, maxDepth }, { signal }) {
      const rows = new Map<string, { path: string; kind?: "directory" }>();
      for (const found of await files(folder, excluded(excludes), signal)) {
        const parts = found.replace(/^\.\//, "").split("/");
        const cut = maxDepth !== undefined && parts.length > maxDepth;
        const at = named(folder, cut ? parts.slice(0, maxDepth).join("/") : found);
        rows.set(at, { path: at, ...(cut ? { kind: "directory" } : {}) });
      }
      return sorted([...rows.values()]).slice(0, most);
    },
    async glob({ path: folder, pattern, limit: most }, { signal }) {
      const found = await files(folder, ["--glob", `/${pattern.replace(/^\/+/, "")}`, ...excluded()], signal);
      return sorted(found.map(entry => ({ path: named(folder, entry) }))).slice(0, most);
    },
    async grep({ path: at, pattern, glob, excludes, caseInsensitive, maxResults }, { signal }) {
      const real = await within(at), info = await stat(real).catch(() => null);
      if (!info) return [];
      const folder = info.isDirectory();
      const lines = await search(folder ? real : path.dirname(real), ["--json", ...(caseInsensitive ? ["--ignore-case"] : []), ...(glob ? ["--glob", glob] : []), ...excluded(excludes),
        "--regexp", pattern, "--", folder ? "./" : path.basename(real)], signal).catch(error => {
        throw (error as { code?: unknown }).code === 2 ? new Error(`invalid grep pattern: ${pattern}`) : error;
      });
      const rows: { path: string; lineNumber: number; line: string }[] = [];
      for (const line of lines) {
        const { type, data } = JSON.parse(line) as { type: string; data: { path?: { text?: string }; lines?: { text?: string }; line_number?: number } };
        if (type !== "match" || !data.path?.text || !data.line_number || data.lines?.text === undefined) continue;
        rows.push({ path: folder ? named(at, data.path.text) : at, lineNumber: data.line_number, line: data.lines.text.replace(/\r?\n$/, "").slice(0, MAX_LINE) });
      }
      // By file, as the search went through each one; the lines of a file are in order already.
      return sorted(rows).slice(0, maxResults);
    },
    async command({ command, timeout_ms }, context) {
      await agreed(context, { kind: "shell", command, workingDirectory: cwd });
      return runCommand({ command, cwd, env, executionBoundary, timeoutMs: timeout_ms ?? 120_000, signal: context.signal });
    },
  };

  return async (call, args, context) => {
    if (!Object.hasOwn(calls, call)) throw new Error("Not available on this computer.");
    const parsed = calls[call as Call].safeParse(args);
    if (!parsed.success) throw new Error("These arguments aren't complete.");
    return (run[call as Call] as (args: unknown, context: CursorHostCallContext) => Promise<unknown>)(parsed.data, context);
  };
}

/**
 * What a person is shown of a change. Comparing two long files that have
 * little in common takes minutes, and meanwhile this computer would answer
 * nobody, so those are shown as all of the old one out and all of the new in.
 */
function shownChange(file: string, before: string | undefined, after: string): string {
  const from = before === undefined ? "/dev/null" : file, compared = createTwoFilesPatch(from, file, before ?? "", after, undefined, undefined, { timeout: 100 });
  if (compared !== undefined) return compared;
  const lines = (text: string, sign: string) => text ? text.replace(/\n$/, "").split("\n").map(line => sign + line) : [];
  const range = ({ length }: string[]) => length ? `1,${length}` : "0,0";
  const out = lines(before ?? "", "-"), into = lines(after, "+");
  return [`--- ${from}`, `+++ ${file}`, `@@ -${range(out)} +${range(into)} @@`, ...out, ...into, ""].join("\n");
}

/** Keeps the start and the end of what a command prints. */
function output() {
  let start = "", end = "", left = 0;
  return {
    add(text: string) {
      const room = MAX_OUTPUT / 2 - start.length;
      start += text.slice(0, Math.max(0, room));
      end += text.slice(Math.max(0, room));
      if (end.length > MAX_OUTPUT / 2) {
        left += end.length - MAX_OUTPUT / 2;
        end = end.slice(-MAX_OUTPUT / 2);
      }
    },
    text: () => left ? `${start}\n… ${left} characters left out …\n${end}` : start + end,
  };
}

async function runCommand({ command, cwd, env, executionBoundary, timeoutMs, signal }: {
  command: string; cwd: string; env: Record<string, string>; executionBoundary?: PreparedBoundary; timeoutMs: number; signal: AbortSignal;
}): Promise<{ text: string; failed: boolean }> {
  const { CURSOR_API_KEY: _key, CURSOR_RIPGREP_PATH: _search, CURSOR_DATA_DIR: _data, [CURSOR_HOST_QUESTIONS_ENV]: _questions, ...rest } = stripEngineAuthorityEnv(env);
  const shell = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const program = spawnStdioAgent({ command: shell, args: ["-c", command], cwd, env: rest, ...(executionBoundary ? { executionBoundary } : {}) });
  const said = output();
  program.child.stdin?.on("error", () => {}).end();
  const closed = Promise.all([program.child.stdout, program.child.stderr].map(stream => new Promise<void>(resolve => {
    stream?.setEncoding("utf8").on("data", (text: string) => said.add(text)).once("close", resolve);
    if (!stream) resolve();
  })));
  let ended: "timeout" | "stopped" | undefined;
  const end = (why: "timeout" | "stopped") => { ended ??= why; void program.stop().catch(() => {}); };
  const timer = setTimeout(() => end("timeout"), timeoutMs), stopped = () => end("stopped");
  signal.addEventListener("abort", stopped, { once: true });
  if (signal.aborted) stopped();
  try {
    const { code, error } = await program.exited;
    if (error) throw error;
    // What it left running keeps its output open, and ends with it.
    await program.stop();
    await closed;
    return { failed: !!ended || code !== 0,
      text: `${said.text()}\n\n${ended === "timeout" ? `Stopped after ${timeoutMs / 1000} seconds.` : ended ? "Stopped." : `Exit code ${code ?? "unknown"}.`}`.trim() };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stopped);
  }
}
