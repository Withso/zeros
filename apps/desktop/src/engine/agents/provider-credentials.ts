import {
  providerCredentialsSchema,
  projectAcpCredentialRecords,
  type ProviderCredentials,
} from "@zeros/protocol/provider-auth";

let credentials: ProviderCredentials | null = null;

export function clearDesktopCredentials(): void {
  credentials = null;
}

/** Replaced atomically from the private parent pipe; never persisted, logged,
 * returned by inventory, or automatically projected into a cloud worker. */
export function seedProviderCredentials(value: unknown): boolean {
  // Validate legacy fields unchanged; quarantine only individual ACP entries.
  let packet = value;
  if (value && typeof value === "object" && "acp" in value) {
    const { acp, ...base } = value;
    const projection = projectAcpCredentialRecords(acp);
    const unavailable =
      "acpUnavailable" in base ? base.acpUnavailable : undefined;
    const combined =
      projection.acpUnavailable === true || unavailable === true
        ? true
        : [
            ...new Set([
              ...(projection.acpUnavailable ?? []),
              ...(Array.isArray(unavailable) ? unavailable : []),
            ]),
          ];
    packet = {
      ...base,
      ...projection,
      ...(combined === true || combined.length
        ? { acpUnavailable: combined }
        : {}),
    };
  }
  const parsed = providerCredentialsSchema.safeParse(packet);
  if (!parsed.success) return false;
  credentials = parsed.data;
  return true;
}

export function acpCredentialSnapshot(providerId: string) {
  const records = credentials?.acp;
  return records && Object.hasOwn(records, providerId)
    ? records[providerId]
    : null;
}

export function acpCredentialUnavailable(providerId: string): boolean {
  const issue = credentials?.acpUnavailable;
  return issue === true
    ? !acpCredentialSnapshot(providerId)
    : issue?.includes(providerId) === true;
}

export function providerAuthenticationMethod(provider: string) {
  return provider === "claude" || provider === "codex" || provider === "cursor"
    ? credentials?.authMethods?.[provider]
    : undefined;
}
export function providerCredential(
  provider: string,
  auth: unknown,
  nowMs = Date.now(),
) {
  if (!["claude", "codex", "cursor"].includes(provider)) return null;
  const value =
    provider === "cursor" && auth === "subscription"
      ? credentials?.cursorSubscription
      : auth === "api-key" || (provider === "cursor" && auth !== "subscription")
        ? credentials?.[provider as "claude" | "codex" | "cursor"]
        : null;
  return value && (!value.expiresAtMs || value.expiresAtMs > nowMs)
    ? value
    : null;
}

/** Trusted host selection. Renderer env and repository configuration cannot
 * choose a different profile or read its credentials. */
export function providerAccountProfile(provider: string): {
  id: string;
  revision?: number;
  state: "connected" | "disconnected" | "expired";
  configDir?: string;
  teamId?: number;
} | null {
  return provider === "claude" || provider === "codex" || provider === "cursor"
    ? (credentials?.accountProfiles?.[provider] ?? null)
    : null;
}
