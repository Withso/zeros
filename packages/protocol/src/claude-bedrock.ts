// Cross-region inference profiles from the pinned Claude Code model catalog.
// Haiku 4.5 still uses its dated, versioned Bedrock ID.
const bedrockModels = new Map([
  ["claude-fable-5-2", "anthropic.claude-fable-5-2"],
  ["claude-fable-5-1", "anthropic.claude-fable-5-1"],
  ["claude-fable-5", "anthropic.claude-fable-5"],
  ["claude-opus-5-6", "anthropic.claude-opus-5-6"],
  ["claude-opus-5-5", "anthropic.claude-opus-5-5"],
  ["claude-opus-5", "anthropic.claude-opus-5"],
  ["claude-opus-4-8", "anthropic.claude-opus-4-8"],
  ["claude-sonnet-5-6", "anthropic.claude-sonnet-5-6"],
  ["claude-sonnet-5-5", "anthropic.claude-sonnet-5-5"],
  ["claude-sonnet-5", "anthropic.claude-sonnet-5"],
  ["claude-haiku-5-5", "anthropic.claude-haiku-5-5"],
  ["claude-haiku-4-5", "anthropic.claude-haiku-4-5-20251001-v1:0"],
]);
/** Claude Code 2.1.356 has only `us` and `global` profiles for these. */
const usOrGlobalOnly = new Set(["claude-opus-5-6", "claude-sonnet-5-6"]);

export const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/;
export const AWS_PROFILE_PATTERN = /^[\w+=,.@ -]+$/;
export const BEDROCK_UNMAPPED_MODEL_MESSAGE = "This model is unavailable on Amazon Bedrock. Choose another Claude model.";

export function claudeUsesBedrock(value: unknown): boolean {
  const flag = typeof value === "string" ? value.trim().toLowerCase() : value;
  return flag === "1" || flag === "true" || flag === "yes" || flag === "on" || flag === true || flag === 1;
}

export function isBedrockCredentialError(message: string): boolean {
  return /\b(?:ExpiredToken(?:Exception)?|UnrecognizedClientException|InvalidClientTokenId|InvalidSignatureException|CredentialsProviderError)\b|security token included in the request is (?:invalid|expired)|(?:refresh|load|invalid|expired) (?:your )?(?:AWS|Bedrock) credentials|could not load credentials from any providers|\bprofile [^\n]{0,256}could not be found/i.test(message);
}

function profilePrefix(region: string, override?: string): string {
  if (region.startsWith("us-gov-")) return "us-gov";
  return override || (region.startsWith("us-") ? "us"
    : region.startsWith("eu-") ? "eu"
    : region.startsWith("ap-") ? "apac"
    : "global");
}

function profileFor(base: string, prefix: string): string | undefined {
  const id = bedrockModels.get(base);
  return id && (!usOrGlobalOnly.has(base) || prefix === "us" || prefix === "global") ? `${prefix}.${id}` : undefined;
}

export function bedrockSupportsModel(model: string, region: string): boolean {
  return profileFor(model.replace(/\[1m\]$/i, ""), profilePrefix(region)) !== undefined;
}

export function claudeSdkModel(model: string, env?: Record<string, string>): string {
  if (!env || !claudeUsesBedrock(env.CLAUDE_CODE_USE_BEDROCK)) return model;
  const base = model.replace(/\[1m\]$/i, "");
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1";
  const profile = profileFor(base, profilePrefix(region, env.ANTHROPIC_BEDROCK_REGION_PREFIX));
  if (!profile) throw new Error(BEDROCK_UNMAPPED_MODEL_MESSAGE);
  return profile + model.slice(base.length);
}

export function bedrockCatalogModel(model: string): string {
  const id = model.replace(/^(?:us|eu|apac|jp|au|us-gov|global)\./, "").replace(/\[1m\]$/i, "");
  for (const [catalog, bedrock] of bedrockModels) {
    if (bedrock === id) return catalog + (model.endsWith("[1m]") ? "[1m]" : "");
  }
  return model;
}
