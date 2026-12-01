export function codexAdvertisesFast(model: { serviceTiers?: unknown; additionalSpeedTiers?: unknown }): boolean | undefined {
  if (Array.isArray(model.serviceTiers)) {
    return model.serviceTiers.some((tier: unknown) =>
      tier !== null && typeof tier === "object" && "id" in tier && tier.id === "fast",
    );
  }
  if (Array.isArray(model.additionalSpeedTiers)) {
    return model.additionalSpeedTiers.includes("fast");
  }
  return undefined;
}
