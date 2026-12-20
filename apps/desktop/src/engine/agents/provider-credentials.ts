import {
  providerCredentialsSchema,
  projectAcpCredentialRecords,
  type ProviderCredentials,
} from "@zeros/protocol/provider-auth";

let credentials: ProviderCredentials | null = null;
const detachedSelections = new Set<string>();
let attachment = new AbortController();

export function desktopProviderSignal(): AbortSignal {
  return attachment.signal;
}

export function desktopProviderDetached(provider: string): boolean {
  return detachedSelections.has(provider);
}

/** A detached desktop can no longer supply secrets. Keep the selection so a
 * later spawn cannot silently use a different key or the device login. */
export function clearDesktopCredentials(): void {
  attachment.abort(new Error("The desktop was disconnected."));
  attachment = new AbortController();
  if (!credentials) return;
  const { authMethods, accountProfiles, acp, acpUnavailable } = credentials;
  for (const provider of ["claude", "codex", "cursor"] as const) {
    const method = authMethods?.[provider];
    const savedKey = credentials[provider] ?? (provider === "cursor" && credentials.cursorSubscription);
    if (method === "account" || method === "apiKey" || accountProfiles?.[provider] || (!method && savedKey)) {
      detachedSelections.add(provider);
    }
  }
  for (const provider of Object.keys(acp ?? {})) detachedSelections.add(provider);
  const disconnected = <T extends { state: string }>(profile: T | null) =>
    profile && { ...profile, state: "disconnected" as const };
  credentials = {
    claude: null, codex: null, cursor: null, cursorSubscription: null,
    authMethods,
    accountProfiles: accountProfiles && {
      claude: disconnected(accountProfiles.claude),
      codex: disconnected(accountProfiles.codex),
      cursor: disconnected(accountProfiles.cursor),
    },
    acpUnavailable: acpUnavailable === true ? true :
      [...new Set([...(acpUnavailable ?? []), ...Object.keys(acp ?? {})])],
  };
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
  detachedSelections.clear();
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
