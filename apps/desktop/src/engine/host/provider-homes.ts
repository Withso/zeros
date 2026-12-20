import { completeAgentSpawnEnv } from "../agents/adapters/shared/config-isolation";

/**
 * The variables that choose where a provider CLI keeps its login: HOME under
 * them all, Claude Code's CLAUDE_CONFIG_DIR, Codex's CODEX_HOME, and the XDG
 * folders OpenCode keeps its store in.
 */
export const PROVIDER_HOME_VARIABLES = Object.freeze([
  "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
] as const);

/**
 * Where a host session's providers keep their logins: these variables as the
 * gateway's session launch resolves them (`completeAgentSpawnEnv`), with any
 * unset or empty one left out. A sign-in writes, and the inventory's status
 * check reads, the logins a session uses.
 */
export function hostProviderHomes(session: Readonly<Record<string, string>> = completeAgentSpawnEnv(undefined)): Record<string, string> {
  const homes: Record<string, string> = {};
  for (const name of PROVIDER_HOME_VARIABLES) {
    const value = session[name];
    if (value) homes[name] = value;
  }
  return homes;
}
