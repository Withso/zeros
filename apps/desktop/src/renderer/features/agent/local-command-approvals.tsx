import { useEffect, useMemo, useSyncExternalStore } from "react";
import { shownText } from "../../../../shared/machine-text";
import { cloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import {
  decideLocalCommand, notifyLocalCommand, startLocalCommandApprovals, useDecidingLocalCommands, useLocalCommandApprovals, useOpenedLocalCommand,
  type LocalCommandApprovalView, type LocalCommandDecision,
} from "../../platform/local-commands";
import { workspaceNumberName } from "../../shared/lib/workspace-name";
import { cloudWorkspaceDocumentById } from "../../state/cloud-workspace-catalog";
import { toast } from "../../shared/ui/primitives/elements";
import { machineName } from "../settings/machine-text";
import { LocalCommandApprovalCard, type LocalCommandApproval } from "./local-command-card";
import { PlaceAsk, PlaceCorner } from "./next/asks/place-ask";
import { twoSides } from "./two-sides";

/** The renderer chat id of an approval's chat, once its workspace is in the catalog. */
export function approvalChatId(approval: LocalCommandApprovalView, lookup = cloudWorkspaceDocumentById): string | null {
  const document = lookup(approval.workspaceId);
  return document ? cloudScopedId({ organizationId: document.organizationId, workspaceId: approval.workspaceId }, approval.chatId) : null;
}

// One owner per approval: the visible chat, else the global host.
const visibleChats = new Map<string, number>();
const listeners = new Set<() => void>();
let version = 0;
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => version;
function claimChat(chatId: string): () => void {
  visibleChats.set(chatId, (visibleChats.get(chatId) ?? 0) + 1); version++; for (const listener of listeners) listener();
  return () => {
    const count = (visibleChats.get(chatId) ?? 1) - 1;
    if (count > 0) visibleChats.set(chatId, count); else visibleChats.delete(chatId);
    version++; for (const listener of listeners) listener();
  };
}
function useVisibleChats(): ReadonlyMap<string, number> { useSyncExternalStore(subscribe, snapshot, snapshot); return visibleChats; }

const lost = (approval: LocalCommandApprovalView) => () =>
  void toast.error(approval.machine || approval.target ? `Couldn’t send your decision to ${machineName(approval.macName)}.` : "Couldn't send your decision to this Mac's request.");

/** A workspace as this app's own list names it, where it knows it; Zeros' name and title otherwise. */
function workspaceNamed(id: string, name: string, title: string | null): { name: string; title: string | null } {
  const known = cloudWorkspaceDocumentById(id), own = known && (workspaceNumberName(known) ?? known.name);
  const shown = known?.title ?? (own === undefined || own === name ? title : null);
  return { name: shownText(own ?? name), title: shown && shownText(shown) };
}
const joined = ({ name, title }: { name: string; title: string | null }) => title ? `${name} · ${title}` : name;

/** A paired computer's or another workspace's request is answered as it is shown: nothing hidden, nothing cut. */
function shownRequest(approval: LocalCommandApprovalView): LocalCommandApprovalView {
  if (!approval.machine && !approval.target) return approval;
  const text = (value: string | undefined, key: string) => value === undefined ? {} : { [key]: shownText(value) };
  const asking = workspaceNamed(approval.workspaceId, approval.workspaceName, approval.workspaceTitle), { target } = approval;
  return { ...approval, macName: target ? joined(workspaceNamed(target.id, approval.macName, target.title)) : machineName(approval.macName), command: shownText(approval.command, true), workspaceName: asking.name,
    workspaceTitle: asking.title, chatTitle: shownText(approval.chatTitle), ...text(approval.cwd, "cwd"),
    ...text(approval.description, "description"), ...text(approval.reason, "reason"), ...text(approval.extendedTimeoutReason, "extendedTimeoutReason") };
}

/** What waits for a decision, the first in front. */
export interface PlaceCommandsAsked {
  asked: {
    request: LocalCommandApproval;
    deciding: boolean;
    /** Fails when nobody knows whether it arrived. */
    decide: (decision: LocalCommandDecision) => Promise<void>;
    lost: () => void;
  }[];
  where: "chat" | "corner";
  chatId?: string;
  agentName?: string;
  onSay?: (text: string) => void;
}
function askedFor(raised: LocalCommandApprovalView, deciding: ReadonlySet<string>): PlaceCommandsAsked["asked"][number] {
  const approval = shownRequest(raised);
  return {
    deciding: deciding.has(approval.requestId), decide: decision => decideLocalCommand(approval.requestId, decision), lost: lost(approval),
    request: { requestId: approval.requestId, macName: approval.macName, workspaceName: joined({ name: approval.workspaceName, title: approval.workspaceTitle }),
      chatTitle: approval.chatTitle || "Untitled chat", command: approval.command, timeoutMs: approval.timeoutMs,
      ...(approval.cwd ? { cwd: approval.cwd } : {}), ...(approval.description ? { description: approval.description } : {}), ...(approval.reason ? { reason: approval.reason } : {}),
      ...(approval.extendedTimeoutReason ? { extendedTimeoutReason: approval.extendedTimeoutReason } : {}), ...(approval.explicitFrom ? { explicitFrom: approval.explicitFrom } : {}),
      ...(approval.machine ? { platform: approval.machine.platform } : {}), ...(approval.target ? { target: approval.target } : {}) },
  };
}

const cards = (asked: PlaceCommandsAsked["asked"]) => asked.map(({ request, deciding, decide, lost }) => (
  <LocalCommandApprovalCard key={request.requestId} request={request} deciding={deciding} onDecide={decision => void decide(decision).catch(lost)} />
));
const InChat = twoSides<PlaceCommandsAsked>(({ asked }) => <>{cards(asked)}</>, PlaceAsk);
const InCorner = twoSides<PlaceCommandsAsked>(
  ({ asked }) => <div aria-label="Local command requests" role="region" className="z-toast fixed right-4 bottom-4 flex w-[420px] flex-col gap-2">{cards(asked)}</div>, PlaceCorner);

/** In a chat's dock: this chat's approvals, while the chat is the visible one. */
export function LocalCommandChatApprovals({ chatId, active, ...chat }: { chatId: string | undefined; active: boolean; agentName?: string; onSay?: (text: string) => void }) {
  const approvals = useLocalCommandApprovals(), deciding = useDecidingLocalCommands();
  useEffect(() => (active && chatId ? claimChat(chatId) : undefined), [active, chatId]);
  const mine = useMemo(() => active && chatId ? approvals.filter(approval => approvalChatId(approval) === chatId) : [], [approvals, active, chatId]);
  return mine.length ? <InChat where="chat" chatId={chatId} asked={mine.map(approval => askedFor(approval, deciding))} {...chat} /> : null;
}

/** App-wide: approvals whose chat is not on screen, so a request never waits unseen.
 * Their workspace is not open here, so main is also asked for a notification. */
export function LocalCommandApprovalHost() {
  useEffect(() => { startLocalCommandApprovals(); }, []);
  const approvals = useLocalCommandApprovals(), deciding = useDecidingLocalCommands(), visible = useVisibleChats(), opened = useOpenedLocalCommand();
  const orphans = approvals.filter(approval => { const chat = approvalChatId(approval); return !chat || !visible.has(chat); });
  const orphanIds = orphans.map(approval => approval.requestId).join(",");
  useEffect(() => { for (const id of orphanIds ? orphanIds.split(",") : []) notifyLocalCommand(id); }, [orphanIds]);
  if (!orphans.length) return null;
  const ordered = opened ? [...orphans].sort((a, b) => Number(b.requestId === opened) - Number(a.requestId === opened)) : orphans;
  return <InCorner where="corner" asked={ordered.map(approval => askedFor(approval, deciding))} />;
}
