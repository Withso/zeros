import type { WorkOSDesktopSecurityMonitor } from "./auth-security-monitor";
import { accountStreamSessionChanged } from "./cloud-account-stream/install";
import {
  scheduleGithubAppRefresh,
  selectGithubAppConnectionForActiveAccount,
  syncGithubAccountConnection,
} from "./github-app-flow";
import { onMainAuthSessionChanged } from "./ipc/commands/auth-session";
import { emitEvent } from "./ipc/events";
import { pushGithubCredentialToEngine } from "./sidecar";
import type { SignInNotices } from "./sign-in-notice";

export function installAuthSessionSync(
  signInNotices: Pick<SignInNotices, "sessionChanged">,
  authSecurityMonitor: Pick<WorkOSDesktopSecurityMonitor, "revalidate">,
): () => void {
  return onMainAuthSessionChanged(async () => {
    signInNotices.sessionChanged();
    accountStreamSessionChanged();
    void authSecurityMonitor.revalidate("session_changed", true);
    // Withdraw the previous account's App token at once; the swap below can
    // wait behind a GitHub refresh before this account's connection is ready.
    await pushGithubCredentialToEngine();
    await selectGithubAppConnectionForActiveAccount().catch((error) => {
      console.warn(`[github] account connection unavailable: ${(error as Error).message}`);
    });
    await pushGithubCredentialToEngine();
    await scheduleGithubAppRefresh();
    emitEvent("github-credential-store-changed", {});
    void syncGithubAccountConnection();
  });
}
