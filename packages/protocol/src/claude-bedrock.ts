// Cross-region inference profiles from the pinned Claude Code model catalog.
// Haiku 4.5 still uses its dated, versioned Bedrock ID.
const bedrockModels = new Map([
  ["claude-fable-5-1", "anthropic.claude-fable-5-1"],
  ["claude-fable-5", "anthropic.claude-fable-5"],
  ["claude-opus-5-5", "anthropic.claude-opus-5-5"],
  ["claude-opus-5", "anthropic.claude-opus-5"],
  ["claude-opus-4-8", "anthropic.claude-opus-4-8"],
  ["claude-sonnet-5-5", "anthropic.claude-sonnet-5-5"],
  ["claude-sonnet-5", "anthropic.claude-sonnet-5"],
  ["claude-haiku-5-5", "anthropic.claude-haiku-5-5"],
  ["claude-haiku-4-5", "anthropic.claude-haiku-4-5-20251001-v1:0"],
]);

export function bedrockSupportsModel(model: string): boolean {
  return bedrockModels.has(model.replace(/\[1m\]$/i, ""));
}

export function claudeSdkModel(model: string, env?: Record<string, string>): string {
  if (env?.CLAUDE_CODE_USE_BEDROCK !== "1") return model;
  const base = model.replace(/\[1m\]$/i, "");
  const id = bedrockModels.get(base);
  if (!id) throw new Error("This model is unavailable on Amazon Bedrock. Choose another Claude model.");
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1";
  const geography = region.startsWith("us-") ? "us"
    : region.startsWith("eu-") ? "eu"
    : region.startsWith("ap-") ? "apac"
    : "global";
  const prefix = region.startsWith("us-gov-")
    ? "us-gov"
    : env.ANTHROPIC_BEDROCK_REGION_PREFIX || geography;
  return `${prefix}.${id}${model.slice(base.length)}`;
}

export function bedrockCatalogModel(model: string): string {
  const id = model.replace(/^(?:us|eu|apac|jp|au|us-gov|global)\./, "").replace(/\[1m\]$/i, "");
  for (const [catalog, bedrock] of bedrockModels) {
    if (bedrock === id) return catalog + (model.endsWith("[1m]") ? "[1m]" : "");
  }
  return model;
}
