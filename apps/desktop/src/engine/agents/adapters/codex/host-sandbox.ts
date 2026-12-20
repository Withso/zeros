import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { CodexPermissionModeId } from "@zeros/protocol/agent-events";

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
export function codexHostSandboxArgs(denied: readonly string[], cwd: string, platform: NodeJS.Platform = process.platform): string[] {
  const windows = platform === "win32";
  const projects = codexProjectRoots(cwd);
  const hidden = denied.map(entry => [entry, "none"] as const);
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
  ];
}

/** A TOML inline table; JSON string escapes are valid TOML basic strings. A key given twice keeps its first value. */
function table(entries: ReadonlyArray<readonly [string, string]>, quoteValues = true): string {
  const seen = new Map<string, string>();
  for (const [key, value] of entries) if (!seen.has(key)) seen.set(key, value);
  return `{${[...seen].map(([key, value]) => `${JSON.stringify(key)}=${quoteValues ? JSON.stringify(value) : value}`).join(",")}}`;
}

/** The checkout and, for a linked worktree, its main repository: each as given and through links. */
export function codexProjectRoots(cwd: string): string[] {
  const roots = [path.resolve(cwd)];
  try {
    const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(path.join(cwd, ".git"), "utf8"))?.[1];
    if (gitDir) {
      const resolved = path.resolve(cwd, gitDir);
      const common = path.resolve(resolved, readFileSync(path.join(resolved, "commondir"), "utf8").trim());
      roots.push(path.basename(common) === ".git" ? path.dirname(common) : common);
    }
  } catch { /* a plain clone, or no repository: the checkout is its own project root */ }
  return [...new Set(roots.flatMap(root => {
    try {
      return [root, realpathSync.native(root)];
    } catch {
      return [root];
    }
  }))];
}
