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
import { emitEvent, showMainWindow, tellWindow } from "../events";
import type { CommandHandler } from "../router";
import { getSessionUserForMain, persistWorkOSSession } from "./auth-session";
import { importDevWorkOSDesktopSession } from "../../dev-workos-desktop-session";
import { IS_LOCAL_DEVELOPMENT } from "../../runtime-mode";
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
      sharedDevCallbackRelay()?.register(state, expiresAt, (callback) => backFromBrowser(accept(callback))) ??
      (() => undefined),
    revokeSession: async (accessToken) => {
      if (!(await requestWorkOSDesktopRevocation("current", accessToken, controlPlaneFetch))) {
        throw new Error("The abandoned WorkOS session could not be revoked");
      }
    },
    onComplete: () => tellWindow("auth-signin-complete", {}, { open: false }),
    onError: (reason, context) =>
      tellWindow("auth-signin-error", { reason, ...context }, { open: false }),
  });
  return flow;
}

/** The person comes back from the browser to the window, which may be closed by now. */
function backFromBrowser(accepted: boolean): boolean {
  if (accepted) showMainWindow();
  return accepted;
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
  return relay?.deliver(input) || backFromBrowser(flow?.acceptCallback(input) ?? false);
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

/** A Dev copy launched with `pnpm electron:dev --env ... --fixture` opens
 * signed in as its assigned preview fixture. Only the Dev channel against a
 * validated preview contract qualifies; the session is verified, resolved
 * and stored exactly as a completed hosted sign-in. Logs carry the outcome
 * code only. */
export async function importDevFixtureSession(assignmentPath: string | null): Promise<void> {
  if (!assignmentPath || IS_LOCAL_DEVELOPMENT || channel() !== "dev") return;
  try {
    const config = desktopAuthConfig();
    if (
      config.provider !== "workos" ||
      !previewControlPlane() ||
      devWorkOSConfigurationIssue({
        auth: config,
        appOrigin: appBaseUrl(),
        controlPlaneOrigin: controlPlaneBaseUrl(),
      })
    ) {
      console.warn("[Zeros] Dev fixture session: not_applicable");
      return;
    }
  } catch {
    console.warn("[Zeros] Dev fixture session: not_applicable");
    return;
  }
  const result = await importDevWorkOSDesktopSession({
    channel: channel(),
    controlPlane: controlPlaneBaseUrl,
    assignmentPath,
    // An unreadable store is ambiguous: never write over it.
    isSignedIn: () => {
      try {
        return getSessionUserForMain() !== null;
      } catch {
        return true;
      }
    },
    verifySession: (body) => workOSDesktopClientForMain().verifyIssuedSession(body),
    resolveAccountId: (accessToken) => resolveWorkOSDesktopAccountId(accessToken, controlPlaneFetch),
    persistSession: persistWorkOSSession,
    revokeSession: async (accessToken) => {
      await requestWorkOSDesktopRevocation("current", accessToken, controlPlaneFetch);
    },
  }).catch(() => "rejected" as const);
  console.info(`[Zeros] Dev fixture session: ${result}`);
  if (result === "completed") emitEvent("auth-signin-complete", {});
}
