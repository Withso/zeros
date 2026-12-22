import { remoteUnavailableError } from "../../../platform/bridge/cloud-runtime-wire";
import { remoteRouter } from "../../../platform/bridge/remote-router";
import { executionIdentities, isRemoteSession, readsFromHost, slotIdentities } from "../remote-session";

type Notify = (chatId: string) => void;

/** Globals for a vm harness that evaluates sessions-provider callbacks: the
 * production ownership predicate and REMOTE_UNAVAILABLE error, with the shared refusal routed through the
 * context's own `notifyRemoteUnavailable` (read at call time) so a test can
 * replace it with a spy and observe the toast. */
export function remoteGuardGlobals(context: Record<string, unknown>, notify: Notify = () => {}) {
  return {
    isRemoteSession,
    readsFromHost,
    remoteRouter,
    executionIdentities,
    slotIdentities,
    remoteUnavailableError,
    notifyRemoteUnavailable: notify,
    refuseRemoteSession: (chatId: string | undefined, ...cwds: Array<string | null | undefined>) => {
      if (!isRemoteSession(chatId, ...cwds)) return false;
      if (chatId) (context.notifyRemoteUnavailable as Notify)(chatId);
      return true;
    },
  };
}
