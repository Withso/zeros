import { useMemo } from "react";
import { Cloud, Server } from "lucide-react";
import { AGENT_HANDOVER_OVER_LABEL, type AgentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { CLOUD } from "../../../../../shared/agent-handover";
import { parseCloudSessionId } from "../../../../../shared/cloud-session-id";
import { openLocalLink } from "../../../platform/local-links";
import { useWorkspaceStore } from "../../../state/store";
import { useRemoteMachines } from "../../remote-hosts/remote-workspaces-sync";
import { LocalLinksContext, useLocalLinks } from "../local-links/context";
import { LocalLinkPill } from "../local-links/pill";
import type { AgentToolMessage } from "../use-agent-session";
import { EventRow } from "./event-row";
import { elsewhere, placeName, type HandoverRow } from "./handover-presentation";
import type { RendererContext } from "./types";

/** Work an agent handed to another computer or to Cloud, with the chat there. */
export function HandoverEventRow({ tool, row, ctx, detail }: { tool: AgentToolMessage; row: HandoverRow; ctx: RendererContext; detail: React.ReactNode }) {
  const cloud = row.computer === CLOUD, machine = useRemoteMachines().find(({ hostId }) => hostId === row.computer)?.name;
  const name = placeName(row.computer, machine), leads = !!row.chatId && (cloud || !!machine);
  const label = row.label(name);
  const meta = useMemo(() => ({ Icon: cloud ? Cloud : Server, label, expandable: true, tone: "ok" as const }), [cloud, label]);
  return <EventRow message={tool} ctx={ctx} detail={detail} meta={meta} trailingTarget={leads} trailingNode={row.chatId ? <>
    {leads && <ChatThere chatId={row.chatId} computer={name} name={row.name} agentId={row.agentId} />}
    {row.after && <span className="text-fg3 shrink-0 text-xs">{row.after}</span>}
  </> : undefined} />;
}

/** Work that this chat handed on and that is over: Local's own row, one line for each chat there. `title`: its name here, where
 * the place that wrote this knows it. */
export function WorkOverRows({ work }: { work: readonly (AgentHandoverOver & { title?: string | null })[] }) {
  const machines = useRemoteMachines();
  return <div data-local-note="done" className="-ml-2 flex min-w-0 flex-col">{work.map(({ sessionId, title, ended }) => {
    const computer = elsewhere(sessionId)?.hostId ?? null, cloud = computer === CLOUD, machine = machines.find(({ hostId }) => hostId === computer)?.name;
    const name = placeName(computer, machine), Icon = cloud ? Cloud : Server;
    return <div key={sessionId} className="text-fg3 flex min-w-0 items-center gap-2 px-2 py-1 text-xs">
      <Icon className="text-fg2 size-3 shrink-0" aria-hidden="true" />
      <span className="text-fg1 text-reading shrink-0 leading-5">{AGENT_HANDOVER_OVER_LABEL}</span>
      {cloud || machine ? <ChatThere chatId={sessionId} computer={name} name={title ?? undefined} className="shrink" /> : title && <span className="text-fg2 min-w-0 truncate">{title}</span>}
      <span data-tool-preview="" className="text-fg3 max-w-1/2 shrink-0 truncate">{cloud ? "in" : "on"} {name} · {ended}</span>
    </div>;
  })}</div>;
}

/** The ordinary chat pill for a chat in another place, which no link of this computer leads to. */
function ChatThere({ chatId, computer, name, agentId, className }: { chatId: string; computer: string; name?: string | undefined; agentId?: string | null | undefined; className?: string }) {
  const links = useLocalLinks(), known = useWorkspaceStore(state => state.chats.find(chat => chat.id === chatId));
  const id = elsewhere(chatId)!.id, label = known?.title || (name && name !== "Untitled" ? name : "Chat"), agent = known?.agentId ?? agentId ?? null;
  const there = useMemo(() => ({ ...links, enabled: true, navigate: () => { const cloud = parseCloudSessionId(chatId); openLocalLink(cloud ? { scheme: links.scheme, kind: "cloud-workspace", ...cloud } : chatId); },
    index: { chats: new Map([[id, { label, agentId: agent, available: true }]]), workspaces: new Map(), allowsFolder: () => false } }), [links, chatId, id, label, agent]);
  return <LocalLinksContext.Provider value={there}><LocalLinkPill href={`${links.scheme}://chat/${id}`} hint={`${label} ${computer === "Cloud" ? "in" : "on"} ${computer}`} chatId={chatId} className={className} /></LocalLinksContext.Provider>;
}
