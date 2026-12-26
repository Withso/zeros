import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";
import type { RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { forms, splitAroundCheckout } from "../shared/around-checkout";
import { hostProjectRoots } from "../shared/host-project-roots";

/** Whether Claude Code's own sandbox can run a host session's commands, and why not. */
export type ClaudeHostSandboxStatus = { readonly available: true } | { readonly available: false; readonly reason: string };

/** The tools whose commands Claude Code 2.1.341 runs in its sandbox, and may retry outside it. */
const SANDBOXED_TOOLS = /^(Bash|PowerShell)$/;

/**
 * Whether a permission request asks to run a command outside Claude's
 * sandbox: Claude marks such a retry with `dangerouslyDisableSandbox`.
 */
export function claudeRunsOutsideSandbox(request: Pick<RequestPermissionRequest, "toolCall">): boolean {
  const input = request.toolCall.rawInput as { dangerouslyDisableSandbox?: unknown } | null | undefined;
  return SANDBOXED_TOOLS.test(request.toolCall.title ?? "") && input?.dangerouslyDisableSandbox === true;
}

/** The same marker on the tool call Claude's permission callback receives. */
export function claudeToolRunsOutsideSandbox(toolName: string, input: Record<string, unknown>): boolean {
  return SANDBOXED_TOOLS.test(toolName) && input.dangerouslyDisableSandbox === true;
}

/**
 * Claude's `sandbox` option for a host session. Commands read the whole disk
 * except the host's hidden paths, and write only the checkout and temp
 * folders. Every command still asks first, and a retry outside the sandbox
 * asks again. No command may write any project root's Git data: in a linked
 * worktree Claude would otherwise let commands move every workspace's refs,
 * and in a clone a written `.git/commondir` would point plain `git`, run later
 * on the host account outside any sandbox, at another repository's config
 * and hooks. Zeros' own Git calls already disable those. `shown` stays
 * readable inside the hidden paths, but not writable.
 */
export function claudeHostSandbox(denied: readonly string[], cwd: string, shown: readonly string[] = []): SandboxSettings {
  const { whole, around, holders, checkout } = splitAroundCheckout(denied, cwd);
  const gitDirs = hostProjectRoots(cwd).map(root => path.join(root, ".git"));
  const readable = [...(holders.length ? checkout : []), ...shown.flatMap(forms)];
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: true,
    autoAllowBashIfSandboxed: false,
    filesystem: {
      denyRead: [...new Set(denied)],
      // A folder that holds the checkout can't be denied for writes, or the checkout couldn't be written either.
      ...(readable.length ? { allowRead: readable } : {}),
      denyWrite: [...new Set([...whole, ...around, ...shown.flatMap(forms), ...gitDirs])],
    },
  };
}

/**
 * `Read` and `Edit` deny rules for Claude's own file tools, which run outside
 * its sandbox. Rules can't make an exception, so a hidden folder that holds
 * the checkout is denied entry by entry around it.
 */
export function claudeHostDenyRules(denied: readonly string[], cwd: string, platform: NodeJS.Platform = process.platform): string[] {
  const { whole, around } = splitAroundCheckout(denied, cwd);
  return [...new Set([...whole, ...around].flatMap(entry => {
    const rule = rulePath(entry, platform);
    return ["Read", "Edit"].flatMap(tool => [`${tool}(${rule})`, `${tool}(${rule}/**)`]);
  }))];
}

/** An absolute path as a permission rule names it: `//` then the path, with Windows drives as `/c/...`, and glob characters escaped. */
function rulePath(entry: string, platform: NodeJS.Platform): string {
  const posix = platform === "win32"
    ? entry.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    : entry;
  return `/${posix.replace(/[\\*?[\]{}()]/g, "\\$&")}`;
}

/** Claude's file tools that write the path they're given, and the field that names it. */
const WRITE_TOOLS: Readonly<Record<string, string>> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };

/** The `PreToolUse` matcher for those tools. */
export const CLAUDE_WRITE_TOOLS_MATCHER = `^(${Object.keys(WRITE_TOOLS).join("|")})$`;

/**
 * Why a host refuses one of Claude's file writes, or null. Deny rules name
 * only entries that exist when the session starts, and a hidden folder that
 * holds the checkout can't be denied as a whole, so a write could otherwise
 * make a new file there. The target is followed through links, junctions and
 * 8.3 names to where it would land; a path the host can't follow, or one that
 * isn't on a Windows drive once followed, such as an admin share, is refused.
 */
export function claudeHostWriteRefusal(toolName: string, input: Record<string, unknown>, denied: readonly string[], cwd: string): string | null {
  const field = WRITE_TOOLS[toolName];
  if (!field) return null;
  const refusal = `Claude can't use ${toolName} there: that folder belongs to the host.`;
  const named = input[field];
  if (typeof named !== "string" || !named) return refusal;
  const target = landing(path.resolve(cwd, named));
  if (target === null || (process.platform === "win32" && !/^[A-Za-z]:\\/.test(target))) return refusal;
  const checkouts = [...new Set([path.resolve(cwd), landing(path.resolve(cwd)) ?? path.resolve(cwd)])];
  for (const entry of denied) {
    for (const hidden of new Set([path.resolve(entry), landing(path.resolve(entry)) ?? path.resolve(entry)])) {
      if (!within(target, hidden)) continue;
      if (!checkouts.some(checkout => within(checkout, hidden) && within(target, checkout))) return refusal;
    }
  }
  return null;
}

/** Claude's tools a host session never offers, to the session or its subagents. The hook below refuses the first two as well;
 * with the others Claude would go on by itself once its turn is over, which reaches nobody here (`CLAUDE_HOST_ENV`). */
export const CLAUDE_HOST_DISALLOWED_TOOLS: readonly string[] = ["EnterWorktree", "ExitWorktree",
  "Workflow", "Monitor", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList"];

/**
 * What Claude leaves to its background starts it again when it ends. On a host nobody's rights stand behind such a turn, so what
 * it asks for is refused and what it says is dropped: the person waits for a report that never comes. By itself it puts
 * subagents there, and each command after two minutes. So here all of that ends before its answer, and a command may take long.
 */
export const CLAUDE_HOST_ENV = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", BASH_DEFAULT_TIMEOUT_MS: String(10 * 60_000), BASH_MAX_TIMEOUT_MS: String(12 * 60 * 60_000) } as const;

/** The same, for Claude itself: it says what it can't do instead of promising it. */
export const CLAUDE_HOST_TURN_RULE = "Your turn on this computer ends with your answer, and nothing starts you again after it. So commands and " +
  "subagents run to their end before you answer; give a long command a `timeout` that is long enough. Never promise to report later. What has to " +
  "keep running after your answer, such as a development server, the user starts in the workspace's terminal or with Run.";

/** The `PreToolUse` matcher for Claude's tools that can take a session out of its checkout. */
export const CLAUDE_CHECKOUT_TOOLS_MATCHER = "^(EnterWorktree|ExitWorktree|Agent)$";

/**
 * Why a host refuses a tool that would take a session out of its checkout, or
 * null. Claude Code 2.1.341 runs `git worktree add` from its own process,
 * outside the sandbox and without asking, for EnterWorktree with a name and
 * for a subagent with worktree isolation: that writes the repository's Git
 * data and a folder beside its main checkout, in the host's profile, and moves
 * the session there. EnterWorktree with a path moves the session into another
 * checkout, and remote isolation runs a subagent off the host.
 */
export function claudeHostCheckoutRefusal(toolName: string, input: Record<string, unknown>): string | null {
  const reason = "a host session works only in its own checkout.";
  if (toolName === "EnterWorktree" || toolName === "ExitWorktree") return `Claude can't use ${toolName} on a host: ${reason}`;
  if (toolName !== "Agent" || input.isolation === undefined) return null;
  const named = typeof input.isolation === "string" && /^[\w-]{1,32}$/.test(input.isolation) ? input.isolation : "that";
  return `Claude can't start a subagent with ${named} isolation on a host: ${reason}`;
}

/** Claude's file tools that read the path they're given, and the field that names it. */
const READ_TOOLS: Readonly<Record<string, string>> = { Read: "file_path", Grep: "path", Glob: "path" };

/** The `PreToolUse` matcher for those tools. */
export const CLAUDE_READ_TOOLS_MATCHER = `^(${Object.keys(READ_TOOLS).join("|")})$`;

/**
 * A read tool's input with its path named where it leads, or why the host
 * refuses it; null when it already does or names none. Claude Code 2.1.341
 * matches its deny rules against the spelling it's given, which on Windows
 * can be an 8.3 short name no rule names; rules apply to a rewritten input
 * again. A path the host can't follow is refused.
 */
export function claudeHostReadPath(toolName: string, input: Record<string, unknown>, cwd: string):
  { input: Record<string, unknown> } | { refusal: string } | null {
  const field = READ_TOOLS[toolName];
  if (!field || input[field] === undefined) return null;
  const named = input[field];
  const refusal = { refusal: `Claude can't use ${toolName} there: the host couldn't tell where that path leads.` };
  if (typeof named !== "string" || !named) return refusal;
  const resolved = path.resolve(cwd, named);
  const target = landing(resolved);
  if (target === null) return refusal;
  return target === resolved ? null : { input: { ...input, [field]: target } };
}

/** Claude's tools that act on nothing by themselves; a subagent's own calls ask. */
const HARMLESS_TOOLS = /^(Agent|AskUserQuestion|EnterPlanMode|ExitPlanMode|Task(Create|Get|List|Output|Stop|Update)?|TodoWrite|ToolSearch)$/;

/**
 * Whether a tool asks first on a host where Claude has no sandbox: every one
 * does, also one the host doesn't know, except those that act on nothing and
 * a read or search of the checkout.
 * `plans`: where Claude keeps its plans, while it plans. Whether a session writes one there is left to Claude's own rule,
 * which lets it write its own and asks for each other one.
 */
export function claudeHostAsksUnsandboxed(toolName: string, input: Record<string, unknown>, cwd: string, plans: string | null = null): boolean {
  if (HARMLESS_TOOLS.test(toolName) || (plans && writesPlan(toolName, input, plans))) return false;
  const field = READ_TOOLS[toolName];
  if (!field) return true;
  const named = input[field] ?? cwd;
  // Claude expands `~`, trims a path and takes a Glob pattern that leads elsewhere, so these can name another file than here.
  const plain = (name: unknown): name is string => typeof name === "string" && name === name.trim() && !name.startsWith("~");
  if (toolName === "Glob" && !(plain(input.pattern) && !path.isAbsolute(input.pattern) && !/\.\.|:/.test(input.pattern))) return true;
  const target = plain(named) ? landing(path.resolve(cwd, named)) : null;
  const checkout = landing(path.resolve(cwd));
  return target === null || checkout === null || !within(target, checkout);
}

/** A change to one file directly in the folder of Claude's plans, and nowhere else through a link or `..`. */
function writesPlan(toolName: string, input: Record<string, unknown>, plans: string): boolean {
  const named = WRITE_TOOLS[toolName] === "file_path" ? input.file_path : null;
  if (typeof named !== "string" || !path.isAbsolute(named) || path.extname(named) !== ".md") return false;
  const target = landing(named), folder = landing(plans);
  return target !== null && folder !== null && path.dirname(target) === folder && path.basename(target) === path.basename(named);
}

/** Where a path lands once its existing part is followed; null when a link on the way can't be followed. */
function landing(at: string): string | null {
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(at), ...rest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    try {
      // It exists but leads nowhere: a link to something that doesn't exist yet.
      lstatSync(at);
      return null;
    } catch { /* missing: follow its parent */ }
    const parent = path.dirname(at);
    if (parent === at) return null;
    rest.unshift(path.basename(at));
    at = parent;
  }
}

/** Where in a folder a file would land, through links. Null: outside of it, or it can't be followed. */
export function landsIn(file: string, folder: string): string | null {
  const target = landing(path.resolve(folder, file)), root = landing(path.resolve(folder));
  return target && root && within(target, root) ? path.relative(root, target) : null;
}

/** Windows and macOS compare names without case. */
function within(child: string, parent: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const relative = fold ? path.relative(parent.toLowerCase(), child.toLowerCase()) : path.relative(parent, child);
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
}

/** The most of each checkout instruction file a host session carries. */
export const INSTRUCTION_FILE_MAX_BYTES = 64 * 1024;

/** The checkout files a host session's system prompt carries, in order. */
const INSTRUCTION_FILES = ["CLAUDE.md", path.join(".claude", "CLAUDE.md"), "AGENTS.md"];

/**
 * The checkout's own instructions for a host session, which loads no project
 * settings: its root `CLAUDE.md`, `.claude/CLAUDE.md` and `AGENTS.md`, as
 * text for the system prompt, with a note for each file left out. Claude
 * Code's own loader would read more of the checkout in Claude's process,
 * outside its sandbox and the file-tool rules (rules folders and `@` imports
 * among them), so the host reads these files itself, never through a link,
 * and expands nothing in them.
 */
export function claudeHostInstructions(cwd: string): string {
  return INSTRUCTION_FILES.flatMap(name => {
    const file = readCheckoutFile(cwd, name, INSTRUCTION_FILE_MAX_BYTES);
    if (file === null) return [];
    if (file === "refused") return [`The host didn't load the checkout's ${name}: it isn't a plain file in the checkout.`];
    return [`Contents of ${name} in the checkout (project instructions, checked into the codebase):\n\n${file.text}${
      file.cut ? `\n\n(${name} is longer than ${INSTRUCTION_FILE_MAX_BYTES / 1024} KB; the rest was left out.)` : ""}`];
  }).join("\n\n");
}

/** A plain file directly in the checkout, opened without following a link; "refused" when it is anything else. */
function readCheckoutFile(cwd: string, name: string, maxBytes: number): { text: string; cut: boolean } | "refused" | null {
  const file = path.join(cwd, name);
  let fd: number;
  try {
    // Refuses a link on macOS and Linux (ELOOP); Windows has no O_NOFOLLOW, so the checks below refuse one there.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "refused";
  }
  try {
    const stat = fstatSync(fd);
    const expected = path.join(realpathSync.native(cwd), name);
    const named = statSync(expected);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== expected ||
        named.ino !== stat.ino || named.dev !== stat.dev) return "refused";
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length;) {
      read = readSync(fd, bytes, length, bytes.length - length, length);
      length += read;
    }
    const cut = length > maxBytes;
    // A cut can split a character: drop the partial one.
    const text = bytes.subarray(0, Math.min(length, maxBytes)).toString("utf8").replace(/\uFFFD+$/, "");
    return { text, cut };
  } catch {
    return "refused";
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether Claude Code's sandbox works for this CLI here, from its own
 * `sandbox status` with the sandbox turned on. Its `available` field is about
 * the Windows install, so macOS and Linux read `supported` and
 * `unavailableReason`; Windows needs the install too. On Linux, bubblewrap
 * must also be able to start a sandbox: a nested container or AppArmor can
 * refuse what the status call can't see. Each CLI and PATH is checked once
 * per process.
 */
export function claudeHostSandboxStatus(cli: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Promise<ClaudeHostSandboxStatus> {
  const key = [cli, env.PATH ?? "", platform].join("\0");
  let status = checked.get(key);
  if (!status) {
    status = check(cli, env, platform);
    checked.set(key, status);
  }
  return status;
}

const checked = new Map<string, Promise<ClaudeHostSandboxStatus>>();

async function check(cli: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<ClaudeHostSandboxStatus> {
  const status = await run(cli, ["--settings", JSON.stringify({ sandbox: { enabled: true } }), "sandbox", "status"], env);
  const parsed = status.ok ? claudeSandboxStatusFromJson(status.output, platform) : unavailable("Claude Code couldn't report its sandbox.");
  if (!parsed.available || platform !== "linux") return parsed;
  const probe = await run("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--unshare-net", "--die-with-parent", "--", "true"],
    { PATH: env.PATH ?? "" });
  return probe.ok ? parsed : unavailable("bubblewrap can't start a sandbox here (for example in a container, or under AppArmor's user namespace limit).");
}

/** Reads Claude Code's `sandbox status` line. */
export function claudeSandboxStatusFromJson(output: string, platform: NodeJS.Platform): ClaudeHostSandboxStatus {
  const line = output.trim().split("\n").at(-1) ?? "";
  let status: { supported?: unknown; enabled?: unknown; unavailableReason?: unknown; available?: unknown; reasons?: unknown };
  try {
    status = JSON.parse(line);
  } catch {
    return unavailable("Claude Code couldn't report its sandbox.");
  }
  if (typeof status.unavailableReason === "string" && status.unavailableReason) return unavailable(status.unavailableReason);
  if (status.supported !== true) return unavailable("Claude Code's sandbox isn't supported here.");
  if (platform === "win32" && status.available !== true) {
    const reasons = Array.isArray(status.reasons) ? status.reasons.filter(reason => typeof reason === "string") : [];
    return unavailable(reasons.join(" ") || "Claude Code's Windows sandbox isn't installed.");
  }
  if (status.enabled !== true) return unavailable("Claude Code's settings keep its sandbox off.");
  return { available: true };
}

function unavailable(reason: string): ClaudeHostSandboxStatus {
  return { available: false, reason: reason.slice(0, 500) };
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => {
    execFile(file, args, { env, timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) =>
      resolve({ ok: !error, output: String(stdout) }));
  });
}
