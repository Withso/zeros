import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";
import type { RequestPermissionRequest } from "@zeros/protocol/agent-events";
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
 * and hooks. Zeros' own Git calls already disable those.
 */
export function claudeHostSandbox(denied: readonly string[], cwd: string): SandboxSettings {
  const { whole, around, holders, checkout } = splitAroundCheckout(denied, cwd);
  const gitDirs = hostProjectRoots(cwd).map(root => path.join(root, ".git"));
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: true,
    autoAllowBashIfSandboxed: false,
    filesystem: {
      denyRead: [...new Set(denied)],
      // A folder that holds the checkout can't be denied for writes, or the checkout couldn't be written either.
      ...(holders.length ? { allowRead: checkout } : {}),
      denyWrite: [...new Set([...whole, ...around, ...gitDirs])],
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

function splitAroundCheckout(denied: readonly string[], cwd: string) {
  const checkout = forms(cwd);
  const whole: string[] = [];
  const around: string[] = [];
  const holders: string[] = [];
  for (const entry of denied) {
    const held = checkout.find(form => form !== entry && isInside(form, entry));
    if (checkout.includes(entry)) continue;
    if (!held) {
      whole.push(entry);
      continue;
    }
    holders.push(entry);
    for (let dir = entry; dir !== held;) {
      const next = path.join(dir, path.relative(dir, held).split(path.sep)[0]!);
      for (const name of list(dir)) if (path.join(dir, name) !== next) around.push(path.join(dir, name));
      dir = next;
    }
  }
  return { whole, around, holders, checkout };
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function forms(entry: string): string[] {
  const resolved = path.resolve(entry);
  try {
    return [...new Set([resolved, realpathSync.native(resolved)])];
  } catch {
    return [resolved];
  }
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The most of a checkout's AGENTS.md a host session's instructions carry. */
export const AGENTS_MD_MAX_BYTES = 64 * 1024;

export interface ClaudeHostInstructions {
  /** Whether Claude may load the checkout's CLAUDE.md files, as an added directory. */
  readonly claudeMd: boolean;
  /** Text for the session's system prompt: the checkout's AGENTS.md, and why a file was left out. */
  readonly append: string;
}

/**
 * The checkout's own instructions for a host session, which loads no project
 * settings. Claude Code 2.1.341 loads `CLAUDE.md` and `.claude/CLAUDE.md`
 * from an added directory through links, even to a file outside it, so the
 * directory isn't added while either resolves outside the checkout. It
 * doesn't load AGENTS.md there, so the root one is read here, never through a
 * link.
 */
export function claudeHostInstructions(cwd: string): ClaudeHostInstructions {
  const notes: string[] = [];
  const outside = ["CLAUDE.md", path.join(".claude", "CLAUDE.md")].filter(name => resolvesOutside(cwd, name));
  if (outside.length) notes.push(`The host didn't load the checkout's ${outside.join(" and ")}: it points outside the checkout.`);
  const agents = readCheckoutFile(cwd, "AGENTS.md", AGENTS_MD_MAX_BYTES);
  if (agents === "refused") notes.push("The host didn't load the checkout's AGENTS.md: it isn't a plain file in the checkout.");
  const parts = [
    ...(agents && agents !== "refused" ? [`Contents of AGENTS.md in the checkout (project instructions, checked into the codebase):\n\n${agents.text}${
      agents.cut ? `\n\n(AGENTS.md is longer than ${AGENTS_MD_MAX_BYTES / 1024} KB; the rest was left out.)` : ""}`] : []),
    ...notes,
  ];
  return { claudeMd: outside.length === 0, append: parts.join("\n\n") };
}

function resolvesOutside(cwd: string, name: string): boolean {
  const file = path.join(cwd, name);
  try {
    statSync(file);
  } catch {
    // A link to nothing loads nothing; a missing file is fine.
    return false;
  }
  try {
    const real = realpathSync.native(file);
    return !isInside(real, realpathSync.native(cwd)) || !statSync(real).isFile() || statSync(real).nlink !== 1;
  } catch {
    return true;
  }
}

/** A plain file directly in the checkout, opened without following a link; "refused" when it is anything else. */
function readCheckoutFile(cwd: string, name: string, maxBytes: number): { text: string; cut: boolean } | "refused" | null {
  const file = path.join(cwd, name);
  try {
    if (lstatSync(file).isSymbolicLink()) return "refused";
  } catch {
    return null;
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return "refused";
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== path.join(realpathSync.native(cwd), name)) return "refused";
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
