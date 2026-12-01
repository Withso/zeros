export type CodexFastTier = "priority" | "fast";

export const CODEX_FAST_CATALOG_UNAVAILABLE = "Codex Fast is using the default tier because the model catalog is unavailable.";

export function codexFastTier(model: { serviceTiers?: unknown; additionalSpeedTiers?: unknown }): CodexFastTier | null | undefined {
  if (Array.isArray(model.serviceTiers)) {
    const ids = model.serviceTiers.map((tier: unknown) =>
      tier !== null && typeof tier === "object" && "id" in tier ? tier.id : undefined);
    return ids.includes("priority") ? "priority" : ids.includes("fast") ? "fast" : null;
  }
  if (Array.isArray(model.additionalSpeedTiers)) {
    return model.additionalSpeedTiers.includes("fast") ? "fast" : null;
  }
  return undefined;
}
