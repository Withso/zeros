import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { CodexPermissionModeId, RequestPermissionRequest } from "@zeros/protocol/agent-events";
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
  const none = (opened: readonly string[]) => outermost(denied, opened, windows).map(entry => [entry, "none"] as const);
  const hidden = none(throughLinks(cwd));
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
    // Only a profile that may write opens the checkout again.
    ...profile(CODEX_HOST_PROFILES.readOnly, none([]), false),
    "-c", `default_permissions=${JSON.stringify(CODEX_HOST_PROFILES.readOnly)}`,
    "-c", `projects=${table(projects.map(root => [root, '{trust_level="untrusted"}'] as const), false)}`,
    ...codexFixedArgs(fixed),
  ];
}

/** Those a session without the profiles needs as well. */
export const codexFixedArgs = (fixed: { values: Record<string, string>; home: string } | null): string[] => fixed ? fixedForCommands(fixed.values, fixed.home) : [];

const throughLinks = (folder: string) => { try { return [folder, realpathSync.native(folder)]; } catch { return [folder]; } };

/**
 * Codex 0.179.0 covers each hidden path on Linux, and can't put a cover into a folder it has covered: every command then
 * fails. What lies in a hidden folder is hidden with it, so only that folder is named. Except in the checkout, where it is
 * `opened` again inside such a folder: what is hidden in there stays named.
 */
function outermost(denied: readonly string[], opened: readonly string[], windows: boolean): string[] {
  const { relative, isAbsolute, sep } = windows ? path.win32 : path.posix;
  const inside = (entry: string, folder: string) => {
    const at = relative(folder, entry);
    return at !== "" && at !== ".." && !at.startsWith(".." + sep) && !isAbsolute(at);
  };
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
