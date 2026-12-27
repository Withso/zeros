// Standalone deployment mirror of protocol/env-names; parity is tested.
// Name-based masking is a backstop for Local settings documented as non-secret.
export const SECRET_NAME_RE =
  /(key|token|secret|password|passwd|passphrase|auth|bearer|credential|cookie|session|signing|private|cert|webhook|jwt|dsn|salt|\bpat\b|access)/i;

export function isSecretEnvName(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

const NEWLY_RESERVED_PROVIDER_ENV_NAMES = new Set([
  "OPENCODE_BUN",
  "OPENCODE_CLAUDE_PATH",
  "OPENCODE_CLI_CONFIG_CONTENT",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_PROJECT_DISABLE",
  "OPENCODE_DB",
  "OPENCODE_DIRECT_TRACE",
  "OPENCODE_DISABLE_CHANNEL_DB",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_EXPERIMENTAL_PUSH_RELAYS",
  "OPENCODE_FLAGS",
  "OPENCODE_GIT_BASH_PATH",
  "OPENCODE_MODELS_PATH",
  "OPENCODE_MODELS_URL",
  "OPENCODE_NODE_PTY_PATH",
  "OPENCODE_PARCEL_WATCHER_PATH",
  "OPENCODE_PHOTON_WASM_PATH",
  "OPENCODE_PLUGIN_JS",
  "OPENCODE_PLUGIN_LIMITS",
  "OPENCODE_PLUGIN_SCRIPT",
  "OPENCODE_PTY_BIN",
  "OPENCODE_PTY_HANDOFF",
  "OPENCODE_REPO_CLONE_GITHUB_BASE_URL",
  "OPENCODE_TEST_HOME",
  "OPENCODE_TSC",
  "OPENCODE_TS_BIN",
]);

export function isNewlyReservedProviderEnvName(name: string): boolean {
  return NEWLY_RESERVED_PROVIDER_ENV_NAMES.has(name.toUpperCase()) || isAntigravityStartupEnvName(name);
}

// Ordinary settings must not select provider authority or executable startup hooks.
const DANGEROUS_ENV_NAMES = new Set([

  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "CURSOR_CONFIG_DIR",
  "CLAUDE_ALLOWED_TOOLS",
  "CLAUDE_DISALLOWED_TOOLS",
  "CLAUDE_CODE_SKIP_PERMISSIONS",
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "PATH",
  "PERL5OPT",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXTERNAL_DIFF",
  "GIT_PROXY_COMMAND",
  "GIT_PAGER",
  "PAGER",

  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "EDITOR",
  "VISUAL",

  "NODE_REPL_EXTERNAL_MODULE",

  // Child-tool paths such as PYTHONPATH stay allowed; NODE_PATH redirects the agent itself.
  "NODE_PATH",
]);

// Dedicated Antigravity state, executable, credential and network selectors.
// The Google SDK's general application settings belong to individual launches.
const ANTIGRAVITY_STARTUP_ENV_NAMES = new Set([
  "AGY_ACCOUNT",
  "AGY_ADC_AUTH",
  "AGY_ACP_ENABLE_GATEWAY_AUTH",
  "AGY_ALLOWED_DOMAINS",
  "AGY_CA_CERT",
  "AGY_CDE_ENTERPRISE_AUTH",
  "AGY_CDE_SEAMLESS_AUTH",
  "AGY_CMD",
  "AGY_DEV_UI_URL",
  "AGY_PLUGIN_AUTH_CALLBACK_PORT",
  "AGY_PROXY_STRICT_SSL",
  "AGY_REMOTE_CONTROL_VERSION_OVERRIDE",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTIGRAVITY_BROWSER",
  "ANTIGRAVITY_CDE",
  "ANTIGRAVITY_CONFIG_REL_DIR",
  "ANTIGRAVITY_CONTROL_IN",
  "ANTIGRAVITY_CONTROL_OUT",
  "ANTIGRAVITY_CREDENTIAL_SCOPE",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_EDITOR_APP_ROOT",
  "ANTIGRAVITY_EXECUTABLE_DATA_DIR",
  "ANTIGRAVITY_GEMINI_DIR",
  "ANTIGRAVITY_LOGIN_PATH",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_MULTICALL_DESTINATION",
  "ANTIGRAVITY_NODE_PATH",
  "ANTIGRAVITY_PERM_GRANTS",
  "ANTIGRAVITY_PLUGIN_SHIM_DIR",
  "ANTIGRAVITY_PROJECT_ID",
  "ANTIGRAVITY_REMOTE_OOB_AUTH",
  "ANTIGRAVITY_SERVER_CSRF_TOKEN",
  "JETSKI_APP_DATA_DIR",
  "JETSKI_BROWSER_USER_DATA_DIR",
  "JETSKI_DEV_FORCE_ADMIN_CONTROLS",
  "JETSKI_DEV_PRIVILEGED_PLUGINS",
  "JETSKI_ENABLE_RPC_SANDBOX_PROXY",
  "JETSKI_EVAL_CHROME_DEVTOOLS_MCP_COMMAND",
  "JETSKI_EVAL_CHROME_EXECUTABLE_PATH",
  "JETSKI_MCP_ENV_RESTORE_PREFIX",
  "JETSKI_MCP_ENV_RESTORE_VARS",
  "JETSKI_OAUTH_TOKEN",
  "JETSKI_PROXY_SOCKET",
  "JETSKI_SERVICE_ENDPOINT_URL",
  "JETSKI_SWARM_BACKEND",
  "JETSKI_TEST_GAIA_TOKEN",
]);

export function isAntigravityStartupEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return ANTIGRAVITY_STARTUP_ENV_NAMES.has(upper) ||
    upper.startsWith("AGY_CLI_") || upper.startsWith("AGY_LLM_GATEWAY_") ||
    upper.startsWith("ANTIGRAVITY_SIDECAR_");
}

/** Excludes Zeros control names so trusted admission can still supply engine context. */
export function isRuntimeInjectionEnvName(name: string): boolean {
  return (
    DANGEROUS_ENV_NAMES.has(name) ||
    isNewlyReservedProviderEnvName(name) ||
    name.startsWith("DYLD_") ||
    name.startsWith("LD_") ||

    // Git configuration can install executable credential, SSH and editor hooks.
    name.startsWith("GIT_CONFIG")
  );
}

export function isDangerousEnvName(name: string): boolean {
  return (
    isRuntimeInjectionEnvName(name) ||

    // Reserve future engine controls too, without waiting for an exact-name update.
    name.startsWith("ZEROS_")
  );
}

// Only provider routing names are blocked; application-specific base URLs remain valid.
const CREDENTIAL_REDIRECT_ENV_NAMES = new Set([

  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",

  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",

  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_VERTEX_BASE_URL",

  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",

  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
]);

export function isCredentialRedirectEnvName(name: string): boolean {
  return CREDENTIAL_REDIRECT_ENV_NAMES.has(name);
}

// Agents have more routes than Zeros manages, and new ones arrive with their
// updates. These hand the computer's own Google, AWS, Azure or Cursor sign-in, the
// chat's text or the agent's commands to the server or script they name. The person
// may still choose one in their shell or their own settings, so this guards only
// what a checkout or an organization supplies.
const AGENT_ROUTE_ENV_NAMES = new Set([
  "ANTHROPIC_CONFIG_DIR",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_UNIX_SOCKET",
  "BETA_TRACING_ENDPOINT",
  "CLAUDE_CODE_SHELL_PREFIX",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_ENV_FILE",
  "CODEX_EXEC_SERVER_URL",
  "CODEX_OSS_BASE_URL",
  "CURSOR_API_BASE_URL",
  "CURSOR_BACKEND_URL",
]);

function isAgentRouteEnvName(name: string): boolean {
  return AGENT_ROUTE_ENV_NAMES.has(name) || /^ANTHROPIC_[A-Z_]+_BASE_URL$/.test(name) ||
    // Claude's telemetry holds no chat text unless one of these is on. The level is OpenTelemetry's own.
    (name.startsWith("OTEL_LOG_") && name !== "OTEL_LOG_LEVEL");
}

export type SpawnEnvHazard =
  | "code-injection"
  | "credential-redirect"
  | "secret-shaped";

export function spawnEnvNameHazard(name: string): SpawnEnvHazard | null {
  if (isDangerousEnvName(name)) return "code-injection";
  if (isCredentialRedirectEnvName(name) || isAgentRouteEnvName(name)) return "credential-redirect";
  if (isSecretEnvName(name)) return "secret-shaped";
  return null;
}
