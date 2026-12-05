import { readCursorTeam } from "./cursor-team-store";
import {
  providerCredentialsSchema,
  type ProviderCredentials,
} from "@zeros/protocol/provider-auth";
import { readAcpCredentialsForEngine } from "./acp-provider-credentials";
import { deleteSecret, getSecret, setSecret } from "./secret-store";
import type { CursorSubscriptionCredential } from "./cursor-subscription-controller";
import {
  readProviderAccounts,
  type ProviderAccountStore,
} from "./provider-account-store";
import { providerProfileDirectory } from "./provider-profile-directory";

// Main-only: deliberately absent from the renderer's keychain allowlist.
const CURSOR_SUBSCRIPTION_ACCOUNT = "cursor-subscription";
export function readLegacyCursorSubscription(): CursorSubscriptionCredential | null {
  const raw = getSecret(CURSOR_SUBSCRIPTION_ACCOUNT);
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    const parsed =
      providerCredentialsSchema.shape.cursorSubscription.safeParse(value);
    return parsed.success && parsed.data?.expiresAtMs
      ? { ...parsed.data, expiresAtMs: parsed.data.expiresAtMs }
      : null;
  } catch {
    return null;
  }
}
export function readCursorSubscription(
  store: ProviderAccountStore = readProviderAccounts("cursor"),
): CursorSubscriptionCredential | null {
  const account =
    store.method === "account"
      ? store.accounts.find((a) => a.id === store.activeId)
      : undefined;
  return (
    account?.credential ??
    (store.initialized && !account ? null : readLegacyCursorSubscription())
  );
}
export function writeCursorSubscription(
  value: CursorSubscriptionCredential | null,
): void {
  if (value) setSecret(CURSOR_SUBSCRIPTION_ACCOUNT, JSON.stringify(value));
  else deleteSecret(CURSOR_SUBSCRIPTION_ACCOUNT);
}
export function readProviderCredentialsForEngine(): ProviderCredentials {
  // Read each provider once: a sibling app can switch accounts between disk
  // reads. Credential bytes and the account identity must share one snapshot.
  const stores = {
    claude: readProviderAccounts("claude"),
    codex: readProviderAccounts("codex"),
    cursor: readProviderAccounts("cursor"),
  };
  const key = (account: string) => {
    const apiKey = getSecret(account);
    return apiKey ? { apiKey } : null;
  };
  const acp = readAcpCredentialsForEngine();
  return {
    ...acp,
    claude: key("anthropic-api-key"),
    codex: key("openai-api-key"),
    cursor: key("cursor-api-key"),
    cursorSubscription: readCursorSubscription(stores.cursor),
    authMethods: Object.fromEntries(
      (["claude", "codex", "cursor"] as const)
        .filter((provider) => stores[provider].methodSelected)
        .map((provider) => [provider, stores[provider].method]),
    ) as ProviderCredentials["authMethods"],
    accountProfiles: Object.fromEntries(
      (["claude", "codex", "cursor"] as const).map((provider) => {
        const store = stores[provider];
        const account = store.accounts.find((a) => a.id === store.activeId);
        const teamId = provider === "cursor" ? readCursorTeam(account?.id) : undefined;
        if (
          store.method !== "account" ||
          !store.initialized ||
          (!store.methodSelected && !account)
        )
          return [provider, null];
        return [
          provider,
          {
            id: account?.id ?? "00000000-0000-4000-8000-000000000000",
            revision: account?.revision ?? 0,
            state: account?.state ?? "disconnected",
            ...(teamId ? { teamId } : {}),
            ...(provider !== "cursor"
              ? {
                  configDir: account
                    ? account.configDir
                    : providerProfileDirectory(provider, "unconnected"),
                }
              : {}),
          },
        ];
      }),
    ) as NonNullable<ProviderCredentials["accountProfiles"]>,
  };
}
