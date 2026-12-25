import { useMemo } from "react";
import { Cloud, Server } from "lucide-react";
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

/** The ordinary chat pill for a chat in another place, which no link of this computer leads to. */
function ChatThere({ chatId, computer, name, agentId }: { chatId: string; computer: string; name?: string | undefined; agentId?: string | null | undefined }) {
  const links = useLocalLinks(), known = useWorkspaceStore(state => state.chats.find(chat => chat.id === chatId));
  const id = elsewhere(chatId)!.id, label = known?.title || (name && name !== "Untitled" ? name : "Chat"), agent = known?.agentId ?? agentId ?? null;
  const there = useMemo(() => ({ ...links, enabled: true, navigate: () => { const cloud = parseCloudSessionId(chatId); openLocalLink(cloud ? { scheme: links.scheme, kind: "cloud-workspace", ...cloud } : chatId); },
    index: { chats: new Map([[id, { label, agentId: agent, available: true }]]), workspaces: new Map(), allowsFolder: () => false } }), [links, chatId, id, label, agent]);
  return <LocalLinksContext.Provider value={there}><LocalLinkPill href={`${links.scheme}://chat/${id}`} hint={`${label} ${computer === "Cloud" ? "in" : "on"} ${computer}`} /></LocalLinksContext.Provider>;
}
