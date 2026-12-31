import { isCredentialRedirectEnvName, isDangerousEnvName } from "@zeros/protocol";
import { stripEngineAuthorityEnv } from "../agents/adapters/shared/config-isolation";

/** Desktop main couriers the variables its start-up login shell added to the app environment. */
const LOGIN_SHELL_ENV_COURIER = "ZEROS_LOGIN_SHELL_ENV";

// Zeros selects each provider's connection; a shell export must not switch the account or gateway an agent uses.
const PROVIDER_CONNECTION_NAMES = new Set([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY", "CURSOR_API_KEY", "GROK_BUILD_API_KEY",
]);
// The owner's own network setup, which the user Settings layer may also supply.
const NETWORK_NAMES = new Set([
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO",
]);

function zerosOwned(name: string): boolean {
  return isDangerousEnvName(name) || PROVIDER_CONNECTION_NAMES.has(name) ||
    (isCredentialRedirectEnvName(name) && !NETWORK_NAMES.has(name));
}

/** Shell values are the machine owner's own, but Zeros still owns runtime hooks, config roots, provider connections and engine authority. */
export function parseLoginShellEnv(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    if (value.includes("\0") || zerosOwned(name)) continue;
    out[name] = value;
  }
  return stripEngineAuthorityEnv(out);
}

// Captured at import, before the engine spawns anything that inherits process.env.
let captured = parseLoginShellEnv(process.env[LOGIN_SHELL_ENV_COURIER]);
delete process.env[LOGIN_SHELL_ENV_COURIER];

export function replaceLoginShellEnv(variables: object): void {
  captured = parseLoginShellEnv(JSON.stringify(variables));
}

export function loginShellEnv(): Record<string, string> {
  return { ...captured };
}
