import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { CodexPermissionModeId, RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { forms, splitAroundCheckout } from "../shared/around-checkout";
import { hostProjectRoots } from "../shared/host-project-roots";

/**
 * The Codex permission profiles a remote host's sessions run under, in place
 * of Local's sandbox modes. Each reads the whole disk except the host's
 * secrets, which no command can read or write. Codex 0.175.0 keeps those
 * denies even for a command a person lets run outside the sandbox.
 */
export const CODEX_HOST_PROFILES = {
  /**
   * Ask First: writes to the checkout and temp folders, and network. Under a
   * profile, Codex 0.175.0 asks before every command, its own known-safe ones
   * included (host-codex-sandbox.test.ts), unless the person approved a rule.
   */
  ask: "zeros-host-ask",
  /** Modes that run a command without asking: the same writes, no network. */
  sandboxed: "zeros-host",
  /** Read-only, and the default for a thread or turn that names none. */
  readOnly: "zeros-host-read",
} as const;

/** The host profile a mode runs under. Network needs a person's approval of each command, which only Ask First gives. */
export function codexHostProfile(modeId: CodexPermissionModeId): string {
  switch (modeId) {
    case "ask":
      return CODEX_HOST_PROFILES.ask;
    case "read-only":
      return CODEX_HOST_PROFILES.readOnly;
    default:
      return CODEX_HOST_PROFILES.sandboxed;
  }
}

/**
 * `-c` arguments for a host session's `codex app-server`: the three profiles,
 * the read-only one as default, and every project root of the checkout
 * untrusted. Codex then loads no `.codex/` configuration from the checkout,
 * which a controller can edit, even when the host account's own config trusts
 * the repository (a worktree inherits its main repository's trust). Approval
 * policy still comes from each thread and turn. The repository's Git data
 * stays read-only even when it lies in a writable temp folder, as Codex keeps
 * a writable root's own `.git`.
 */
export function codexHostSandboxArgs(denied: readonly string[], cwd: string, platform: NodeJS.Platform = process.platform,
  fixed: { values: Record<string, string>; home: string } | null = null): string[] {
  const windows = platform === "win32";
  const projects = hostProjectRoots(cwd);
  const hidden = codexHostHidden(denied, cwd, platform).map(entry => [entry, "none"] as const);
  const writable = [[":workspace_roots", "write"], [":tmpdir", "write"], ...(windows ? [] : [["/tmp", "write"] as const]),
    ...projects.map(root => [path.join(root, ".git"), "read"] as const)] as const;
  // Codex 0.175.0 takes only absolute paths, so Windows names the root `:root`, its special path for it.
  const root = windows ? ":root" : "/";
  const profile = (id: string, entries: ReadonlyArray<readonly [string, string]>, network: boolean) => [
    "-c", `permissions.${id}.filesystem=${table([[root, "read"], ...entries])}`,
    ...(network ? ["-c", `permissions.${id}.network.enabled=true`] : []),
  ];
  return [
    ...profile(CODEX_HOST_PROFILES.ask, [...hidden, ...writable], true),
    ...profile(CODEX_HOST_PROFILES.sandboxed, [...hidden, ...writable], false),
    ...profile(CODEX_HOST_PROFILES.readOnly, hidden, false),
    "-c", `default_permissions=${JSON.stringify(CODEX_HOST_PROFILES.readOnly)}`,
    "-c", `projects=${table(projects.map(root => [root, '{trust_level="untrusted"}'] as const), false)}`,
    ...codexFixedArgs(fixed),
  ];
}

/** Those a session without the profiles needs as well. */
export const codexFixedArgs = (fixed: { values: Record<string, string>; home: string } | null): string[] => fixed ? fixedForCommands(fixed.values, fixed.home) : [];

/**
 * What a host session's commands can't read or write. A hidden folder that holds the checkout is named entry by entry
 * around it: for a command that runs outside the sandbox, Codex 0.180.0 drops every rule that opens a folder again, and
 * with its checkout hidden Linux starts that command in the home folder. What is made beside the checkout later is
 * missing here until the list is made again. Windows writes these rules into the folders' own access lists, which all
 * sessions share, so there every session names the same folders.
 *
 * On Linux only what exists is named, by where it really lies. One name that leads through a link stops every command.
 * For a name that doesn't exist, Codex puts an empty file or folder there while a command runs outside the sandbox. It
 * stays when that command is stopped, and is then in the way of a login made later.
 *
 * `program` is this session's Codex. On Linux its sandbox starts it once more inside, and with it hidden no command
 * runs. The one that Zeros installs lies in such a folder.
 */
export function codexHostHidden(denied: readonly string[], cwd: string, platform: NodeJS.Platform = process.platform, program?: string): string[] {
  if (platform === "win32") return outermost(denied, forms(cwd), platform);
  const { whole, around } = splitAroundCheckout(program && platform === "linux" ? denied.flatMap(entry => besideProgram(entry, program)) : denied, cwd);
  // Codex refuses every command outside the sandbox when a hidden path is a link. What it leads to is hidden by its own name.
  const named = platform === "linux" ? [...whole, ...around].filter(liesThere) : [...whole, ...around.filter(entry => !isLink(entry))];
  return outermost([...new Set(named)], [], platform);
}

/**
 * A hidden folder with the program in it, named by its other entries. Nothing is named in the one that leads to the program:
 * the locks of an installation come and go in there, and Codex would leave an empty file for one that is gone.
 */
function besideProgram(entry: string, program: string): string[] {
  const form = forms(program).find(form => insideOn("linux")(form, entry));
  return form ? splitAroundCheckout([entry], path.join(entry, path.relative(entry, form).split(path.sep)[0]!)).around : [entry];
}

/** Whether a list made `before` still does for what is to hide `now`. On Linux it also names nothing that is gone. */
export function codexStillHides(before: readonly string[], now: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  return codexHides(before, now, platform) && (platform !== "linux" || codexHides(now, before, platform));
}

/** Whether `hidden` covers all of `entries`. */
export function codexHides(hidden: readonly string[], entries: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  const inside = insideOn(platform);
  return entries.every(entry => hidden.some(folder => folder === entry || inside(entry, folder)));
}

/** Whether something is at this very path, with no link on the way. What this account can't look at counts as there. */
const liesThere = (entry: string) => {
  try { return realpathSync.native(entry) === entry; }
  catch (error) { return !/^(ENOENT|ENOTDIR|ELOOP)$/.test((error as NodeJS.ErrnoException).code ?? ""); }
};

const isLink = (entry: string) => { try { return lstatSync(entry).isSymbolicLink(); } catch { return false; } };

const insideOn = (platform: NodeJS.Platform) => {
  const { relative, isAbsolute, sep } = platform === "win32" ? path.win32 : path.posix;
  return (entry: string, folder: string) => {
    const at = relative(folder, entry);
    return at !== "" && at !== ".." && !at.startsWith(".." + sep) && !isAbsolute(at);
  };
};

/**
 * Codex 0.179.0 covers each hidden path on Linux, and can't put a cover into a folder it has covered: every command then
 * fails. What lies in a hidden folder is hidden with it, so only that folder is named. Except in the checkout, where it is
 * `opened` again inside such a folder: what is hidden in there stays named.
 */
function outermost(denied: readonly string[], opened: readonly string[], platform: NodeJS.Platform): string[] {
  const inside = insideOn(platform);
  return denied.filter(entry => !denied.some(folder => inside(entry, folder) && !opened.some(root => inside(root, folder) && inside(entry, root))));
}

/**
 * Variables every command must have, whatever this account's own Codex settings say: they can drop variables, and a
 * login shell can set them again. What those settings keep from commands stays kept. A list of the only names a command
 * may have is applied last and would drop these too, so Codex's own short list of harmless names stands in for it.
 */
function fixedForCommands(values: Record<string, string>, home: string): string[] {
  let onlyNamed = false;
  try { onlyNamed = /\binclude_only\b/.test(readFileSync(path.join(home, "config.toml"), "utf8")); } catch { /* No settings. */ }
  return ["-c", `shell_environment_policy.set=${table(Object.entries(values))}`, "-c", "shell_environment_policy.experimental_use_profile=false", "-c", "allow_login_shell=false",
    ...(onlyNamed ? ["-c", 'shell_environment_policy.inherit="core"', "-c", "shell_environment_policy.include_only=[]"] : [])];
}

/** A TOML inline table; JSON string escapes are valid TOML basic strings. A key given twice keeps its first value. */
function table(entries: ReadonlyArray<readonly [string, string]>, quoteValues = true): string {
  const seen = new Map<string, string>();
  for (const [key, value] of entries) if (!seen.has(key)) seen.set(key, value);
  return `{${[...seen].map(([key, value]) => `${JSON.stringify(key)}=${quoteValues ? JSON.stringify(value) : value}`).join(",")}}`;
}

/** The approval fields with which Codex asks to widen its sandbox for one action. */
const EXPANSIONS = ["networkApprovalContext", "additionalPermissions", "grantRoot", "permissions"] as const;

/**
 * Whether a Codex approval asks to run outside its sandbox: with network,
 * more paths or a root, or as a command escalation, which Codex 0.175.0 marks
 * only by the agent's stated reason. On a host, hidden paths stay hidden even
 * then.
 */
export function codexRunsOutsideSandbox(request: Pick<RequestPermissionRequest, "toolCall">): boolean {
  const input = request.toolCall.rawInput;
  if (!input || typeof input !== "object") return false;
  const fields = input as Record<string, unknown>;
  return EXPANSIONS.some(name => fields[name] != null) || (typeof fields.command === "string" && typeof fields.reason === "string" && fields.reason.length > 0);
}
