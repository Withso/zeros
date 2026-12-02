import { hostedDevGithubReferencesEnabled } from "../../github-auth-runtime";
import { restoreDevGithubBinding } from "../../github-app-flow";
import { requestCloudGithub } from "../../cloud-github-client";
import { CloudPrReadError, createCloudPrReader } from "../../cloud-pr-reader";
import { NativeCommandError } from "@zeros/protocol/native-error";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { refreshGithubAppCredential } from "../../github-app-flow";
import { controlPlaneBaseUrl } from "../../workos-desktop-account";
import { cloudWorkspaceDesktopCapabilityEnabled } from "../../../src/engine/cloud-workspace-capability";
import { getValidSessionForMain } from "./auth-session";
import type { CommandHandler } from "../router";

// Conductor's model: this Mac reads a cloud workspace's PR status from GitHub itself, with the person's own GitHub
// App token held only in this process. One reader per process; tokens are per account and organization, in memory.
let prReader: ReturnType<typeof createCloudPrReader> | undefined;
export const cloudPrStatus: CommandHandler = (args) => {
  if (!cloudWorkspaceDesktopCapabilityEnabled())
    throw new Error("Cloud pull requests are unavailable in this build.");
  prReader ??= createCloudPrReader({ session: getValidSessionForMain, baseUrl: controlPlaneBaseUrl,
    controlPlaneFetch: controlPlaneFetch, githubFetch: fetch });
  // Only fixed codes and copy cross to the renderer (NativeCommandError carries the code over IPC).
  return prReader.read(args).catch((error: unknown) => {
    if (error instanceof CloudPrReadError) throw new NativeCommandError(error.message, error.code);
    throw new NativeCommandError("GitHub could not be reached. Try again.", "GITHUB_API_ERROR");
  });
};
/** Sign-out or account change: forget every cloud PR read token. */
export function clearCloudPrReadTokens(): void { prReader?.clear(); }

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
