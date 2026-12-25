import { LOCAL_LINK_SCHEMES, type LocalLinkScheme } from "./local-orchestration";
import { parseRemoteScopedId, parseRemoteWorkspaceKey, remoteScopedId, remoteWorkspaceKey } from "./remote-host";

/** A workspace or chat on another computer. It names both by their random ids and grants nothing: an app opens
 * only what its own device already lists. Every other link that names a computer stays refused. */
export const COMPUTER_LINK_ACTION = "computer" as const;

export interface ComputerLink {
  scheme: LocalLinkScheme;
  kind: typeof COMPUTER_LINK_ACTION;
  /** The workspace's key or the chat's id, as the app names them. */
  destination: string;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID_ONLY = new RegExp(`^${UUID}$`);
const LINK = new RegExp(`^(zeros(?:-alpha|-dev)?)://${COMPUTER_LINK_ACTION}/(${UUID})/w/(${UUID})(?:\\?session=(${UUID}))?$`);

/** Throws for anything but a workspace's own key or a chat's id: a file there has no link. */
export function formatComputerLink(scheme: LocalLinkScheme, destination: string): string {
  if (!LOCAL_LINK_SCHEMES.includes(scheme)) throw new Error("Unknown Zeros link scheme.");
  const chat = parseRemoteScopedId(destination), target = chat ?? parseRemoteWorkspaceKey(destination);
  if (!target || ("relativePath" in target && target.relativePath) || (chat && !UUID_ONLY.test(chat.id)))
    throw new Error("Invalid workspace for a link.");
  return `${scheme}://${COMPUTER_LINK_ACTION}/${target.hostId}/w/${target.workspaceId}${chat ? `?session=${chat.id}` : ""}`;
}

/** The same for an agent's answer: null where that chat has no link. */
export function computerLinkOf(scheme: LocalLinkScheme, destination: string): string | null {
  try { return formatComputerLink(scheme, destination); } catch { return null; }
}

/** Exactly one link and nothing else in it: another option, a fragment or a different spelling makes it none. */
export function parseComputerLink(text: string): ComputerLink | null {
  const match = LINK.exec(text.trim());
  if (!match) return null;
  const target = { hostId: match[2]!, workspaceId: match[3]! };
  return { scheme: match[1] as LocalLinkScheme, kind: COMPUTER_LINK_ACTION, destination: match[4] ? remoteScopedId(target, match[4]) : remoteWorkspaceKey(target) };
}
