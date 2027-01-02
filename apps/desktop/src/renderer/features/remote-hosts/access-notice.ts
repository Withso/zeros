import { toast } from "../../shared/ui/primitives/elements";
import { useWorkspaceStore } from "../../state/workspace-store";
import { machineName } from "../settings/machine-text";
import { requestMachineAddition } from "../settings/settings-navigation";

/** One place on the screen for what a computer's access came to. */
export const accessNotice = (hostId: string) => `remote-access:${hostId}`;

const removing = new Set<string>();
/** Takes a computer out of the account from this window, which says so itself. */
export async function removingHere(hostId: string | undefined, remove: () => Promise<void>): Promise<void> {
  if (hostId === undefined) return remove();
  removing.add(hostId);
  try { await remove(); } finally { removing.delete(hostId); }
}

/** How this Mac lost one of the person's own computers. Its workspaces go from under their hands, so it waits to be read. */
export function sayEnded(hostId: string, given: string, by: "computer" | "account"): void {
  if (removing.has(hostId)) return;
  const name = machineName(given), stays = { id: accessNotice(hostId), duration: Infinity };
  if (by === "account") return void toast.info(`${name} was removed from your account.`, stays);
  toast.error(`${name} ended this Mac’s access.`, {
    ...stays, description: "Its chats and files stay there.",
    action: { label: "Add again", onClick() {
      requestMachineAddition(hostId);
      useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
    } },
  });
}
