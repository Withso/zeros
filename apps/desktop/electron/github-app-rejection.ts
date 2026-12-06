// The GitHub App access token GitHub rejected again after a forced refresh.
//
// The App connection is kept (two 401s in a row is also what a GitHub incident
// looks like, and only the browser can re-make it), but this exact token stays
// out of background reads and is not refreshed again on each of them. Settings
// re-verifies it; a rotation, a reconnect or a successful verify clears the
// mark. In memory, like the PAT's rejected marker: a relaunch re-proves the
// connection once.

import type { GithubCredential } from "@zeros/protocol/github-auth";

let rejectedAccessToken: string | null = null;

export function markGithubAppRejected(accessToken: string): void {
  if (rejectedAccessToken === accessToken) return;
  rejectedAccessToken = accessToken;
  console.warn("[github-app] kept this Mac's connection: rejected_twice_kept");
}

export function isGithubAppRejected(credential: GithubCredential | null | undefined): boolean {
  return credential?.method === "github-app" && rejectedAccessToken !== null &&
    credential.accessToken === rejectedAccessToken;
}

/** The credential a read may use: null for the App token GitHub rejected. */
export function withoutRejectedGithubApp(credential: GithubCredential | null): GithubCredential | null {
  return isGithubAppRejected(credential) ? null : credential;
}

/** Returns whether this token was the rejected one. */
export function clearGithubAppRejection(accessToken: string): boolean {
  if (rejectedAccessToken === null || rejectedAccessToken !== accessToken) return false;
  rejectedAccessToken = null;
  return true;
}

export function resetGithubAppRejectionForTests(): void {
  rejectedAccessToken = null;
}
