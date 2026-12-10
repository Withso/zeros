import type { CloudGithubConnectionStatus } from "@zeros/protocol/cloud-github-connection";

export const cloudGithubHealthCopy: Record<
  CloudGithubConnectionStatus["methods"]["pat"]["health"],
  string
> = {
  connected: "Connected",
  "not-connected":
    "Connect GitHub in this organization’s cloud settings to choose a repository.",
  expired: "This authorization expired. Reconnect to continue.",
  invalid: "GitHub rejected this connection. Reconnect to continue.",
  "not-installed": "Grant Zeros access in GitHub to choose repositories.",
  "sso-required": "Authorize this connection for your organization in GitHub.",
  "rate-limited": "GitHub’s rate limit was reached. Try again shortly.",
  unavailable: "GitHub could not be checked. Refresh to try again.",
};

/** The account's GitHub App connection, when the server uses it in every organization. */
export function cloudGithubAccountLabel(status: Pick<CloudGithubConnectionStatus, "accountConnection" | "methods"> | null | undefined): string | null {
  const app = status?.methods["github-app"];
  return status?.accountConnection && app?.configured && app.login ? `Your GitHub App connection (@${app.login})` : null;
}

/** Why no repository can be chosen. With the account's connection, it names that account. */
export function cloudGithubHealthMessage(status: Pick<CloudGithubConnectionStatus, "accountConnection" | "methods"> | null | undefined,
  health: CloudGithubConnectionStatus["methods"]["pat"]["health"]): string {
  const account = health === "not-connected" ? cloudGithubAccountLabel(status) : null;
  return account ? `${account} isn’t used in this organization yet. Choose it in cloud settings.` : cloudGithubHealthCopy[health];
}
