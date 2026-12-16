import { hostedDevGithubReferencesEnabled } from "../../github-auth-runtime";
import { restoreDevGithubBinding } from "../../github-app-flow";
import { requestCloudGithub } from "../../cloud-github-client";
import { CloudPrReadError, createCloudPrReader, describeCloudPrFailure, type CloudPrCommand, type CloudPrPart } from "../../cloud-pr-reader";
import { NativeCommandError } from "@zeros/protocol/native-error";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { onGithubAppCredentialChanged, refreshGithubAppCredential } from "../../github-app-flow";
import { controlPlaneBaseUrl } from "../../workos-desktop-account";
import { cloudWorkspaceDesktopCapabilityEnabled } from "../../../src/engine/cloud-workspace-capability";
import { mainCloudRequestCensus } from "../../cloud-request-census";
import { readCloudPrStatus, recordCloudPrHop } from "../../cloud-reads/github";
import { getValidSessionForMain, onMainAuthSessionChanged, onMainAuthSessionRetired } from "./auth-session";
import type { CommandHandler } from "../router";

// Conductor's model: this Mac reads a cloud workspace's PR status from GitHub itself, with the GitHub App credential
// this Mac already holds for the signed-in person (main process only). One reader per process; it keeps no token.
let prReader: ReturnType<typeof createCloudPrReader> | undefined;
function cloudPrReader() {
  if (prReader) return prReader;
  const reader = createCloudPrReader({
    credential: async rejected => {
      const credential = await refreshGithubAppCredential(rejected !== undefined ? { rejectedAccessToken: rejected } : {});
      return credential ? { accessToken: credential.accessToken, githubUserId: credential.githubUserId } : null;
    },
    session: getValidSessionForMain,
    controlPlane: async path => {
      const session = await getValidSessionForMain();
      if (!session) return null;
      const response = await controlPlaneFetch(`${controlPlaneBaseUrl().replace(/\/+$/, "")}${path}`, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(20_000),
        // The person's own view, with the full repository layout. A teammate's workspace is not served here, so its
        // PR status reads through the control plane, whose PR route decides for that viewer.
        headers: { authorization: `Bearer ${session.accessToken}` },
      });
      // A refusal (a teammate's workspace, an older control plane) is an answer: this read goes through Zeros.
      if (response.status >= 400 && response.status < 500 && response.status !== 429) { await response.body?.cancel(); return null; }
      if (!response.ok) { await response.body?.cancel(); throw new Error("Control plane unavailable"); }
      return response.json();
    },
    githubFetch: fetch,
    timing: recordCloudPrHop,
  });
  // Replies to reads started before a sign-out or account switch are not delivered; a GitHub credential change
  // (rotation, reconnect, disconnect) restarts them once with the current credential.
  const clear = () => reader.clear();
  onMainAuthSessionChanged(clear);
  onMainAuthSessionRetired(clear);
  onGithubAppCredentialChanged(() => reader.credentialChanged());
  return (prReader = reader);
}
// A read this Mac declines is answered as a reply, because Electron logs every rejected invoke as an error and the
// renderer reads it through Zeros as expected.
function readOnMac<T, D>(command: CloudPrCommand, args: unknown, read: (reader: ReturnType<typeof createCloudPrReader>) => Promise<T>,
  declined: D): Promise<T | D> {
  if (!cloudWorkspaceDesktopCapabilityEnabled())
    throw new Error("Cloud pull requests are unavailable in this build.");
  // Hosted Dev references read through Zeros.
  if (hostedDevGithubReferencesEnabled()) { mainCloudRequestCensus.prDecline("hosted_dev"); return Promise.resolve(declined); }
  // Only fixed codes and copy cross to the renderer (NativeCommandError carries the code over IPC).
  return read(cloudPrReader()).catch((error: unknown) => {
    if (error instanceof CloudPrReadError && error.code === "MAC_READ_UNAVAILABLE") {
      mainCloudRequestCensus.prDecline(error.reason ?? "inexact");
      return declined;
    }
    // Which read failed and its closed cause, for main.log; a PR part or the Review diff is then read through Zeros once.
    if (!(error instanceof CloudPrReadError) || error.code === "GITHUB_API_ERROR")
      console.warn(`[cloud-pr] ${describeCloudPrFailure(command, args, error)}`);
    if (error instanceof CloudPrReadError) throw new NativeCommandError(error.message, error.code);
    throw new NativeCommandError("GitHub could not be reached. Try again.", "GITHUB_API_ERROR");
  });
}
const readStatusOnMac = (args: unknown) =>
  readOnMac("cloud_pr_status", args, reader => reader.read(args), { declined: ["status", "commits", "timeline", "inline"] satisfies CloudPrPart[] });
/** The workspace's VM answers first when its read socket offers it; whatever it leaves reads as before. Hosted Dev
 * references keep reading through Zeros. */
export const cloudPrStatus: CommandHandler = (args) =>
  !cloudWorkspaceDesktopCapabilityEnabled() || hostedDevGithubReferencesEnabled() ? readStatusOnMac(args) : readCloudPrStatus(args, readStatusOnMac);
/** The PR for a cloud workspace repository's branch, found on this Mac as the control plane's lookup would. */
export const cloudPrDiscover: CommandHandler = (args) =>
  readOnMac("cloud_pr_discover", args, reader => reader.discover(args), { declined: true } as const);
/** A cloud PR's published Review diff, read on this Mac as the control plane's `gh.prReviewDiff` would. A diff GitHub
 * cannot produce for this revision is a reply the renderer keeps, not a failure it reads again through Zeros. */
export const cloudPrReviewDiff: CommandHandler = (args) =>
  readOnMac("cloud_pr_review_diff", args, reader => reader.diff(args).then(reply => {
    if ("unavailable" in reply)
      console.warn(`[cloud-pr] github_diff_unavailable command=cloud_pr_review_diff reads=gh.prReviewDiff category=${reply.unavailable}`);
    return reply;
  }), { declined: true } as const);
/** A failed check run's annotations for a cloud PR, read on this Mac as the control plane's `gh.prCheckAnnotations` would. */
export const cloudPrCheckAnnotations: CommandHandler = (args) =>
  readOnMac("cloud_pr_check_annotations", args, reader => reader.annotations(args), { declined: true } as const);
/** A GitHub Actions job's log for a cloud PR, read on this Mac as the control plane's `gh.prCheckLog` would. */
export const cloudPrCheckLog: CommandHandler = (args) =>
  readOnMac("cloud_pr_check_log", args, reader => reader.log(args), { declined: true } as const);
/** A cloud create's branches or open PRs, read on this Mac as the organization's cloud GitHub connection account. */
export const cloudSourceRead: CommandHandler = (args) =>
  readOnMac("cloud_source_read", args, reader => reader.sources(args), { declined: true } as const);

export const ghCloud: CommandHandler = (args) => {
  if (!cloudWorkspaceDesktopCapabilityEnabled())
    throw new Error("Cloud GitHub connections are unavailable in this build.");
  return requestCloudGithub(args, {
    session: getValidSessionForMain,
    credential: refreshGithubAppCredential,
    baseUrl: controlPlaneBaseUrl,
    fetch: controlPlaneFetch,
    ...(hostedDevGithubReferencesEnabled()?{reference:restoreDevGithubBinding}:{}),
  });
};
