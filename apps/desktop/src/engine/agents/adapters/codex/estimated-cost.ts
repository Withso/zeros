import type { TurnUsage } from "@zeros/protocol/agent-events";

/** USD per 1M tokens: input, cached input, 30-minute cache write, output. */
type Price = readonly [input: number, cached: number, write: number, output: number];

// OpenAI API pricing, Standard tier, short context (<=272K input tokens):
// https://developers.openai.com/api/docs/pricing, read 2026-12-12. Models
// before GPT-5.6 list no cache-write rate and bill writes as ordinary input.
// Update this table when OpenAI changes prices or Codex adds a model.
const PRICES: Readonly<Record<string, Price>> = {
  "gpt-6.3-astra": [8, 0.4, 10, 40],
  "gpt-6.2-astra": [8, 0.4, 10, 40],
  "gpt-6.2-sol": [2, 0.1, 2.5, 10],
  "gpt-6.1-sol": [2, 0.1, 2.5, 10],
  "gpt-6.1-terra": [1, 0.05, 1.25, 5],
  "gpt-6-astra": [10, 1, 12.5, 50],
  "gpt-6-sol": [2, 0.2, 2.5, 10],
  "gpt-6-luna": [0.1, 0.01, 0.125, 0.5],
  "gpt-5.6-sol": [5, 0.5, 6.25, 30],
  "gpt-5.6-terra": [2, 0.2, 2.5, 12],
  "gpt-5.6-luna": [0.2, 0.02, 0.25, 1.2],
  "gpt-5.5": [5, 0.5, 5, 30],
  "gpt-5.4": [2.5, 0.25, 2.5, 15],
  "gpt-5.4-mini": [0.75, 0.075, 0.75, 4.5],
  "gpt-5.4-nano": [0.2, 0.02, 0.2, 1.25],
  "gpt-5.3-codex": [1.75, 0.175, 1.75, 14],
  "gpt-5.2": [1.75, 0.175, 1.75, 14],
  "gpt-5.1": [1.25, 0.125, 1.25, 10],
};

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** An API-key turn's cost from its tokens. Codex reports no price, so this is
 * an estimate; a ChatGPT-plan sign-in, another model provider, a non-default
 * service tier or an unpriced model returns the usage unchanged. Input
 * includes cache reads and writes (accountingVersion 1); output includes
 * reasoning. */
export function withCodexEstimatedCost(
  usage: TurnUsage,
  turn: { model?: string | null; apiKeyBilling: boolean; serviceTier?: string | null },
): TurnUsage {
  const price = turn.model ? PRICES[turn.model] : undefined;
  if (!price || !turn.apiKeyBilling || turn.serviceTier) return usage;
  if (typeof usage.inputTokens !== "number" || typeof usage.outputTokens !== "number") return usage;
  const cached = count(usage.cacheReadTokens);
  const written = count(usage.cacheWriteTokens);
  const ordinary = Math.max(0, count(usage.inputTokens) - cached - written);
  const output = count(usage.outputTokens);
  const [input, cachedRate, write, outputRate] = price;
  const costUsd =
    Math.round(ordinary * input + cached * cachedRate + written * write + output * outputRate) / 1e6;
  return { ...usage, costKind: "estimated", totalCostUsd: costUsd };
}
