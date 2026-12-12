import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";

/** A session owned by another machine. No host adapter exists yet, so its
 * Stop, permission and question actions end at the session boundary: none may
 * reach the Local engine through an envelope that carries only execution ids. */
export function isRemoteSession(chatId: string | undefined, cwd: string | null | undefined): boolean {
  return isRemoteDestinationValue(chatId) || isRemoteDestinationValue(cwd);
}
