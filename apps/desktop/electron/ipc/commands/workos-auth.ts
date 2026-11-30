import { channel, schemeForChannel } from "../../../src/engine/runtime";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { appBaseUrl } from "../../app-base-url";
import {
  devWorkOSConfigurationIssue,
  previewControlPlaneBase,
  previewSignInAppBase,
} from "../../dev-workos-auth-policy";
import { desktopAuthConfig } from "../../workos-desktop-config";
import {
  controlPlaneBaseUrl,
  resolveWorkOSDesktopAccountId,
} from "../../workos-desktop-account";
import { WorkOSDesktopAuthorizationFlow } from "../../workos-desktop-flow";
import { workOSDesktopClientForMain } from "../../workos-desktop-runtime";
import { requestWorkOSDesktopRevocation } from "../../workos-desktop-revocation";
import { emitEvent } from "../events";
import type { CommandHandler } from "../router";
import { persistWorkOSSession } from "./auth-session";
import { WorkOSDevCallbackRelay } from "../../workos-dev-callback-relay";
import { localDevCallbackStore } from "../../local-dev-callback-store";

let flow: WorkOSDesktopAuthorizationFlow | null = null;
let callbackRelay: WorkOSDevCallbackRelay | null = null;

/** A Dev desktop's validated Zeros Dev preview router base, or null. */
function previewControlPlane(): string | null {
  if (channel() !== "dev") return null;
  try {
    return previewControlPlaneBase(new URL(controlPlaneBaseUrl()));
  } catch {
    return null;
  }
}

/** The app base that starts sign-in. A preview's lease is selected on the
 * shared Dev app host by its router path, derived only from the validated
 * control-plane base; every other build keeps its bare app origin. */
function signInAppBase(): string {
  const appOrigin = appBaseUrl();
  const preview = previewControlPlane();
  return (preview && previewSignInAppBase(appOrigin, preview)) || appOrigin;
}

/** Share callback routing only among Dev instances: through the shared secret
 * store, or, for isolated copies of one Zeros Dev preview (which all claim
 * zeros-dev://), through the callback-only mailbox that holds no session. */
function sharedDevCallbackRelay(): WorkOSDevCallbackRelay | null {
  if (channel() !== "dev") return null;
  if (process.env.ZEROS_SHARED_SECRETS_DIR?.trim())
    return (callbackRelay ??= new WorkOSDevCallbackRelay());
  if (!previewControlPlane()) return null;
  return (callbackRelay ??= new WorkOSDevCallbackRelay(localDevCallbackStore()));
}

/** Lazily bind the main-process authorization flow to browser, account lookup,
 * persistence, and the optional shared Dev callback relay. */
function workOSFlow(): WorkOSDesktopAuthorizationFlow {
  flow ??= new WorkOSDesktopAuthorizationFlow({
    client: workOSDesktopClientForMain(),
    appOrigin: signInAppBase(),
    deepLinkScheme: schemeForChannel(channel()),
    openExternal: async (url) => {
      const { openDesktopAuthBrowser } = await import("../../deep-link");
      await openDesktopAuthBrowser(url);
    },
    resolveAccountId: (accessToken) => resolveWorkOSDesktopAccountId(accessToken, controlPlaneFetch),
    persistSession: persistWorkOSSession,
    registerCallback: (state, expiresAt, accept) =>
      sharedDevCallbackRelay()?.register(state, expiresAt, accept) ??
      (() => undefined),
    revokeSession: async (accessToken) => {
      if (!(await requestWorkOSDesktopRevocation("current", accessToken, controlPlaneFetch))) {
        throw new Error("The abandoned WorkOS session could not be revoked");
      }
    },
    onComplete: () => emitEvent("auth-signin-complete", {}),
    onError: (reason, context) =>
      emitEvent("auth-signin-error", { reason, ...context }),
  });
  return flow;
}

/** Route an OS callback through the shared Dev store or the local release flow;
 * only the process holding the matching PKCE verifier can finish sign-in. */
export function acceptWorkOSDesktopCallback(input: {
  state: string;
  code?: string | null;
  error?: string | null;
}): boolean {
  let relay: WorkOSDevCallbackRelay | null = null;
  try {
    relay = sharedDevCallbackRelay();
  } catch {
    // An unusable mailbox must not stop this process finishing its own attempt.
  }
  return relay?.deliver(input) || (flow?.acceptCallback(input) ?? false);
}

/** Start the hosted WorkOS sign-in. PKCE and the callback stay in Electron
 * main; a build without sign-in values reports itself unconfigured. */
export const authStartSignIn: CommandHandler = async (args) => {
  let config: ReturnType<typeof desktopAuthConfig>;
  try {
    config = desktopAuthConfig();
  } catch (error) {
    // A partial public-client profile is a configuration failure. Keep the
    // renderer copy fixed so no identifiers or URLs cross IPC.
    if (channel() === "dev") return { mode: "unconfigured" };
    throw error;
  }
  if (channel() === "dev") {
    let issue: ReturnType<typeof devWorkOSConfigurationIssue> = "provider";
    try {
      issue = devWorkOSConfigurationIssue({
        auth: config,
        appOrigin: appBaseUrl(),
        controlPlaneOrigin: controlPlaneBaseUrl(),
      });
    } catch {
      issue = "token_contract";
    }
    if (issue) {
      console.warn(`[Zeros] Dev WorkOS configuration rejected: ${issue}`);
      return { mode: "unconfigured" };
    }
  }
  if (config.provider !== "workos") return { mode: "unconfigured" };
  // Adding an account never reuses the browser's existing sign-in.
  const attempt = await workOSFlow().start({ fresh: args?.addAccount === true });
  return { mode: "workos", expiresAt: attempt.expiresAt };
};

export const authCancelSignIn: CommandHandler = () => {
  flow?.cancel();
  return true;
};
