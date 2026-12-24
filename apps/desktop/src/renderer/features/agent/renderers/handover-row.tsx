import { useMemo } from "react";
import { Server } from "lucide-react";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { openLocalLink } from "../../../platform/local-links";
import { useWorkspaceStore } from "../../../state/store";
import { useRemoteMachines } from "../../remote-hosts/remote-workspaces-sync";
import { LocalLinksContext, useLocalLinks } from "../local-links/context";
import { LocalLinkPill } from "../local-links/pill";
import type { AgentToolMessage } from "../use-agent-session";
import { EventRow } from "./event-row";
import type { HandoverRow } from "./handover-presentation";
import type { RendererContext } from "./types";

/** Work an agent handed to another computer, with the chat there. */
export function HandoverEventRow({ tool, row, ctx, detail }: { tool: AgentToolMessage; row: HandoverRow; ctx: RendererContext; detail: React.ReactNode }) {
  const name = useRemoteMachines().find(machine => machine.hostId === row.computer)?.name ?? "another computer";
  const label = row.label(name);
  const meta = useMemo(() => ({ Icon: Server, label, expandable: true, tone: "ok" as const }), [label]);
  return <EventRow message={tool} ctx={ctx} detail={detail} meta={meta} trailingTarget={!!row.chatId} trailingNode={row.chatId ? <>
    <ChatThere chatId={row.chatId} computer={name} name={row.name} agentId={row.agentId} />
    {row.after && <span className="text-fg3 shrink-0 text-xs">{row.after}</span>}
  </> : undefined} />;
}

/** The ordinary chat pill for a chat on another computer, which no link of this one leads to. */
function ChatThere({ chatId, computer, name, agentId }: { chatId: string; computer: string; name?: string | undefined; agentId?: string | null | undefined }) {
  const links = useLocalLinks(), known = useWorkspaceStore(state => state.chats.find(chat => chat.id === chatId));
  const id = parseRemoteScopedId(chatId)!.id, label = known?.title || (name && name !== "Untitled" ? name : "Chat"), agent = known?.agentId ?? agentId ?? null;
  const there = useMemo(() => ({ ...links, enabled: true, navigate: () => openLocalLink(chatId),
    index: { chats: new Map([[id, { label, agentId: agent, available: true }]]), workspaces: new Map(), allowsFolder: () => false } }), [links, chatId, id, label, agent]);
  return <LocalLinksContext.Provider value={there}><LocalLinkPill href={`${links.scheme}://chat/${id}`} hint={`${label} on ${computer}`} /></LocalLinksContext.Provider>;
}
