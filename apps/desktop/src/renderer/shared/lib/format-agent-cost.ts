export function formatAgentCost(totalUsd: number): string {
  return totalUsd > 0 && totalUsd < 0.01 ? "<$0.01" : `$${totalUsd.toFixed(2)}`;
}
