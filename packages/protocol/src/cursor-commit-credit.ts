/** Cursor's "Made with Cursor" commit trailer and PR footer. Cursor's SDK
 *  reads them from the CLI config's `attribution` object, and only for runs
 *  that load user settings. A team admin's off wins inside the SDK. */

/** Carries the last confirmed choice to a cloud workspace: "1" or "0". */
export const CURSOR_COMMIT_CREDIT_ENV_VAR = "ZEROS_CURSOR_COMMIT_CREDIT";

const CONFIG_FILE = "cli-config.json";

/** Cursor's own lookup order: CURSOR_CONFIG_DIR, then XDG_CONFIG_HOME/cursor,
 *  then ~/.cursor. */
export function cursorCliConfigPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  join: (...parts: string[]) => string,
): string {
  const configured = env.CURSOR_CONFIG_DIR?.trim();
  if (configured) return join(configured, CONFIG_FILE);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg ? join(xdg, "cursor") : join(home, ".cursor"), CONFIG_FILE);
}

function configObject(text: string | null): Record<string, unknown> {
  if (text === null || !text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new SyntaxError("Cursor's CLI config is not a JSON object.");
  return parsed as Record<string, unknown>;
}

/** On unless the config turns both commit and PR credit off; Cursor's
 *  default is on, as it is for an unreadable file. */
export function cursorCommitCreditEnabled(text: string | null): boolean {
  let attribution: unknown;
  try { attribution = configObject(text).attribution; } catch { return true; }
  if (!attribution || typeof attribution !== "object") return true;
  const { attributeCommitsToAgent, attributePRsToAgent } = attribution as Record<string, unknown>;
  return attributeCommitsToAgent !== false || attributePRsToAgent !== false;
}

/** The config text with both credits set, every other key preserved. Throws
 *  on a file that is not a JSON object rather than replacing it. */
export function withCursorCommitCredit(text: string | null, enabled: boolean): string {
  const config = configObject(text);
  const attribution = config.attribution && typeof config.attribution === "object" && !Array.isArray(config.attribution)
    ? config.attribution as Record<string, unknown> : {};
  return `${JSON.stringify({ ...config, attribution: { ...attribution, attributeCommitsToAgent: enabled, attributePRsToAgent: enabled } }, null, 2)}\n`;
}

/** The env value as a choice, or undefined when the app sent none. */
export function cursorCommitCreditFromEnv(env: Readonly<Record<string, string | undefined>> | undefined): boolean | undefined {
  const value = env?.[CURSOR_COMMIT_CREDIT_ENV_VAR];
  return value === "1" ? true : value === "0" ? false : undefined;
}
