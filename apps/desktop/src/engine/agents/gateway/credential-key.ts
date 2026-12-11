import { canonicalResourceUri } from "./oauth-url";

/** Resource, settings owner and opaque server identity all bind credentials.
 * The old URI-only key remains readable only for an existing user-wide entry. */
export function mcpCredentialKey(id: string | undefined, url?: string, repoRoot?: string): string {
  const resource = url ? canonicalResourceUri(url) : "stdio";
  return !id && !repoRoot ? resource : JSON.stringify(["mcp", repoRoot ?? "user", id ?? resource, resource]);
}

/** This computer servers in zeros.db: credentials follow the account, not the settings file that declared the server. */
export function mcpAccountKey(accountId: string): string {
  return JSON.stringify(["mcp-account", accountId]);
}
