import { refusalText } from "../../features/remote-hosts/remote-chat-words";
import { gitErrorDescription } from "../../platform/git";
import { PendingPanelChange, RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { toast } from "../../shared/ui/primitives/elements";
import { triggerGitRefresh } from "../use-git-refresh-key";

/** In words also where another computer said no. */
export const changeErrorDescription = (error: unknown) => error instanceof RemoteRefusedError ? refusalText(error.reason) : gitErrorDescription(error);

export function showPendingChange(error: unknown, workspaceId: string, action: "Push" | "Pull" | "Discard") {
  if (!(error instanceof PendingPanelChange)) return false;
  const show = (dismiss: boolean) => toast.warning(`${action} may have already happened.`, {
    description: dismiss ? "Check the changes before trying again." : "Check its status before trying again.",
    duration: Infinity,
    action: {
      label: dismiss ? "Dismiss" : "Check status",
      onClick: async () => {
        try {
          if (dismiss) await error.dismiss();
          else {
            const state = await error.check();
            if (state === "succeeded") toast.success(`${action} finished.`);
            else if (state === "failed") toast.error(`${action} failed.`);
            else show(["unknown", "outcome-unknown", "unconfirmed"].includes(state));
          }
          triggerGitRefresh(workspaceId);
        } catch { toast.error("Connect to this computer and check again."); }
      },
    },
  });
  show(false);
  return true;
}
