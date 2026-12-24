import { useSyncExternalStore } from "react";
import { Server } from "lucide-react";
import { parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { useAnsweredWorkspaceCommands, useLocalCommandApprovals, useLocalCommandsElsewhere } from "../../../platform/local-commands";
import { cloudWorkspaceDocumentById, subscribeCloudWorkspaces } from "../../../state/cloud-workspace-catalog";
import type { AgentMessage } from "../use-agent-session";
import type { EventMeta } from "./event-meta";
import { handoverRow } from "./handover-presentation";
import { localCommandCall, workspaceToolMeta } from "./workspace-tool-presentation";
import { activeRemoteHostBridge, watchRemotePrompts } from "../../../platform/bridge/remote-host-bridge";

/** RunLocalCommand's words for its row and the running line; null for anything else.
 * "Waiting for approval on <Mac>" only while main really holds
 * a pending approval for this chat (and this command, when known), or knows that
 * one waits on a paired computer this app may not answer for; with Always
 * allow on there is none, so a pending call is just the running row. "Waking <workspace>" only
 * between the answer and the target's start, by the catalog. `ended`: the call's turn is over.
 * Work for a computer that this app isn't paired with says where its question waits. */
export function useLocalCommandMeta(message: AgentMessage, chatId: string | null, ended = false): EventMeta | null {
  const approvals = useLocalCommandApprovals(), elsewhere = useLocalCommandsElsewhere(), answered = useAnsweredWorkspaceCommands();
  const tool = message.kind === "tool" ? message : null, call = tool && localCommandCall(tool);
  const pending = call && (tool.status === "pending" || tool.status === "in_progress");
  const chat = pending ? parseCloudScopedId(chatId) : null;
  const here = (item: { workspaceId: string; chatId: string }) => item.workspaceId.toLowerCase() === chat?.workspaceId && item.chatId === chat.id;
  const approval = call && (approvals.find(item => here(item) && (call.command === undefined || item.command === call.command))
    ?? (call.device ? elsewhere.find(item => here(item) && item.macName === call.device) : undefined));
  const waking = call?.workspace && !approval ? answered.filter(item => here(item) && item.command === call.command).at(-1) : undefined;
  const asleepNow = () => { const target = waking?.target && cloudWorkspaceDocumentById(waking.target.id); return !!target && !["ready", "busy"].includes(target.status); };
  const asleep = useSyncExternalStore(subscribeCloudWorkspaces, asleepNow, asleepNow);
  const handover = tool && !ended ? handoverRow(tool) : null, asking = handover?.asking;
  const computerNow = () => asking && chatId ? activeRemoteHostBridge()?.handoutElsewhere(chatId) ?? null : null;
  const computer = useSyncExternalStore(watchRemotePrompts, computerNow, computerNow);
  if (handover && computer) return { Icon: Server, label: handover.label(computer), tone: "ok", expandable: true, trailing: `Waiting for approval on a device connected to ${computer}` };
  return call ? workspaceToolMeta(tool, approval ? { waitingOn: approval.macName } : ended ? { ended } : waking && asleep ? { waking: waking.macName } : {}) : null;
}
