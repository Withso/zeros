export type ChatSpeed = "off" | "fast" | "ultrafast";
export type CodexSpeedTiers = Partial<Record<Exclude<ChatSpeed, "off">, string>>;

export const CODEX_FAST_CATALOG_UNAVAILABLE = "Codex Fast is using the default tier because the model catalog is unavailable.";

export function chatSpeed(speed: unknown, legacyFast?: boolean): ChatSpeed {
  return speed === "ultrafast" || speed === "fast" || speed === "off" ? speed : legacyFast ? "fast" : "off";
}

export function codexSpeedFromEnv(mode: string | undefined, speed?: string): ChatSpeed {
  if (mode !== "1") return "off";
  return speed === "ultrafast" ? "ultrafast" : "fast";
}

export function codexSpeedTiers(model: { serviceTiers?: unknown; additionalSpeedTiers?: unknown }): CodexSpeedTiers | undefined {
  const entries = Array.isArray(model.serviceTiers) ? model.serviceTiers :
    Array.isArray(model.additionalSpeedTiers) ? model.additionalSpeedTiers.map(id => ({ id })) : undefined;
  if (!entries) return undefined;
  const tiers: CodexSpeedTiers = {};
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || !entry.id) continue;
    if (entry.id.toLowerCase() === "ultrafast" || String(entry.name).toLowerCase() === "ultrafast") tiers.ultrafast = entry.id;
    else if (entry.id === "priority" || (entry.id === "fast" && !tiers.fast)) tiers.fast = entry.id;
  }
  return tiers;
}

export function serviceTierForSpeed(speed: ChatSpeed, tiers?: CodexSpeedTiers): string | null {
  if (speed === "ultrafast" && tiers?.ultrafast) return tiers.ultrafast;
  return speed !== "off" ? tiers?.fast ?? null : null;
}
