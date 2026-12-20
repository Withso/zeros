import type {
  GithubAuthMethod,
  GithubAuthSnapshot,
  GithubCredentialSummary,
} from "@zeros/protocol/github-auth";

/** The code Electron main gives a GitHub read when this Mac's GitHub settings file cannot be read. */
export const GITHUB_SETTINGS_UNREADABLE = "github_settings_unreadable";

/** Settings → Git & GitHub offers Reset for this failure instead of Try again. */
export function githubSettingsUnreadable(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === GITHUB_SETTINGS_UNREADABLE;
}

export function githubMethodLabel(method: GithubAuthMethod): string {
  if (method === "gh-cli") return "gh CLI auth";
  if (method === "github-app") return "GitHub App";
  return "Personal Access Token";
}

export function githubMethodDescription(method: GithubAuthMethod): string {
  if (method === "gh-cli") {
    return "Uses your gh CLI sign-in.";
  }
  if (method === "github-app") {
    return "Authorize in your browser.";
  }
  return "A token you create on GitHub.";
}

// Only a complete, empty inventory may force reinstall; an unknown count on an existing setup uses direct OAuth.
export function githubAppConnectOptions(
  summary: GithubCredentialSummary,
  forceInstallRequested = false,
): { installFlow: boolean; forceInstall: boolean } {
  const confirmedEmpty = summary.configured && summary.installationCount === 0;
  return {
    installFlow: forceInstallRequested || confirmedEmpty,
    forceInstall: forceInstallRequested || confirmedEmpty,
  };
}

export function githubMethodStatusCopy(
  summary: GithubCredentialSummary,
): string {
  if (summary.method === "gh-cli") {
    return "GitHub CLI is authenticated and ready.";
  }
  if (summary.method === "github-app") {
    if (summary.allRepositories) return "All repositories accessible.";
    if (summary.repositoryCount !== undefined) {
      return `${summary.repositoryCount} ${
        summary.repositoryCount === 1 ? "repository" : "repositories"
      } accessible.`;
    }
    return "Repository access is managed by GitHub App.";
  }
  return "Validated for API and Git operations.";
}

export function githubHealthDetailCopy(
  summary: GithubCredentialSummary,
): string | null {
  if (summary.health === "connected") return null;
  if (summary.health === "rate-limited")
    return "GitHub is rate-limiting requests. This connection has not been removed.";
  if (summary.health === "sso-required")
    return "Your organization requires SAML authorization for this connection.";
  // Settings has no repository context, so this is a connection-wide diagnosis.
  if (summary.health === "not-installed")
    return summary.detail || "The GitHub App isn’t installed on any account yet.";
  if (summary.health === "suspended")
    return summary.detail || "This installation was suspended by the account owner.";
  if (summary.health === "invalid")
    return "GitHub revoked this connection. Reconnect to continue.";
  return summary.detail || "Couldn’t check this connection. You may be offline.";
}

export function githubConnectionAttentionCopy(
  summary: GithubCredentialSummary | undefined,
): string | undefined {
  if (!summary || summary.health === "connected") return undefined;
  if (!summary.configured && summary.health === "not-connected") return undefined;
  return githubHealthDetailCopy(summary) ?? undefined;
}

export function githubHealthNeedsAttention(
  summary: GithubCredentialSummary,
): boolean {
  return (
    summary.health !== "connected" &&
    summary.health !== "not-connected" &&
    summary.health !== "unavailable"
  );
}

export function shouldShowGithubTopRefresh(
  summary: GithubCredentialSummary,
  selected: boolean,
): boolean {
  return (
    summary.health === "unavailable" ||
    (summary.configured && (!selected || summary.health !== "connected"))
  );
}

// Only offer cold-mount setup once the host confirms the selected CLI is disconnected.
export function githubAutomaticSetup(
  snapshot: GithubAuthSnapshot,
  hasConfirmedSnapshot: boolean,
): GithubAuthMethod | null {
  const cli = snapshot.methods["gh-cli"];
  return hasConfirmedSnapshot &&
    snapshot.selectedMethod === "gh-cli" &&
    cli.health === "not-connected" &&
    !cli.configured
    ? "gh-cli"
    : null;
}

/**
 * The Zeros account's GitHub App connection as this Mac sees it; null wherever the legacy per-Mac flow applies.
 * `used`: connected and this Mac uses it. `available`: connected, but this Mac uses another method or has no token yet.
 */
export type GithubAccountState = "not-connected" | "used" | "available" | "reconnect" | "unavailable";

export function githubAccountState(snapshot: GithubAuthSnapshot): GithubAccountState | null {
  const account = snapshot.account;
  if (!account) return null;
  if (account.state === "reconnect-required") return "reconnect";
  if (account.state === "not-connected") return "not-connected";
  if (account.state === "unavailable") return "unavailable";
  return snapshot.selectedMethod === "github-app" && snapshot.methods["github-app"].configured ? "used" : "available";
}

export function githubAccountStatusCopy(state: GithubAccountState, hasToken = true): string | null {
  if (state === "available") return "Connected to your Zeros account.";
  if (state === "reconnect") return "Reconnect GitHub to continue.";
  if (state === "unavailable") return hasToken ? "Zeros unreachable. Using the last token." : "Zeros unreachable. Try again shortly.";
  return null;
}

// Show a failed explicit refresh as lasting row health rather than a transient toast.
export function githubRefreshFailureSnapshot(
  snapshot: GithubAuthSnapshot,
  method: GithubAuthMethod,
): GithubAuthSnapshot {
  return {
    ...snapshot,
    methods: {
      ...snapshot.methods,
      [method]: {
        ...snapshot.methods[method],
        health: "unavailable",
        detail: "Couldn’t check this connection. You may be offline.",
      },
    },
  };
}
