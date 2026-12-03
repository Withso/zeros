import type { AuthBackendConfig, Config } from "./config.js";
import type { WorkOSDesktopAuthorizationProvider } from "./workos-provider.js";

const IDENTITY_URL = "https://internal.zeros.build/dev-workos/v1/identity";

export function previewDesktopAuthorization(auth: AuthBackendConfig): WorkOSDesktopAuthorizationProvider {
  return {
    desktopAuthorizationUrl({ state, codeChallenge, redirectUri, fresh }) {
      const url = new URL("/user_management/authorize", auth.issuer);
      url.search = new URLSearchParams({
        provider: "authkit",
        client_id: auth.desktopClientId,
        response_type: "code",
        state,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        ...(fresh ? { prompt: "login" } : {}),
      }).toString();
      return url.toString();
    },
  };
}

export async function previewFixtureIdentity(
  config: NonNullable<Config["previewWorkOS"]>,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<"owned" | "denied" | "unavailable"> {
  try {
    const response = await fetcher(IDENTITY_URL, {
      headers: {
        authorization: `Bearer ${token}`,
        "x-zeros-preview-id": config.id,
        "x-zeros-preview-workos-proof": config.proof,
      },
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    if (response.status === 204) return "owned";
    return response.status === 403 ? "denied" : "unavailable";
  } catch {
    return "unavailable";
  }
}
