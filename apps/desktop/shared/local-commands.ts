/** Main -> renderer: an approval this Mac raised, or a paired computer's or another Cloud workspace's that this app may answer. Main keeps the decision;
 * the renderer only shows it and relays the person's choice. */
export interface LocalCommandApprovalView {
  requestId: string;
  workspaceId: string; workspaceName: string; workspaceTitle: string | null;
  /** The worker's chat id; the renderer scopes it with the workspace's organization. */
  chatId: string; chatTitle: string;
  /** The computer, or the Cloud workspace ("w-9"), that would run it. */
  macName: string;
  /** Only a paired computer's: what it runs commands with. */
  machine?: { platform: "darwin" | "linux" | "win32"; shell: "posix" | "powershell" };
  /** Only another Cloud workspace's. */
  target?: { id: string; title: string | null; asleep: boolean };
  command: string; cwd?: string; description?: string; reason?: string;
  timeoutMs: number; extendedTimeoutReason?: string;
  /** For an explicit-Mac request: the Mac the chat's latest message came from. */
  explicitFrom?: string;
  approvalDeadline: string;
}
/** A paired computer's command that this app may not answer: where it waits, never what it would run. */
export interface LocalCommandElsewhere { requestId: string; workspaceId: string; chatId: string; macName: string }
export type LocalCommandDecision = "deny" | "yes" | "always";
export const LOCAL_COMMAND_APPROVALS_EVENT = "local-commands:approvals";
export const LOCAL_COMMAND_ELSEWHERE_EVENT = "local-commands:elsewhere";
export const LOCAL_COMMAND_OPEN_EVENT = "local-commands:open";
