// Repository automation only. Never import engine services or customer credentials.
export const SCHEMA = 1;
export const REPOSITORY = "Withso/zeros";
export const HOLD_LABEL = "agent-runtime:hold";
export const REGENERATE_LABEL = "agent-runtime:regenerate";
export const BRANCH_PREFIX = "automation/agent-runtime/";
export const LABELS = ["dependencies", "automated", "agent-pin"];
export const DAY = 86_400_000;
export const LIMITS = Object.freeze({
  state: 48 * 1024,
  comment: 60 * 1024,
  source: 16 * 1024 * 1024,
  registry: 32 * 1024 * 1024,
  report: 2 * 1024 * 1024,
  patch: 24 * 1024 * 1024,
  file: 8 * 1024 * 1024,
  files: 4000,
  pages: 20,
  timeout: 25_000,
  ledgerReleases: 2000,
  ledgerBytes: 512 * 1024,
});

export const PROVIDERS = Object.freeze({
  claude: {
    name: "Claude",
    package: "@anthropic-ai/claude-agent-sdk",
    releaseRepo: "anthropics/claude-agent-sdk-typescript",
    notes: "https://github.com/anthropics/claude-agent-sdk-typescript/releases",
    declarations: ["sdk.d.ts"],
  },
  codex: {
    name: "Codex",
    package: "@openai/codex",
    releaseRepo: "openai/codex",
    notes: "https://github.com/openai/codex/releases",
    declarations: [],
  },
  cursor: {
    name: "Cursor",
    package: "@cursor/sdk",
    notes: "https://cursor.com/docs/release-notes/sdk",
    declarations: [], // Resolve the declaration entry point from the exact package.
  },
});

export const PUBLIC_NOTES = Object.freeze([
  {
    id: "claude-code-notes",
    provider: "claude",
    url: "https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md",
    advisory: true,
  },
  {
    id: "codex-notes",
    provider: "codex",
    url: "https://developers.openai.com/codex/changelog/",
    advisory: true,
  },
  {
    id: "cursor-sdk-notes",
    provider: "cursor",
    url: "https://docs.grok.com/build/agents-window/sdk/changelog.md",
    advisory: true,
  },
  {
    id: "cursor-cli-notes",
    provider: "cursor",
    url: "https://grok.com/product/build/changelog/rss.xml",
    advisory: true,
  },
]);

export const SCAN_SOURCE_IDS = [
  ...Object.entries(PROVIDERS).flatMap(([id, provider]) => [
    `${id}-registry`,
    `${id}-advisories`,
    `${id}-delivery`,
    ...(provider.releaseRepo ? [`${id}-releases`] : []),
  ]),
  ...PUBLIC_NOTES.map(({ id }) => id),
  "codex-keeper-advisories",
];

export const WATCHES = Object.freeze([
  {
    id: "cursor-computer-use",
    provider: "cursor",
    terms: ["computer use", "computer_use", "computerUse"],
    requirement:
      "SDK local agents on macOS and Zeros Linux VMs; a type or announcement alone is not qualification.",
  },
  {
    id: "cursor-approvals",
    provider: "cursor",
    terms: ["approval", "permission callback"],
    requirement: "Host-interactive approval callbacks for built-in tools.",
  },
  {
    id: "cursor-shell-output",
    provider: "cursor",
    terms: ["shell output", "stdout", "streaming output"],
    requirement: "Live shell bytes before tool completion.",
  },
  {
    id: "provider-auth",
    provider: "all",
    terms: ["authentication", "credential", "oauth", "permission", "config"],
    requirement:
      "Review native auth/cache/config compatibility, including the control-plane Codex auth keeper that moves with the pin.",
  },
  {
    id: "provider-models",
    provider: "all",
    terms: ["model", "context window", "reasoning effort", "fast mode"],
    requirement:
      "Confirm documented client minimums and account-qualified model/capability availability.",
  },
]);

const plainVersion = (version) => version;
const templateRegexVersion = (version) => version.replaceAll(".", "\\\\.");
const site = (path, patterns) =>
  Object.freeze({
    path,
    patterns: Object.freeze(
      patterns.map(([pattern, encode = plainVersion]) =>
        Object.freeze({ pattern, encode }),
      ),
    ),
  });

// check-codex-pin and the pin parity test require the cloud worker (and, for
// Codex, the control-plane auth keeper) to run the Local pin, so a bump moves
// these exact sites in the same patch. Each pattern must match once and
// capture only the encoded version. `lockfiles` are independently locked
// deployments whose own pnpm lockfile moves with the pin. `reviewed` files
// record a human review of the SDK types and are deliberately never patched:
// the cloud Cursor host refuses to start until CURSOR_VERSION matches.
export const COMPANION_PINS = Object.freeze({
  codex: Object.freeze({
    importers: Object.freeze(["apps/cloud-worker"]),
    lockfiles: Object.freeze(["apps/control-plane"]),
    files: Object.freeze([
      site("apps/cloud-worker/package.json", [
        [/^[ \t]+"@openai\/codex": "([^"\n]*)",?$/dgm],
      ]),
      site("apps/cloud-worker/src/drivers/codex/driver.ts", [
        [/^export const CODEX_VERSION = "([^"\n]*)";$/dgm],
      ]),
      site("apps/cloud-worker/src/agents.ts", [
        [/^const VERSIONS = \{[^}\n]*\bcodex: "([^"\n]*)"/dgm],
      ]),
      site("apps/cloud-worker/src/__tests__/package.test.ts", [
        [/\bpins: \{ "@openai\/codex": "([^"\n]*)"/dgm],
        [
          /^[ \t]*assert\.equal\(require\(codexManifest\)\.version, '([^'\n]*)'\);$/dgm,
        ],
        [
          /^[ \t]*assert\.match\(execFileSync\(process\.execPath, \[codex, '--version'\][^\n]*\), \/([^/\n]*)\/\);$/dgm,
          templateRegexVersion,
        ],
      ]),
      site("apps/control-plane/package.json", [
        [/^[ \t]+"@openai\/codex": "([^"\n]*)",?$/dgm],
      ]),
      site("apps/control-plane/src/agent-credentials/codex-auth-cache.ts", [
        [/^export const CODEX_AUTH_RUNTIME_VERSION="([^"\n]*)";$/dgm],
      ]),
    ]),
    reviewed: Object.freeze([]),
  }),
  cursor: Object.freeze({
    importers: Object.freeze(["apps/cloud-worker"]),
    lockfiles: Object.freeze([]),
    files: Object.freeze([
      site("apps/cloud-worker/package.json", [
        [/^[ \t]+"@cursor\/sdk": "([^"\n]*)",?$/dgm],
      ]),
      site("apps/cloud-worker/src/agents.ts", [
        [/^const VERSIONS = \{[^}\n]*\bcursor: "([^"\n]*)"/dgm],
      ]),
      site("apps/cloud-worker/src/__tests__/package.test.ts", [
        [/\bpins: \{[^}\n]*"@cursor\/sdk": "([^"\n]*)"/dgm],
      ]),
    ]),
    reviewed: Object.freeze([
      "apps/cloud-worker/src/drivers/cursor/native-types.ts",
    ]),
  }),
});

const NO_COMPANIONS = Object.freeze({
  importers: Object.freeze([]),
  lockfiles: Object.freeze([]),
  files: Object.freeze([]),
  reviewed: Object.freeze([]),
});

export function companionPins(provider) {
  providerConfig(provider);
  return COMPANION_PINS[provider] ?? NO_COMPANIONS;
}

export function companionSite(provider, file) {
  return companionPins(provider).files.find((entry) => entry.path === file);
}

export function providerConfig(provider) {
  if (!Object.hasOwn(PROVIDERS, provider))
    throw new Error("Unknown runtime provider.");
  return PROVIDERS[provider];
}

export function managedPath(provider, file) {
  providerConfig(provider);
  if (
    ["package.json", "pnpm-lock.yaml", "THIRD-PARTY-LICENSES.txt"].includes(
      file,
    )
  )
    return true;
  if (companionSite(provider, file)) return true;
  if (
    companionPins(provider).lockfiles.some(
      (directory) => file === `${directory}/pnpm-lock.yaml`,
    )
  )
    return true;
  return (
    provider === "codex" &&
    /^apps\/desktop\/src\/engine\/agents\/adapters\/codex\/generated\/(?:[A-Za-z0-9_-]+\/)*(?:[A-Za-z0-9_.-]+\.(?:ts|json)|LICENSE|NOTICE|\.version)$/.test(
      file,
    ) &&
    !file.split("/").some((part) => part === ".." || part === ".")
  );
}
